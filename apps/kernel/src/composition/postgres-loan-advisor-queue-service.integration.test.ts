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
import { PostgresLoanAdvisorQueueService } from "./postgres-loan-advisor-queue-service.js";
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
  queue: PostgresLoanAdvisorQueueService;
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','advisor-queue-test',$1::text,'Queue test')",
    [principal],
  );
  connection = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 4,
    applicationName: "advisor-queue-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(connection);
  workspace = new PostgresLoanWorkspaceService(uow);
  whatsapp = new PostgresLoanWhatsappService(uow);
  queue = new PostgresLoanAdvisorQueueService(uow);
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

describe("read-only advisor queue", () => {
  it("shows only the explicitly marked current stage and does not mutate workspace or ownership", async () => {
    const f = await fixture();
    const revision = (await workspace.load(f)).revision;
    const initial = await queue.list(f);
    expect(initial.items).toHaveLength(1);
    expect(initial.items[0]).toMatchObject({
      contactId: "contact-0",
      campaignId: "campaign-a",
      leadId: "lead-a-0",
      stage: "Application submitted",
      readySince: "2026-09-20T00:00:00.000Z",
      advisor: "Test advisor",
      intent: null,
      sentiment: null,
      intentPriority: "UNASSESSED",
    });
    expect((await queue.list(f)).items).toEqual(initial.items);
    expect((await workspace.load(f)).revision).toBe(revision);
    await admin.query(
      "UPDATE loan.funnels SET payload=payload-'readyForAdvisorStage' WHERE workspace_id=$1",
      [f.workspaceId],
    );
    expect((await queue.list(f)).total).toBe(0);
  });

  it("sorts globally before pagination, keeps unknown dates last and filters latest sentiments", async () => {
    const f = await fixture(5);
    await analysis(f, 0, "interested", "POSITIVE");
    await analysis(f, 1, "not interested", "POSITIVE");
    await analysis(f, 2, "ready_to_apply", "NEGATIVE");
    await analysis(f, 3, "ready_to_apply", "POSITIVE", { confidence: 0.3 });
    await admin.query(
      "UPDATE loan.applications SET payload=payload-'stageEnteredAt' WHERE workspace_id=$1 AND id='lead-a-4'",
      [f.workspaceId],
    );
    const first = await queue.list(f, { sort: "intent", limit: 2 });
    expect(first).toMatchObject({ total: 5, hasMore: true });
    expect(first.items.map((i) => [i.contactId, i.intentPriority])).toEqual([
      ["contact-2", "HIGH"],
      ["contact-0", "MEDIUM"],
    ]);
    expect(
      (await queue.list(f, { sort: "intent", limit: 2, offset: 2 })).items.map(
        (i) => [i.contactId, i.intentPriority],
      ),
    ).toEqual([
      ["contact-1", "LOW"],
      ["contact-3", "UNASSESSED"],
    ]);
    expect(
      (await queue.list(f, { sort: "newest" })).items.map((i) => i.contactId),
    ).toEqual([
      "contact-3",
      "contact-2",
      "contact-1",
      "contact-0",
      "contact-4",
    ]);
    expect((await queue.list(f)).items.map((i) => i.contactId)).toEqual([
      "contact-0",
      "contact-1",
      "contact-2",
      "contact-3",
      "contact-4",
    ]);
    expect(
      (await queue.list(f, { sentiment: "NEGATIVE", limit: 1 })).items[0],
    ).toMatchObject({ contactId: "contact-2", intentPriority: "HIGH" });
    expect(
      (await queue.list(f, { sentiment: "UNASSESSED" })).items[0],
    ).toMatchObject({ contactId: "contact-4", readySince: null });
    expect(await queue.list(f, { offset: 100 })).toMatchObject({
      total: 5,
      hasMore: false,
      items: [],
    });
    await analysis(f, 0, "invented_intent", "NEGATIVE");
    expect(
      (await queue.list(f, { sentiment: "NEGATIVE" })).items.map(
        (i) => i.contactId,
      ),
    ).toEqual(["contact-0", "contact-2"]);
    expect((await queue.list(f)).items[0]?.intentPriority).toBe("UNASSESSED");
    await admin.query(
      "UPDATE loan.applications SET payload=jsonb_set(payload,'{stageEnteredAt}','\"invalid-date\"') WHERE workspace_id=$1 AND id='lead-a-0'",
      [f.workspaceId],
    );
    expect(
      (await queue.list(f)).items.find((i) => i.contactId === "contact-0")
        ?.readySince,
    ).toBeNull();
  });

  it("excludes pending and stale attempts and prefers the validated continuation", async () => {
    const f = await fixture();
    await analysis(f, 0, "interested", "NEUTRAL");
    await analysis(f, 0, "ready_to_apply", "POSITIVE", {
      status: "MODEL_READY",
    });
    await analysis(f, 0, "ready_to_apply", "POSITIVE", {
      status: "SUPPRESSED",
      reason: "SOURCE_CHANGED_AFTER_ACTIONS",
    });
    await analysis(f, 0, "ready_to_apply", "POSITIVE", { invalid: true });
    expect((await queue.list(f)).items[0]).toMatchObject({
      intent: "interested",
      sentiment: "NEUTRAL",
    });
    const turn = await analysis(f, 0, "interested", "NEUTRAL", {
      status: "SUPPRESSED",
      reason: "CONTINUATION_TOOL_REPLY_WITHHELD",
    });
    await admin.query(
      "UPDATE loan.response_turns SET continuation_output=$3::jsonb,continuation_result=tool_result,continuation_context='{}',continuation_execution_id=$4 WHERE workspace_id=$1 AND turn_id=$2",
      [
        f.workspaceId,
        turn,
        JSON.stringify(output("ready_to_apply", "NEGATIVE")),
        randomUUID(),
      ],
    );
    expect((await queue.list(f)).items[0]).toMatchObject({
      intent: "ready_to_apply",
      sentiment: "NEGATIVE",
      intentPriority: "HIGH",
    });
  });

  it("does not leak analysis across campaign or binding changes", async () => {
    const f = await fixture();
    await analysis(f, 0, "ready_to_apply", "POSITIVE");
    await activate(f, 0, "b", "1");
    expect((await queue.list(f)).items[0]).toMatchObject({
      campaignId: "campaign-b",
      leadId: "lead-b-0",
      intent: null,
    });
    await activate(f, 0, "a", "2");
    expect((await queue.list(f)).items[0]).toMatchObject({
      campaignId: "campaign-a",
      intent: null,
    });
  });

  it("removes closed, inactive, opted-out, nonmember and stage-exited leads while retaining paused human work", async () => {
    const f = await fixture(7);
    await admin.query(
      "UPDATE loan.applications SET payload=jsonb_set(payload,'{stage}','\"Under review\"') WHERE workspace_id=$1 AND id='lead-a-0'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.applications SET payload=jsonb_set(payload,'{stage}','\"Disbursed\"') WHERE workspace_id=$1 AND id='lead-a-1'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.applications SET payload=jsonb_set(payload,'{closure}','{}') WHERE workspace_id=$1 AND id='lead-a-2'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.whatsapp_bindings SET active=false WHERE workspace_id=$1 AND contact_id='contact-3'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.contacts SET payload=jsonb_set(payload,'{consent}','\"Opted out\"') WHERE workspace_id=$1 AND id='contact-4'",
      [f.workspaceId],
    );
    await admin.query(
      "UPDATE loan.campaigns SET payload=jsonb_set(payload,'{leads}',(SELECT jsonb_agg(member) FROM jsonb_array_elements(payload->'leads') member WHERE member->>'contactId'<>'contact-5')) WHERE workspace_id=$1 AND id='campaign-a'",
      [f.workspaceId],
    );
    expect((await queue.list(f)).items.map((i) => i.contactId)).toEqual([
      "contact-6",
    ]);
    await admin.query(
      "UPDATE loan.campaigns SET payload=jsonb_set(payload,'{status}','\"Paused\"') WHERE workspace_id=$1 AND id='campaign-a'",
      [f.workspaceId],
    );
    expect((await queue.list(f)).total).toBe(1);
    await admin.query(
      "UPDATE loan.funnels SET payload=jsonb_set(payload,'{readyForAdvisorStage}','\"Disbursed\"') WHERE workspace_id=$1",
      [f.workspaceId],
    );
    expect((await queue.list(f)).total).toBe(0);
  });

  it("isolates workspaces and checks current membership and read permissions", async () => {
    const f = await fixture(),
      other = await fixture();
    await analysis(f, 0, "ready_to_apply", "NEGATIVE");
    expect((await queue.list(other)).items[0]?.intent).toBeNull();
    await expect(
      queue.list({ ...f, grantedPermissions: [] }),
    ).rejects.toMatchObject({ code: "LOAN_ADVISOR_QUEUE_FORBIDDEN" });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1 WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await expect(queue.list(f)).rejects.toMatchObject({
      code: "LOAN_ADVISOR_QUEUE_FORBIDDEN",
    });
    await expect(queue.list(other, { limit: 101 })).rejects.toMatchObject({
      code: "LOAN_ADVISOR_QUEUE_INPUT_INVALID",
    });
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
        stages: [
          "New enquiry",
          "Application submitted",
          "Under review",
          "Disbursed",
          "Closed",
        ],
        readyForAdvisorStage: "Application submitted",
      },
    ],
    applications: ["a", "b"].flatMap((suffix) =>
      contacts.map((c) => ({
        id: `lead-${suffix}-${c.id.split("-")[1]}`,
        contactId: c.id,
        product: "Home loan",
        amount: 100,
        stage: "Application submitted",
        stageEnteredAt: new Date(
          Date.UTC(2026, 8, 20 + Number(c.id.split("-")[1])),
        ).toISOString(),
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

function output(intent: string, sentiment: string, confidence = 0.9) {
  return {
    intent: {
      primary: intent,
      secondary: [],
      confidence,
      evidenceMessageIds: [],
    },
    sentiment: { label: sentiment, confidence: 0.9, evidenceMessageIds: [] },
    replyDraft: { text: "Reply", language: "English", evidenceRefs: [] },
    proposedActions: [],
  };
}
async function analysis(
  actor: ActorContext,
  index: number,
  intent: string,
  sentiment: string,
  options: {
    confidence?: number;
    status?: string;
    reason?: string;
    invalid?: boolean;
  } = {},
) {
  const result = await whatsapp.admit(actor, {
    accountId: "test",
    providerMessageId: randomUUID(),
    sender: `9190000000${String(index).padStart(2, "0")}`,
    text: "Customer update",
    occurredAt: new Date().toISOString(),
    payloadHash: "a".repeat(64),
  });
  const id = randomUUID();
  await admin.query(
    "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status,reason,model_output,tool_result) SELECT workspace_id,$3,admission_id,contact_id,$4,$5,$6::jsonb,$7::jsonb FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND admission_id=$2",
    [
      actor.workspaceId,
      result.admissionId,
      id,
      options.status ?? "SENT",
      options.reason ?? null,
      JSON.stringify(
        options.invalid
          ? { intent: { primary: intent } }
          : output(intent, sentiment, options.confidence),
      ),
      JSON.stringify({
        results: [],
        workspaceRevision: "1",
        summaryVersion: null,
        suppressReply: false,
      }),
    ],
  );
  await admin.query(
    "UPDATE loan.whatsapp_admissions SET status='COMPLETED' WHERE workspace_id=$1 AND admission_id=$2",
    [actor.workspaceId, result.admissionId],
  );
  return id;
}
