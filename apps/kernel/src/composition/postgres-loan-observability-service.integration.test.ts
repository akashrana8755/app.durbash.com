import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import { sql } from "kysely";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { securityDirectory } from "../database/paths.js";
import { PostgresLoanCloudInbox } from "./postgres-loan-cloud-inbox.js";
import { PostgresLoanObservabilityService } from "./postgres-loan-observability-service.js";
import type {
  LoanProviderCallObservation,
  LoanTelemetryEvent,
} from "../loan-observability/contracts.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const tenants: string[] = [];
let connection: PostgresConnection;
let unit: PostgresTenantUnitOfWork;
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','observability-test',$1::text,'Observability test')",
    [principal],
  );
  connection = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "observability-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  unit = new PostgresTenantUnitOfWork(connection);
});
afterAll(async () => {
  await connection?.destroy();
  if (tenants.length)
    await admin.query(
      "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
      [tenants],
    );
  await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
    principal,
  ]);
  await admin.end();
});
async function fixture() {
  const workspace = workspaceId(randomUUID());
  tenants.push(workspace);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Observability test')",
    [workspace, `observe-${workspace}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write'])",
    [workspace, principal],
  );
  const actor: ActorContext = {
    workspaceId: workspace,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "DEV_JWT",
    membershipRole: "OWNER",
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
    grantedPermissions: ["loan:read", "loan:write"],
  };
  const warning = vi.fn();
  return {
    actor,
    warning,
    service: new PostgresLoanObservabilityService(unit, async () => actor, {
      onError: warning,
    }),
  };
}
async function incoming(
  actor: ActorContext,
  id = randomUUID(),
  state = "PENDING",
) {
  const inbox = new PostgresLoanCloudInbox(unit);
  const input = {
    accountId: "whap-account",
    providerMessageId: id,
    sender: "919000000001",
    text: "Never expose this private customer text",
    occurredAt: new Date().toISOString(),
  };
  await inbox.enqueue(actor, [
    {
      ...input,
      payloadHash: createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex"),
    },
  ]);
  const row = (
    await admin.query<{ receipt_sequence: string; trace_id: string }>(
      "UPDATE loan.whatsapp_cloud_inbox SET state=$3 WHERE workspace_id=$1 AND provider_message_id=$2 RETURNING receipt_sequence::text,trace_id",
      [actor.workspaceId, id, state],
    )
  ).rows[0]!;
  return {
    inboxId: row.receipt_sequence,
    correlation: {
      workspaceId: actor.workspaceId,
      traceId: row.trace_id,
      accountId: input.accountId,
      providerMessageId: id,
    },
  };
}
function call(
  correlation: LoanProviderCallObservation["correlation"],
  overrides: Partial<LoanProviderCallObservation> = {},
): LoanProviderCallObservation {
  const now = Date.now();
  return {
    correlation: correlation!,
    physicalCallId: randomUUID(),
    purpose: "reply",
    provider: "openai",
    model: "gpt-4.1-mini",
    status: "succeeded",
    durationMs: 200,
    startedAt: new Date(now - 200).toISOString(),
    finishedAt: new Date(now).toISOString(),
    businessRound: 1,
    repairAttempt: 0,
    usage: { inputTokens: 100, outputTokens: 30, cachedInputTokens: 20 },
    estimatedCostUsd: 0.001,
    ...overrides,
  };
}
describe("loan observability persistence and Owner reads", () => {
  it("audits scoped definer functions, fixed search paths and append-only metadata capabilities", async () => {
    const source = await readFile(
      `${securityDirectory}/catalog-audit.sql`,
      "utf8",
    );
    await expect(admin.query(source)).resolves.toBeDefined();
    for (const [mutation, error] of [
      [
        "GRANT DELETE ON loan.activity_events TO durbash_app",
        /grant|capability|privilege/iu,
      ],
      [
        "GRANT SELECT (model) ON loan.provider_call_observations TO durbash_worker",
        /column.*grant|column.*capability|column.*privilege/iu,
      ],
      [
        "GRANT EXECUTE ON FUNCTION loan.prune_observability(integer,text) TO durbash_worker",
        /Scoped observability function/iu,
      ],
      [
        "ALTER FUNCTION loan.assert_observability_owner(integer) SET search_path=public",
        /fixed search_path/iu,
      ],
    ] as const) {
      await admin.query("BEGIN");
      try {
        await admin.query(mutation);
        await expect(admin.query(source)).rejects.toThrow(error);
      } finally {
        await admin.query("ROLLBACK");
      }
    }
    await expect(admin.query(source)).resolves.toBeDefined();
  });
  it("stores projected metadata, physical repair/continuation calls and explicit unknown usage without private payloads", async () => {
    const f = await fixture();
    const queued = await incoming(f.actor);
    const event: LoanTelemetryEvent & { text: string } = {
      correlation: queued.correlation,
      stage: "queue",
      outcome: "retry",
      occurredAt: new Date().toISOString(),
      errorCode: "LOAN_PROVIDER_THROTTLED",
      text: "Never expose this private customer text",
    };
    f.service.record(event);
    const first = call(queued.correlation);
    f.service.observeProviderCall(first);
    f.service.observeProviderCall(first); // Duplicate observation delivery is idempotent.
    f.service.observeProviderCall(
      call(queued.correlation, {
        purpose: "repair",
        repairAttempt: 1,
        durationMs: 400,
      }),
    );
    f.service.observeProviderCall(
      call(queued.correlation, {
        purpose: "continuation",
        businessRound: 2,
        status: "unknown",
        durationMs: 600,
        usage: null,
        estimatedCostUsd: null,
      }),
    );
    f.service.observeProviderCall(
      call(queued.correlation, {
        purpose: "document-extraction",
        durationMs: 800,
      }),
    );
    f.service.observeProviderCall(
      call(queued.correlation, {
        status: "throttled",
        attempted: false,
        usage: null,
        estimatedCostUsd: null,
        durationMs: 0,
      }),
    );
    await Promise.all([f.service.flush(), f.service.flush()]);
    const detail = await f.service.detail(f.actor, queued.inboxId);
    expect(detail.activity).toMatchObject({
      status: "queued",
      measured: true,
      traceId: queued.correlation.traceId,
    });
    expect(detail.events).toHaveLength(1);
    expect(detail.calls).toHaveLength(5);
    expect(detail.calls.find((c) => c.status === "unknown")?.usage).toBeNull();
    expect(JSON.stringify(detail)).not.toContain("Never expose");
    expect(JSON.stringify(detail)).not.toContain("919000000001");
    expect(JSON.stringify(detail)).not.toContain("Authorization");
    const summary = await f.service.summary(f.actor, "today");
    expect(summary.calls).toMatchObject({
      attempted: 4,
      notAttempted: 1,
      succeeded: 3,
      unknown: 1,
      throttled: 1,
      repairs: 1,
      continuations: 1,
      documents: 1,
    });
    expect(summary.tokens).toEqual({
      inputTokens: 300,
      outputTokens: 90,
      cachedInputTokens: 60,
      knownCalls: 3,
      unknownCalls: 1,
    });
    expect(summary.latency.medianMs).toBe(500);
    expect(summary.latency.p95Ms).toBeCloseTo(770);
    expect(summary.estimatedCostUsd).toBeCloseTo(0.003);
    expect(summary).toMatchObject({
      costKnownCalls: 3,
      costUnknownCalls: 1,
      retryEvents: 1,
      messages: 1,
      measuredMessages: 1,
    });
  });
  it("enforces current Owner role, stale permissions, tenant isolation and exact bounded keyset pages", async () => {
    const a = await fixture();
    const b = await fixture();
    const first = await incoming(a.actor);
    const next = await incoming(a.actor);
    const other = await incoming(b.actor);
    a.service.record({
      correlation: first.correlation,
      stage: "receipt",
      outcome: "succeeded",
      occurredAt: new Date().toISOString(),
    });
    await a.service.flush();
    const page = await a.service.activity(a.actor, {
      limit: 1,
      channel: "whap",
    });
    expect(page.items[0]?.inboxId).toBe(next.inboxId);
    expect(page.nextCursor).toBe(next.inboxId);
    expect(
      (await a.service.activity(a.actor, { limit: 1, after: page.nextCursor! }))
        .items[0]?.inboxId,
    ).toBe(first.inboxId);
    await expect(
      a.service.detail(a.actor, other.inboxId),
    ).rejects.toMatchObject({ code: "LOAN_OBSERVABILITY_NOT_FOUND" });
    const visible = await unit.withActor(
      b.actor,
      async (scope) =>
        (
          await sql<{
            n: number;
          }>`SELECT count(*)::integer AS n FROM loan.activity_events`.execute(
            tenantDatabase(scope),
          )
        ).rows[0]!.n,
    );
    expect(visible).toBe(0);
    await expect(
      a.service.summary({ ...a.actor, membershipRole: "OPERATOR" }),
    ).rejects.toMatchObject({ code: "LOAN_OBSERVABILITY_OWNER_REQUIRED" });
    await admin.query(
      "UPDATE iam.workspace_memberships SET role='OPERATOR' WHERE workspace_id=$1 AND principal_id=$2",
      [a.actor.workspaceId, principal],
    );
    await expect(a.service.activity(a.actor)).rejects.toMatchObject({
      code: "LOAN_OBSERVABILITY_OWNER_REQUIRED",
    });
    await admin.query(
      "UPDATE iam.workspace_memberships SET role='OWNER',permissions_version=2 WHERE workspace_id=$1 AND principal_id=$2",
      [a.actor.workspaceId, principal],
    );
    await expect(a.service.summary(a.actor)).rejects.toMatchObject({
      code: "LOAN_OBSERVABILITY_OWNER_REQUIRED",
    });
  });
  it("shows human takeover as paused, terminal quarantine as failed and historical rows as unmeasured", async () => {
    const f = await fixture();
    const paused = await incoming(f.actor, randomUUID(), "DONE");
    const failed = await incoming(f.actor, randomUUID(), "DEAD_LETTER");
    await admin.query(
      "INSERT INTO loan.contacts(workspace_id,id,position,payload) VALUES($1,'private-contact',0,$2::jsonb)",
      [
        f.actor.workspaceId,
        JSON.stringify({
          id: "private-contact",
          name: "Private Customer",
          phone: "919000000001",
        }),
      ],
    );
    const message = (
      await admin.query<{ position: string }>(
        "INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES($1,'private-message',$2::jsonb,clock_timestamp()) RETURNING position::text",
        [
          f.actor.workspaceId,
          JSON.stringify({
            id: "private-message",
            contactId: "private-contact",
            text: "Secret transcript",
            direction: "inbound",
          }),
        ],
      )
    ).rows[0]!;
    await admin.query(
      "INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,status,reason) VALUES($1,$2,$3,$4,$5,'private-contact','private-message',$6,'SUPPRESSED','HUMAN_TAKEOVER')",
      [
        f.actor.workspaceId,
        randomUUID(),
        paused.correlation.accountId,
        paused.correlation.providerMessageId,
        "a".repeat(64),
        message.position,
      ],
    );
    expect(
      (await f.service.detail(f.actor, paused.inboxId)).activity,
    ).toMatchObject({
      status: "paused",
      reason: "HUMAN_TAKEOVER",
      measured: false,
    });
    expect(
      (await f.service.detail(f.actor, failed.inboxId)).activity.status,
    ).toBe("failed");
    expect(
      (await f.service.activity(f.actor, { status: "paused" })).items.map(
        (i) => i.inboxId,
      ),
    ).toEqual([paused.inboxId]);
    expect((await f.service.summary(f.actor)).estimatedCostUsd).toBeNull();
    const sent = await incoming(f.actor, randomUUID(), "DONE");
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET received_at=clock_timestamp()-interval '10 seconds' WHERE workspace_id=$1 AND provider_message_id=$2",
      [f.actor.workspaceId, sent.correlation.providerMessageId],
    );
    const sentMessage = (
      await admin.query<{ position: string }>(
        "INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES($1,'sent-input',$2::jsonb,clock_timestamp()) RETURNING position::text",
        [
          f.actor.workspaceId,
          JSON.stringify({
            id: "sent-input",
            contactId: "private-contact",
            text: "More private text",
            direction: "inbound",
          }),
        ],
      )
    ).rows[0]!;
    const admissionId = randomUUID(),
      turnId = randomUUID();
    await admin.query(
      "INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,status,reason,campaign_id,lead_id,agent_id,binding_version) VALUES($1,$2,$3,$4,$5,'private-contact','sent-input',$6,'COMPLETED','RESPONSE_SENT','campaign','lead','agent',1)",
      [
        f.actor.workspaceId,
        admissionId,
        sent.correlation.accountId,
        sent.correlation.providerMessageId,
        "b".repeat(64),
        sentMessage.position,
      ],
    );
    await admin.query(
      "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status) VALUES($1,$2,$3,'private-contact','SENT')",
      [f.actor.workspaceId, turnId, admissionId],
    );
    await admin.query(
      "INSERT INTO loan.response_outbox(workspace_id,turn_id,outbound_message_id,account_id,recipient,reply_text,status,sent_at) SELECT workspace_id,$2,'sent-output',account_id,'919000000001','Private reply text','SENT',received_at+interval '1 second' FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$3",
      [f.actor.workspaceId, turnId, sent.correlation.providerMessageId],
    );
    f.service.record({
      correlation: sent.correlation,
      stage: "send",
      outcome: "succeeded",
      occurredAt: new Date().toISOString(),
    });
    await f.service.flush();
    const summary = await f.service.summary(f.actor);
    expect(summary.replyLatency).toEqual({
      medianMs: 1000,
      p95Ms: 1000,
      measuredReplies: 1,
    });
    expect(summary.outcomes).toMatchObject({ sent: 1, failed: 1, paused: 1 });
    expect(summary.replySuccessRate).toBe(50);
    expect(
      (await f.service.activity(f.actor, { contactId: "private-contact" }))
        .items,
    ).toHaveLength(2);
  });
  it("drops invalid/private metadata and cross-tenant observations without changing business flow", async () => {
    const a = await fixture();
    const b = await fixture();
    const queued = await incoming(a.actor);
    a.service.record({
      correlation: queued.correlation,
      stage: "queue",
      outcome: "failed",
      occurredAt: new Date().toISOString(),
      errorCode: "raw secret error",
    });
    a.service.observeProviderCall(
      call(queued.correlation, {
        usage: { inputTokens: 1, outputTokens: -1, cachedInputTokens: 0 },
      }),
    );
    a.service.record({
      correlation: { ...queued.correlation, workspaceId: b.actor.workspaceId },
      stage: "receipt",
      outcome: "succeeded",
      occurredAt: new Date().toISOString(),
    });
    await expect(a.service.flush()).resolves.toBeUndefined();
    expect(
      (await a.service.detail(a.actor, queued.inboxId)).events,
    ).toHaveLength(0);
    expect(a.warning).toHaveBeenCalledWith("LOAN_TELEMETRY_SCOPE_MISMATCH");
  });
  it("prunes only this tenant's old technical rows, retaining recent observations and original inbox/transcript", async () => {
    const a = await fixture();
    const b = await fixture();
    const qa = await incoming(a.actor);
    const qb = await incoming(b.actor);
    for (const [f, q] of [
      [a, qa],
      [b, qb],
    ] as const) {
      f.service.record({
        correlation: q.correlation,
        stage: "receipt",
        outcome: "succeeded",
        occurredAt: new Date().toISOString(),
      });
      f.service.observeProviderCall(call(q.correlation));
      await f.service.flush();
    }
    await admin.query(
      "UPDATE loan.activity_events SET recorded_at=clock_timestamp()-interval '31 days' WHERE workspace_id=ANY($1::uuid[])",
      [[a.actor.workspaceId, b.actor.workspaceId]],
    );
    await admin.query(
      "UPDATE loan.provider_call_observations SET recorded_at=clock_timestamp()-interval '31 days' WHERE workspace_id=ANY($1::uuid[])",
      [[a.actor.workspaceId, b.actor.workspaceId]],
    );
    a.service.record({
      correlation: qa.correlation,
      stage: "context",
      outcome: "succeeded",
      occurredAt: new Date().toISOString(),
    });
    await a.service.flush();
    expect(await a.service.prune()).toEqual({ events: 1, calls: 1 });
    expect((await a.service.detail(a.actor, qa.inboxId)).events).toHaveLength(
      1,
    );
    expect((await b.service.detail(b.actor, qb.inboxId)).events).toHaveLength(
      1,
    );
    expect((await a.service.activity(a.actor)).items).toHaveLength(1);
  });
  it("keeps a bounded batch during a writer outage and recovers without duplicating provider observations", async () => {
    const f = await fixture();
    const q = await incoming(f.actor);
    let unavailable = true;
    const writer = new PostgresLoanObservabilityService(
      unit,
      async () => {
        if (unavailable) throw new Error("Private dependency diagnostic");
        return f.actor;
      },
      { maxBuffer: 1, onError: f.warning },
    );
    writer.observeProviderCall(call(q.correlation));
    writer.observeProviderCall(call(q.correlation));
    await expect(writer.flush()).resolves.toBeUndefined();
    expect(f.warning).toHaveBeenCalledWith("LOAN_TELEMETRY_BUFFER_FULL");
    expect(f.warning).toHaveBeenCalledWith("LOAN_TELEMETRY_WRITE_FAILED");
    unavailable = false;
    await writer.flush();
    expect((await f.service.detail(f.actor, q.inboxId)).calls).toHaveLength(1);
    expect((await f.service.activity(f.actor)).items[0]?.status).toBe("queued");
  });
});
