import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
  principalId,
  workspaceId,
  requestId,
  traceId,
  type ActorContext,
} from "@durbash/shared";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { PostgresLoanStaffAccessService } from "./postgres-loan-staff-access-service.js";
import { PostgresLoanOutboundService } from "./postgres-loan-outbound-service.js";
import { PostgresLoanWhatsappService } from "./postgres-loan-whatsapp-service.js";
import { PostgresLoanLibraryService } from "./postgres-loan-library-service.js";
import { PostgresLoanDocumentService } from "./postgres-loan-document-service.js";
import { PostgresLoanAdvisorQueueService } from "./postgres-loan-advisor-queue-service.js";
import { PostgresLoanHumanReplyQueueService } from "./postgres-loan-human-reply-queue-service.js";
import { assertStaffLead } from "../loan-staff/access-policy.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const database = new PostgresConnection({
  url: config.database.url,
  poolMin: 0,
  poolMax: 5,
  applicationName: "staff-access-test",
  statementTimeoutMs: 5000,
  lockTimeoutMs: 5000,
});
const uow = new PostgresTenantUnitOfWork(database);
const workspaceService = new PostgresLoanWorkspaceService(uow);
const access = new PostgresLoanStaffAccessService(uow, workspaceService);
const principals = Array.from({ length: 3 }, () => principalId(randomUUID()));
const tenants: string[] = [];
let owner: ActorContext, advisor: ActorContext, other: ActorContext;
let data: LoanWorkspaceData;
const at = "2026-09-27T12:00:00.000Z";

describe("staff lead isolation", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    for (const id of principals)
      await admin.query(
        "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','staff-access-test',$1::text,'Staff test')",
        [id],
      );
  });
  beforeEach(async () => {
    const wid = workspaceId(randomUUID());
    tenants.push(wid);
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Staff test')",
      [wid, `staff-test-${wid}`],
    );
    const actors = principals.map((id, i): ActorContext => ({
      workspaceId: wid,
      principalId: id,
      requestId: requestId(randomUUID()),
      traceId: traceId(randomUUID()),
      principalType: "HUMAN",
      membershipRole: i === 0 ? "OWNER" : "OPERATOR",
      authenticationMethod: "OIDC",
      permissionsVersion: 1,
      grantedPermissions: [
        "loan:read",
        "loan:write",
        i === 0 ? "staff:owner" : "staff:advisor",
      ],
    }));
    [owner, advisor, other] = actors as [
      ActorContext,
      ActorContext,
      ActorContext,
    ];
    for (const actor of actors)
      await admin.query(
        "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,$3,$4)",
        [
          wid,
          actor.principalId,
          actor.membershipRole,
          actor.grantedPermissions,
        ],
      );
    data = fixture();
    await workspaceService.save(owner, { expectedRevision: 0, data });
    await access.assign(owner, "lead-a", advisor.principalId);
    await access.assign(owner, "lead-b", other.principalId);
  });
  afterAll(async () => {
    await database.destroy();
    if (tenants.length)
      await admin.query(
        "DELETE FROM loan.staff_message_attribution WHERE workspace_id=ANY($1::uuid[])",
        [tenants],
      );
    if (tenants.length)
      await admin.query(
        "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
        [tenants],
      );
    await admin.query(
      "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
      [principals],
    );
    await admin.end();
  });
  it("scopes shared-contact campaigns, tasks, documents and assigned lead snapshots", async () => {
    const view = await workspaceService.load(advisor);
    expect(view.data.applications.map((l) => l.id)).toEqual(["lead-a"]);
    expect(view.data.campaigns.map((c) => c.id)).toEqual(["campaign-a"]);
    expect(view.data.tasks.map((t) => t.id)).toEqual(["task-a"]);
    expect(view.data.documents.map((d) => d.id)).toEqual(["doc-a"]);
    expect(view.data.contacts).toHaveLength(1);
    expect(
      (await access.listAssignments(advisor)).assignments.map((a) => a.leadId),
    ).toEqual(["lead-a"]);
  });
  it("permits assigned-lead metrics reads while retaining owner recovery restrictions", async () => {
    await expect(
      access.authorizeRequest(advisor, {
        route: "/api/v1/loan-messaging/metrics",
        method: "GET",
      }),
    ).resolves.toBeUndefined();
    for (const request of [
      { method: "POST", route: "/api/v1/loan-messaging/metrics" },
      { method: "GET", route: "/api/v1/loan-messaging/health" },
      { method: "GET", route: "/api/v1/loan-messaging/failures" },
      { method: "POST", route: "/api/v1/loan-messaging/retry" },
    ])
      await expect(
        access.authorizeRequest(advisor, request),
      ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
  });
  it("denies bulk replacement/import, cross-advisor patch, assignments, arbitrary message injection and unsupported routes", async () => {
    const snapshot = await workspaceService.load(advisor);
    await expect(async () =>
      workspaceService.save(advisor, {
        expectedRevision: snapshot.revision,
        data: snapshot.data,
      }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await expect(async () =>
      workspaceService.importWorkspace(advisor, { expectedRevision: 0, data }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await expect(
      access.patchLead(advisor, "lead-b", {
        expectedRevision: snapshot.revision,
        application: { amount: 1 },
      }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await expect(
      access.assign(advisor, "lead-b", advisor.principalId),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await expect(async () =>
      workspaceService.appendMessage(
        advisor,
        message("spoof", "inbound", "Fake inbound"),
      ),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    for (const route of [
      "/api/v1/loan-response/turns/:turnId",
      "/api/v1/loan-workspace/outbound/launch",
      "/api/v1/loan-team/members",
    ])
      await expect(
        access.authorizeRequest(advisor, { route, method: "POST" }),
      ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
  });
  it("updates one permitted lead and own task without touching the other lead; audits changed fields without values", async () => {
    const view = await workspaceService.load(advisor);
    const changed = await access.patchLead(advisor, "lead-a", {
      expectedRevision: view.revision,
      application: {
        details: { notes: "Advisor private note" },
        stage: "Documents pending",
      },
      tasks: [{ id: "task-a", completed: true }],
    });
    expect(changed.data.applications[0]).toMatchObject({
      stage: "Documents pending",
      details: { notes: "Advisor private note" },
    });
    expect(changed.data.tasks[0]?.completed).toBe(true);
    expect(
      (await workspaceService.load(other)).data.applications[0]?.details?.notes,
    ).toBeUndefined();
    const audit = await admin.query(
      "SELECT details FROM loan.staff_audit WHERE workspace_id=$1 AND action='LEAD_UPDATED'",
      [owner.workspaceId],
    );
    expect(JSON.stringify(audit.rows)).toContain("details");
    expect(JSON.stringify(audit.rows)).not.toContain("Advisor private note");
  });
  it("attributes inbound/outbound history and previews to the original lead and hides unclassified history", async () => {
    await inbound("message-a", "lead-a", "campaign-a");
    await inbound("message-b", "lead-b", "campaign-b");
    await workspaceService.appendMessage(
      owner,
      message("unclassified", "outbound", "SECRET historical unclassified"),
    );
    const a = await workspaceService.listMessages(advisor, {
      contactId: "contact",
    });
    expect(a.messages.map((m) => m.id)).toEqual(["message-a"]);
    expect(a.summary.latestMessage?.id).toBe("message-a");
    const b = await workspaceService.listMessages(other, {
      contactId: "contact",
    });
    expect(b.messages.map((m) => m.id)).toEqual(["message-b"]);
    expect(
      (await workspaceService.load(advisor)).messageSummaries[0]?.latestMessage
        ?.id,
    ).toBe("message-a");
  });
  it("filters document history on a shared contact and blocks downloads by another advisor", async () => {
    const admissionA = await inbound("document-a", "lead-a", "campaign-a");
    const admissionB = await inbound("document-b", "lead-b", "campaign-b");
    const ids = [randomUUID(), randomUUID()];
    for (const [index, admission] of [admissionA, admissionB].entries())
      await admin.query(
        `INSERT INTO loan.lead_attachments(workspace_id,attachment_id,admission_id,contact_id,inbound_message_id,campaign_id,lead_id,binding_version,provider_account_id,provider_media_id,provider_sender,original_filename,mime_type,status,storage_key,sha256,byte_size,received_at) VALUES($1::uuid,$2::uuid,$3::uuid,'contact',$4,$5,$6,1,'whap','media-'||$2::text,'919000000101','salary.pdf','application/pdf','READY',$2::text,$7,5,clock_timestamp())`,
        [
          owner.workspaceId,
          ids[index],
          admission,
          index === 0 ? "document-a" : "document-b",
          index === 0 ? "campaign-a" : "campaign-b",
          index === 0 ? "lead-a" : "lead-b",
          "a".repeat(64),
        ],
      );
    let reads = 0;
    const docs = new PostgresLoanDocumentService(
      uow,
      {
        put: async () => {
          throw new Error("unused");
        },
        read: async () => {
          reads++;
          return Buffer.from("hello");
        },
      },
      {
        download: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(
      (await docs.listForContact(advisor, "contact")).attachments.map(
        (d) => d.id,
      ),
    ).toEqual([ids[0]]);
    await expect(docs.listForLead(advisor, "lead-b")).rejects.toMatchObject({
      code: "LOAN_STAFF_FORBIDDEN",
    });
    await expect(docs.download(advisor, ids[1]!)).rejects.toMatchObject({
      code: "LOAN_DOCUMENT_NOT_FOUND",
    });
    expect(reads).toBe(0);
    await docs.download(advisor, ids[0]!);
    expect(reads).toBe(1);
  });
  it("only lets the current assigned advisor switch AI/advisor mode and makes the note visible with attribution", async () => {
    await binding("lead-a", "campaign-a");
    await workspaceService.appendMessage(
      advisor,
      message(
        "handoff",
        "note",
        "Conversation assigned to advisor Someone Else.",
      ),
    );
    const page = await workspaceService.listMessages(advisor, {
      contactId: "contact",
    });
    expect(page.summary.humanTakeover).toBe(true);
    expect(page.messages[0]?.text).toContain(advisor.principalId);
    await expect(
      workspaceService.appendMessage(
        other,
        message(
          "other-handoff",
          "note",
          "Conversation assigned to AI assistant for follow-ups.",
        ),
      ),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await workspaceService.appendMessage(
      advisor,
      message(
        "return-ai",
        "note",
        "Conversation assigned to AI assistant for follow-ups.",
      ),
    );
    expect(
      (await workspaceService.listMessages(advisor, { contactId: "contact" }))
        .summary.humanTakeover,
    ).toBe(false);
  });
  it("filters ready and human-reply queues before totals and pagination", async () => {
    await binding("lead-a", "campaign-a");
    await inbound("waiting", "lead-a", "campaign-a", "SUPPRESSED");
    const ready = new PostgresLoanAdvisorQueueService(uow),
      human = new PostgresLoanHumanReplyQueueService(uow);
    expect((await ready.list(advisor)).total).toBe(1);
    expect((await ready.list(other)).total).toBe(0);
    expect((await human.list(advisor)).total).toBe(1);
    expect((await human.list(other)).total).toBe(0);
    await admin.query(
      "INSERT INTO loan.staff_bindings(workspace_id,principal_id,issuer,subject,email,display_name) VALUES($1,$2::uuid,'https://staff.example.test',$2::text,$3,'Preferred Advisor')",
      [
        advisor.workspaceId,
        advisor.principalId,
        `${advisor.principalId}@example.test`,
      ],
    );
    expect((await ready.list(advisor)).items[0]?.advisor).toBe(
      "Preferred Advisor",
    );
    expect((await human.list(advisor)).items[0]?.advisor).toBe(
      "Preferred Advisor",
    );
  });
  it("checks advisor send permission and immutable outbound attribution, then rejects reads after reassignment", async () => {
    await binding("lead-a", "campaign-a");
    await inbound("inbound-send", "lead-a", "campaign-a");
    let sends = 0;
    const sender = new PostgresLoanOutboundService(
      uow,
      new PostgresLoanWhatsappService(uow),
      {
        sendText: async () => {
          sends++;
          return { providerMessageId: `test-${sends}` };
        },
      },
      "whap",
      { now: () => new Date(at) },
    );
    const commandId = randomUUID();
    await expect(
      sender.sendAdvisor(other, {
        commandId,
        contactId: "contact",
        leadId: "lead-a",
        text: "hello",
      }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    expect(sends).toBe(0);
    const sent = await sender.sendAdvisor(advisor, {
      commandId,
      contactId: "contact",
      leadId: "lead-a",
      text: "hello",
    });
    expect(sent.status).toBe("SENT");
    expect(sends).toBe(1);
    expect(
      (
        await workspaceService.listMessages(advisor, { contactId: "contact" })
      ).messages.map((m) => m.text),
    ).toContain("hello");
    expect(
      (await workspaceService.listMessages(other, { contactId: "contact" }))
        .messages,
    ).toHaveLength(0);
    await access.assign(owner, "lead-a", other.principalId);
    await expect(sender.get(advisor, commandId)).rejects.toMatchObject({
      code: "LOAN_STAFF_FORBIDDEN",
    });
  });
  it("lists and downloads only approved Library files linked to assigned campaigns and fences forged send selections", async () => {
    const bytes = Buffer.from("Loan guide");
    const library = new PostgresLoanLibraryService(uow, {
      put: async () => {
        throw new Error("unused");
      },
      read: async () => bytes,
    });
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(bytes).digest("hex");
    for (const suffix of ["a", "b"])
      await admin.query(
        `INSERT INTO loan.library_document_files(workspace_id,document_id,file_id,upload_command_id,upload_fingerprint,file_name,mime_type,byte_size,sha256,storage_key,approved_for_customer_sharing,created_by_principal_id,approved_at,approved_by_principal_id) VALUES($1,$2,$3,$4,$5,'guide.txt','text/plain',$6,$5,$2,true,$7,clock_timestamp(),$7)`,
        [
          owner.workspaceId,
          `doc-${suffix}`,
          randomUUID(),
          randomUUID(),
          hash,
          bytes.length,
          owner.principalId,
        ],
      );
    expect((await library.list(advisor)).documents.map((d) => d.id)).toEqual([
      "doc-a",
    ]);
    await expect(library.download(advisor, "doc-b")).rejects.toMatchObject({
      code: "LOAN_STAFF_FORBIDDEN",
    });
    expect((await library.download(advisor, "doc-a")).bytes).toEqual(bytes);
    await expect(
      uow.withActor(advisor, (scope) =>
        library.loadForSendInScope(advisor, scope, {
          libraryDocumentId: "doc-b",
          campaignId: "campaign-a",
          ai: false,
        }),
      ),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_CAMPAIGN_NOT_ALLOWED" });
  });
  it("rejects stale owner and manager actors after a membership change before full snapshot or bulk writes", async () => {
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1,permissions=ARRAY['loan:read','loan:write','staff:advisor'],role='OPERATOR' WHERE workspace_id=$1 AND principal_id=$2",
      [owner.workspaceId, owner.principalId],
    );
    await expect(workspaceService.load(owner)).rejects.toMatchObject({
      code: "LOAN_STAFF_FORBIDDEN",
    });
    await expect(
      workspaceService.save(owner, { expectedRevision: 3, data }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await expect(
      workspaceService.load({
        ...owner,
        membershipRole: "OPERATOR",
        grantedPermissions: ["loan:read", "loan:write", "staff:manager"],
      }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
  });
  it("serializes reassignment against in-flight access and revokes old advisor reads and updates afterwards", async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      ready = new Promise<void>((r) => (entered = r));
    const held = uow.withActor(advisor, async (scope) => {
      await assertStaffLead(scope, advisor, "lead-a");
      entered();
      await gate;
      await sql`SELECT 1`.execute(tenantDatabase(scope));
    });
    await ready;
    let complete = false;
    const reassignment = access
      .assign(owner, "lead-a", other.principalId)
      .then(() => {
        complete = true;
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(complete).toBe(false);
    release();
    await held;
    await reassignment;
    expect(
      (await workspaceService.load(advisor)).data.applications,
    ).toHaveLength(0);
    await expect(
      workspaceService.listMessages(advisor, { contactId: "contact" }),
    ).rejects.toMatchObject({ code: "LOAN_CONTACT_NOT_FOUND" });
    await expect(
      access.patchLead(advisor, "lead-a", {
        expectedRevision: 4,
        application: { amount: 1 },
      }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
  });
});
function message(
  id: string,
  direction: "inbound" | "outbound" | "note",
  text: string,
) {
  return { id, contactId: "contact", direction, text, sender: "test", at };
}
async function inbound(
  id: string,
  leadId: string,
  campaignId: string,
  status = "ADMITTED",
) {
  await workspaceService.appendMessage(owner, message(id, "inbound", id));
  const admission = randomUUID();
  await admin.query(
    `INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,campaign_id,lead_id,agent_id,binding_version,status,reason) SELECT $1,$2,'whap',$3,$4,'contact',$3,position,$5,$6,'agent',1,$7,$8 FROM loan.messages WHERE workspace_id=$1 AND id=$3`,
    [
      owner.workspaceId,
      admission,
      id,
      "a".repeat(64),
      campaignId,
      leadId,
      status,
      status === "SUPPRESSED" ? "HUMAN_TAKEOVER" : null,
    ],
  );
  return admission;
}
async function binding(leadId: string, campaignId: string) {
  await admin.query(
    "INSERT INTO loan.whatsapp_bindings(workspace_id,contact_id,campaign_id,lead_id,agent_id,binding_version,active,activation_id) VALUES($1,'contact',$2,$3,'agent',1,true,$4)",
    [owner.workspaceId, campaignId, leadId, randomUUID()],
  );
}
function fixture(): LoanWorkspaceData {
  const d = createEmptyLoanWorkspaceData();
  d.contacts = [
    {
      id: "contact",
      name: "Shared contact",
      phone: "919000000101",
      city: "Pune",
      language: "English",
      group: "Test",
      consent: "Opted in",
      owner: "Old text owner",
    },
  ];
  d.agents = [
    {
      id: "agent",
      name: "Agent",
      role: "Test",
      initials: "A",
      active: true,
      languages: ["English"],
      handoff: "Advisor",
    },
  ];
  d.templates = [
    {
      id: "template",
      name: "Greeting",
      body: "Hello",
      language: "English",
      category: "Utility",
      status: "Approved",
    },
  ];
  d.funnels = [
    {
      id: "funnel",
      name: "Home",
      product: "Home loan",
      stages: ["New enquiry", "Documents pending"],
      readyForAdvisorStage: "New enquiry",
    },
  ];
  for (const suffix of ["a", "b"]) {
    d.documents.push({
      id: `doc-${suffix}`,
      name: `Guide ${suffix}`,
      product: "Home loan",
      purpose: "Customer handout",
      size: "1 KB",
      updatedAt: at,
    });
    d.applications.push({
      id: `lead-${suffix}`,
      contactId: "contact",
      product: "Home loan",
      amount: 100,
      stage: "New enquiry",
      lender: "Sample",
      documents: [],
    });
    d.campaigns.push({
      id: `campaign-${suffix}`,
      name: `Campaign ${suffix}`,
      product: "Home loan",
      objective: "Test",
      status: "Active",
      agentId: "agent",
      owner: "Test",
      audience: "Test",
      leads: [
        {
          contactId: "contact",
          applicationId: `lead-${suffix}`,
          delivery: "Read",
          replied: true,
        },
      ],
      documentIds: [`doc-${suffix}`],
      funnelId: "funnel",
      templateId: "template",
      schedule: "Now",
      createdAt: at,
    });
    d.tasks.push({
      id: `task-${suffix}`,
      contactId: "contact",
      applicationId: `lead-${suffix}`,
      title: "Review",
      kind: "Documents",
      due: at,
      completed: false,
    });
  }
  return d;
}
