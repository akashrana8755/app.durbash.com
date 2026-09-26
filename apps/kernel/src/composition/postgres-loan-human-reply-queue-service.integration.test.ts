import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { PostgresLoanHumanReplyQueueService } from "./postgres-loan-human-reply-queue-service.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "./postgres-loan-whatsapp-service.js";
import { loadTestConfig } from "../testing/test-environment.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID()),
  workspaceIds: string[] = [];
let connection: PostgresConnection,
  uow: PostgresTenantUnitOfWork,
  workspace: PostgresLoanWorkspaceService,
  whatsapp: PostgresLoanWhatsappService,
  queue: PostgresLoanHumanReplyQueueService;
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','human-reply-queue-test',$1::text,'Queue test')",
    [principal],
  );
  connection = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 4,
    applicationName: "human-reply-queue-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(connection);
  workspace = new PostgresLoanWorkspaceService(uow);
  whatsapp = new PostgresLoanWhatsappService(uow);
  queue = new PostgresLoanHumanReplyQueueService(uow);
});
afterAll(async () => {
  await connection?.destroy();
  if (workspaceIds.length)
    await admin.query(
      "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
      [workspaceIds],
    );
  await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
    principal,
  ]);
  await admin.end();
});

describe("read-only human reply queue", () => {
  it("preserves oldest wait through reads, takeover and return-to-AI; only confirmed advisor delivery resolves handoff", async () => {
    const f = await fixture();
    const a = await admission(f, 0, "SUPPRESSED", "HUMAN_TAKEOVER", -120_000);
    const initial = await queue.list(f);
    expect(initial.items).toHaveLength(1);
    expect(initial.items[0]).toMatchObject({
      category: "AI_HANDOFF",
      waitingSince: a.at,
      processingBlocked: false,
    });
    const revision = (await workspace.load(f)).revision;
    expect((await queue.list(f)).items).toEqual(initial.items);
    expect((await workspace.load(f)).revision).toBe(revision);
    await note(f, "Conversation assigned to advisor Test advisor.");
    expect((await queue.list(f)).items).toEqual(initial.items);
    await note(f, "Conversation assigned to AI assistant for follow-ups.");
    expect((await queue.list(f)).items).toEqual(initial.items);
    await workspace.appendMessage(f, {
      id: randomUUID(),
      contactId: "contact-0",
      direction: "outbound",
      sender: "Advisor",
      text: "A saved draft is not confirmed delivery",
      at: new Date().toISOString(),
    });
    expect((await queue.list(f)).total).toBe(1);
    await command(f, 0, "SENT");
    expect((await queue.list(f)).total).toBe(0);
  });

  it("keeps failed processing visible after a human reply and clears only recovered engine state", async () => {
    const f = await fixture();
    const a = await admission(f, 0, "FAILED", "CONTEXT_BUILD_FAILED");
    await turn(f, a.id, "NEW", "LOAN_RESPONSE_MODEL_PROVIDER_FAILED");
    expect((await queue.list(f)).items[0]).toMatchObject({
      category: "REPLY_FAILED",
      processingBlocked: true,
    });
    await command(f, 0, "SENT");
    await note(f, "Conversation assigned to AI assistant for follow-ups.");
    expect((await queue.list(f)).items[0]?.processingBlocked).toBe(true);
    await admin.query(
      "UPDATE loan.response_turns SET status='SENT',reason=NULL WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, a.id],
    );
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET status='COMPLETED',reason='RESPONSE_SENT' WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, a.id],
    );
    expect((await queue.list(f)).total).toBe(0);
  });

  it("keeps an acknowledged handoff waiting until the advisor actually replies", async () => {
    const f = await fixture();
    const a = await admission(f, 0, "COMPLETED", "RESPONSE_SENT");
    await handoff(f, a.id, true);
    await admin.query(
      "UPDATE loan.response_turns SET status='SENT',reason='HANDOFF_ACKNOWLEDGED' WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, a.id],
    );
    expect((await queue.list(f)).items).toMatchObject([
      {
        category: "CUSTOMER_REQUEST",
        reasonCode: "HUMAN_REPLY_NEEDED",
        processingBlocked: false,
        reconciliationRequired: false,
      },
    ]);
    await command(f, 0, "SENT");
    expect((await queue.list(f)).total).toBe(0);
  });

  it("does not let a later handoff acknowledgment resolve an older unanswered customer message", async () => {
    const f = await fixture();
    const older = await admission(
      f,
      0,
      "SUPPRESSED",
      "HUMAN_TAKEOVER",
      -120_000,
    );
    const acknowledged = await admission(f, 0, "COMPLETED", "RESPONSE_SENT");
    await handoff(f, acknowledged.id, true);
    await admin.query(
      "UPDATE loan.response_turns SET status='SENT',reason='HANDOFF_ACKNOWLEDGED' WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, acknowledged.id],
    );
    expect((await queue.list(f)).items[0]?.waitingSince).toBe(older.at);
    const answered = await admission(f, 0, "COMPLETED", "RESPONSE_SENT");
    await turn(f, answered.id, "SENT", "REPLY_SENT");
    expect((await queue.list(f)).total).toBe(0);
  });

  it("excludes active leases and fresh admissions, but surfaces expired processing and abandoned admission", async () => {
    const f = await fixture(2);
    const a = await admission(f, 0, "PROCESSING", null);
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET processing_token=$3,lease_until=clock_timestamp()+interval '4 minutes' WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, a.id, randomUUID()],
    );
    await admission(f, 1, "ADMITTED", null);
    expect((await queue.list(f)).total).toBe(0);
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, a.id],
    );
    expect((await queue.list(f)).items[0]?.contactId).toBe("contact-0");
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET admitted_at=clock_timestamp()-interval '6 minutes' WHERE workspace_id=$1 AND contact_id='contact-1'",
      [f.workspaceId],
    );
    expect((await queue.list(f)).total).toBe(2);
  });

  it("does not let late reconciliation of an older advisor command resolve a newer inbound", async () => {
    const f = await fixture();
    const old = await command(f, 0, "UNKNOWN", -300_000);
    await admission(f, 0, "SUPPRESSED", "HUMAN_TAKEOVER", -120_000);
    expect((await queue.list(f)).items[0]?.reconciliationRequired).toBe(true);
    await admin.query(
      "UPDATE loan.outbound_commands SET status='SENT',sent_at=created_at WHERE workspace_id=$1 AND command_id=$2",
      [f.workspaceId, old],
    );
    expect((await queue.list(f)).items[0]).toMatchObject({
      category: "AI_HANDOFF",
      reconciliationRequired: false,
    });
    await command(f, 0, "SENT");
    expect((await queue.list(f)).total).toBe(0);
  });

  it("retains uncertain delivery under its original campaign while activation retires old processing failures", async () => {
    const f = await fixture();
    const old = await command(f, 0, "UNKNOWN", -300_000);
    await admission(f, 0, "FAILED", "CONTEXT_BUILD_FAILED");
    await activate(f, 0, "b", "1");
    expect((await queue.list(f)).items[0]).toMatchObject({
      leadId: "lead-a-0",
      campaignId: "campaign-a",
      reconciliationRequired: true,
    });
    await admin.query(
      "UPDATE loan.outbound_commands SET status='CANCELLED' WHERE workspace_id=$1 AND command_id=$2",
      [f.workspaceId, old],
    );
    expect((await queue.list(f)).total).toBe(0); // Normal activation retires old pending admissions.
  });

  it("includes UNKNOWN response turns under completed admissions and keeps unanswered work after cancellation", async () => {
    const f = await fixture();
    const a = await admission(f, 0, "COMPLETED", "RESPONSE_DELIVERY_UNKNOWN");
    await turn(f, a.id, "UNKNOWN", "DELIVERY_REQUIRES_RECONCILIATION");
    expect((await queue.list(f)).items[0]?.reconciliationRequired).toBe(true);
    await admin.query(
      "UPDATE loan.response_turns SET status='SUPPRESSED',reason='SEND_CANCELLED_BY_OWNER' WHERE workspace_id=$1 AND admission_id=$2",
      [f.workspaceId, a.id],
    );
    expect((await queue.list(f)).items[0]).toMatchObject({
      category: "REPLY_FAILED",
      reconciliationRequired: false,
    });
    await command(f, 0, "SENT");
    expect((await queue.list(f)).total).toBe(0);
  });

  it("includes a withheld continuation response but not ordinary paused-campaign admissions", async () => {
    const f = await fixture(2);
    const a = await admission(f, 0, "SUPPRESSED", "CONTEXT_BLOCKED");
    await turn(f, a.id, "SUPPRESSED", "CONTINUATION_CONTEXT_BLOCKED");
    await admission(f, 1, "SUPPRESSED", "CAMPAIGN_INACTIVE");
    expect((await queue.list(f)).items.map((item) => item.contactId)).toEqual([
      "contact-0",
    ]);
  });

  it("classifies applied customer requests using the matching tool round and excludes rejected proposals", async () => {
    const f = await fixture(2);
    const a = await admission(f, 0, "SUPPRESSED", "HUMAN_TAKEOVER");
    await handoff(f, a.id, true);
    const b = await admission(f, 1, "SUPPRESSED", "HUMAN_TAKEOVER");
    await handoff(f, b.id, false);
    const page = await queue.list(f);
    expect(
      page.items.find((item) => item.contactId === "contact-0"),
    ).toMatchObject({
      category: "CUSTOMER_REQUEST",
      reason: "Customer requested a human advisor.",
    });
    expect(
      page.items.find((item) => item.contactId === "contact-1")?.category,
    ).toBe("AI_HANDOFF");
  });

  it("paginates deduplicated waits, orders overdue then oldest, and checks tenant/current permission scope", async () => {
    const f = await fixture(3);
    await admission(f, 0, "SUPPRESSED", "HUMAN_TAKEOVER", -300_000);
    await admission(f, 0, "SUPPRESSED", "HUMAN_TAKEOVER", -120_000);
    await admission(f, 1, "SUPPRESSED", "HUMAN_TAKEOVER", -240_000);
    await admission(f, 2, "SUPPRESSED", "HUMAN_TAKEOVER", -180_000);
    const saved = await workspace.load(f);
    saved.data.tasks.push({
      id: "due",
      contactId: "contact-2",
      applicationId: "lead-a-2",
      kind: "Reply needed",
      title: "Call customer",
      due: new Date(Date.now() - 60_000).toISOString(),
      completed: false,
    });
    await workspace.save(f, {
      expectedRevision: saved.revision,
      data: saved.data,
    });
    const first = await queue.list(f, { limit: 1 });
    expect(first).toMatchObject({ total: 3, hasMore: true });
    expect(first.items[0]).toMatchObject({
      contactId: "contact-2",
      overdue: true,
    });
    expect(
      (await queue.list(f, { limit: 1, offset: 1 })).items[0]?.contactId,
    ).toBe("contact-0");
    expect(await queue.list(f, { limit: 1, offset: 100 })).toMatchObject({
      total: 3,
      items: [],
      hasMore: false,
    });
    const other = await fixture();
    expect((await queue.list(other)).total).toBe(0);
    await expect(
      queue.list({ ...f, grantedPermissions: [] }),
    ).rejects.toMatchObject({ code: "LOAN_HUMAN_REPLY_QUEUE_FORBIDDEN" });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1 WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await expect(queue.list(f)).rejects.toMatchObject({
      code: "LOAN_HUMAN_REPLY_QUEUE_FORBIDDEN",
    });
  });

  it("excludes opted-out, closed and inactive leads while preserving paused-campaign human work", async () => {
    const f = await fixture(4);
    for (let index = 0; index < 4; index++)
      await admission(f, index, "SUPPRESSED", "HUMAN_TAKEOVER");
    await admin.query(
      "UPDATE loan.contacts SET payload=jsonb_set(payload,'{consent}','\"Opted out\"') WHERE workspace_id=$1 AND id='contact-0'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.applications SET payload=jsonb_set(payload,'{stage}','\"Closed\"') WHERE workspace_id=$1 AND id='lead-a-1'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.whatsapp_bindings SET active=false WHERE workspace_id=$1 AND contact_id='contact-2'",
      [f.workspaceId],
    );
    expect((await queue.list(f)).items.map((item) => item.contactId)).toEqual([
      "contact-3",
    ]);
    await admin.query(
      "UPDATE loan.campaigns SET payload=jsonb_set(payload,'{status}','\"Paused\"') WHERE workspace_id=$1 AND id='campaign-a'",
      [f.workspaceId],
    );
    expect((await queue.list(f)).items.map((item) => item.contactId)).toEqual([
      "contact-3",
    ]);
  });
});

async function fixture(count = 1): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaceIds.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Queue test')",
    [id, `queue-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write'])",
    [id, principal],
  );
  const actor: ActorContext = {
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "API_KEY",
    membershipRole: "OWNER",
    grantedPermissions: ["loan:read", "loan:write"],
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  };
  const contacts = Array.from({ length: count }, (_, index) => ({
    id: `contact-${index}`,
    name: `Test customer ${index}`,
    phone: `+9190000000${String(index).padStart(2, "0")}`,
    city: "Pune",
    language: "English",
    group: "Test",
    consent: "Opted in" as const,
    owner: "Test advisor",
  }));
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts,
    agents: [
      {
        id: "agent",
        name: "Test",
        role: "Loan",
        initials: "T",
        active: true,
        languages: ["English"],
        handoff: "Advisor",
      },
    ],
    templates: [
      {
        id: "template",
        name: "test",
        language: "English",
        category: "Utility",
        status: "Approved",
        body: "Test",
      },
    ],
    funnels: [
      {
        id: "funnel",
        name: "test",
        product: "Home loan",
        stages: ["New enquiry", "Closed"],
      },
    ],
    applications: ["a", "b"].flatMap((suffix) =>
      contacts.map((c) => ({
        id: `lead-${suffix}-${c.id.split("-")[1]}`,
        contactId: c.id,
        product: "Home loan",
        amount: 100,
        stage: "New enquiry",
        lender: "Sample",
        documents: [],
      })),
    ),
    campaigns: ["a", "b"].map((suffix) => ({
      id: `campaign-${suffix}`,
      name: `Campaign ${suffix}`,
      product: "Home loan",
      objective: "Test",
      status: "Active",
      agentId: "agent",
      owner: "Test advisor",
      audience: "Test",
      leads: contacts.map((c) => ({
        contactId: c.id,
        applicationId: `lead-${suffix}-${c.id.split("-")[1]}`,
        delivery: "Pending",
        replied: false,
      })),
      documentIds: [],
      funnelId: "funnel",
      templateId: "template",
      schedule: "Now",
      createdAt: new Date().toISOString(),
    })),
  };
  await workspace.save(actor, { expectedRevision: 0, data });
  for (let i = 0; i < count; i++) await activate(actor, i, "a", "0");
  return actor;
}
async function activate(
  actor: ActorContext,
  index: number,
  suffix: string,
  expected: string,
) {
  return whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: `contact-${index}`,
    campaignId: `campaign-${suffix}`,
    leadId: `lead-${suffix}-${index}`,
    expectedBindingVersion: expected,
  });
}
async function admission(
  actor: ActorContext,
  index: number,
  status: string,
  reason: string | null,
  age = -1000,
) {
  const id = randomUUID();
  const result = await whatsapp.admit(actor, {
    accountId: "test",
    providerMessageId: id,
    sender: `9190000000${String(index).padStart(2, "0")}`,
    text: "Customer request",
    occurredAt: new Date().toISOString(),
    payloadHash: "a".repeat(64),
  });
  const at = new Date(Date.now() + age).toISOString();
  await admin.query(
    "UPDATE loan.whatsapp_admissions SET status=$3,reason=$4,admitted_at=$5 WHERE workspace_id=$1 AND admission_id=$2",
    [actor.workspaceId, result.admissionId, status, reason, at],
  );
  return { id: result.admissionId, at };
}
async function turn(
  actor: ActorContext,
  admissionId: string,
  status: string,
  reason: string | null,
) {
  const id = randomUUID();
  await admin.query(
    "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status,reason) SELECT workspace_id,$3,admission_id,contact_id,$4,$5 FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND admission_id=$2",
    [actor.workspaceId, admissionId, id, status, reason],
  );
  return id;
}
async function command(
  actor: ActorContext,
  index: number,
  status: string,
  age = 0,
) {
  const id = randomUUID();
  await admin.query(
    "INSERT INTO loan.outbound_commands(workspace_id,command_id,kind,contact_id,campaign_id,lead_id,binding_version,request_json,account_id,recipient,reply_text,outbound_message_id,status,processing_token,principal_id,created_at) VALUES($1,$2,'ADVISOR',$3,'campaign-a',$4,1,'{}','test','919000000000','Advisor reply',$5,$6,$7,$8,$9)",
    [
      actor.workspaceId,
      id,
      `contact-${index}`,
      `lead-a-${index}`,
      randomUUID(),
      status,
      randomUUID(),
      principal,
      new Date(Date.now() + age),
    ],
  );
  return id;
}
async function note(actor: ActorContext, text: string) {
  await workspace.appendMessage(actor, {
    id: randomUUID(),
    contactId: "contact-0",
    direction: "note",
    sender: "Advisor",
    text,
    at: new Date().toISOString(),
  });
}
async function handoff(
  actor: ActorContext,
  admissionId: string,
  applied: boolean,
) {
  const turnId = await turn(
      actor,
      admissionId,
      "SUPPRESSED",
      "TOOL_REPLY_WITHHELD",
    ),
    buildId = randomUUID(),
    executionId = applied ? randomUUID() : turnId;
  const output = {
    intent: { primary: "request_human_advisor" },
    proposedActions: [
      {
        id: "handoff",
        tool: "handoff_to_advisor",
        arguments: { reason: "Customer requested a human advisor." },
      },
    ],
  };
  await admin.query(
    "UPDATE loan.response_turns SET model_output=$3::jsonb WHERE workspace_id=$1 AND turn_id=$2",
    [actor.workspaceId, turnId, JSON.stringify(output)],
  );
  if (applied) {
    const rejectedFirstRound = {
      intent: { primary: "uncertain" },
      proposedActions: [
        {
          id: "handoff",
          tool: "handoff_to_advisor",
          arguments: { reason: "Internal review required." },
        },
      ],
    };
    await admin.query(
      "UPDATE loan.response_turns SET model_output=$3::jsonb,continuation_context='{}',continuation_output=$4::jsonb,continuation_execution_id=$5 WHERE workspace_id=$1 AND turn_id=$2",
      [
        actor.workspaceId,
        turnId,
        JSON.stringify(rejectedFirstRound),
        JSON.stringify(output),
        executionId,
      ],
    );
  }
  await admin.query(
    "INSERT INTO loan.context_builds(workspace_id,build_id,admission_id,build_fingerprint,disposition,reasons,sources,trace) VALUES($1,$2,$3,$4,'READY','[]','{}','{}')",
    [actor.workspaceId, buildId, admissionId, "a".repeat(64)],
  );
  await admin.query(
    "INSERT INTO loan.tool_executions(workspace_id,execution_id,admission_id,context_build_id,request_hash,result,executed_by_principal_id,round) VALUES($1,$2,$3,$4,$5,'{}',$6,$7)",
    [
      actor.workspaceId,
      executionId,
      admissionId,
      buildId,
      "a".repeat(64),
      principal,
      applied ? 2 : 1,
    ],
  );
  await admin.query(
    "INSERT INTO loan.tool_audit(workspace_id,execution_id,action_id,tool_name,status,code,evidence,changes) VALUES($1,$2,'handoff','handoff_to_advisor',$3,'TEST','{}','[]')",
    [actor.workspaceId, executionId, applied ? "APPLIED" : "REJECTED"],
  );
}
