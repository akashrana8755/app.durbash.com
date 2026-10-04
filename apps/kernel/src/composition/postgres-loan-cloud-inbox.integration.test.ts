import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import { sql } from "kysely";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
  type TenantScope,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import { createLoanTelemetry } from "../loan-observability/telemetry.js";
import type { LoanTelemetryEvent } from "../loan-observability/contracts.js";
import {
  PostgresLoanCloudInbox,
  type CloudReceipt,
} from "./postgres-loan-cloud-inbox.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
let db: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let inbox: PostgresLoanCloudInbox;
const accountId = `meta:${randomUUID()}`;
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','cloud-inbox-test',$1::text,'Cloud inbox test')",
    [principal],
  );
  db = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "cloud-inbox-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(db);
  inbox = new PostgresLoanCloudInbox(uow);
});
afterAll(async () => {
  await db?.destroy();
  if (workspaces.length)
    await admin.query(
      "DELETE FROM audit.audit_events WHERE workspace_id=ANY($1::uuid[])",
      [workspaces],
    );
  if (workspaces.length)
    await admin.query(
      "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
      [workspaces],
    );
  await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
    principal,
  ]);
  await admin.end();
});
async function fixture(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Cloud inbox test')",
    [id, `cloud-inbox-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write'])",
    [id, principal],
  );
  await admin.query(
    "INSERT INTO loan.workspaces(workspace_id,updated_by_principal_id) VALUES($1,$2)",
    [id, principal],
  );
  return {
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "WEBHOOK",
    membershipRole: "OWNER",
    grantedPermissions: ["loan:read", "loan:write"],
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  };
}
function message(
  providerMessageId = `wamid.${randomUUID()}`,
): VerifiedWhatsappMessage {
  const fields = {
    accountId,
    providerMessageId,
    sender: "15551234567",
    text: "Customer request",
    occurredAt: new Date().toISOString(),
  };
  return {
    ...fields,
    payloadHash: createHash("sha256")
      .update(JSON.stringify(fields))
      .digest("hex"),
  };
}
function handler(
  receive: LoanWhatsappIncomingHandler["receive"],
): LoanWhatsappIncomingHandler {
  return { receive } as LoanWhatsappIncomingHandler;
}
async function rows(actor: ActorContext) {
  return (
    await admin.query<{
      state: string;
      attempts: number;
      lease_token: string | null;
      last_error_code: string | null;
      message: VerifiedWhatsappMessage;
    }>(
      "SELECT state,attempts,lease_token,last_error_code,message FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 ORDER BY received_at",
      [actor.workspaceId],
    )
  ).rows;
}
function receipt(
  providerMessageId: string,
  status: CloudReceipt["status"],
  at = new Date(),
): CloudReceipt {
  return { accountId, providerMessageId, status, occurredAt: at.toISOString() };
}
async function makeOutgoing(
  actor: ActorContext,
  providerMessageId: string,
  kind: "LAUNCH" | "RESPONSE" = "LAUNCH",
) {
  const id = actor.workspaceId;
  await admin.query(
    "INSERT INTO loan.contacts(workspace_id,id,position,payload) VALUES($1,'contact',0,$2::jsonb)",
    [
      id,
      JSON.stringify({
        id: "contact",
        name: "Synthetic Customer",
        phone: "+15551234567",
      }),
    ],
  );
  await admin.query(
    "INSERT INTO loan.agents(workspace_id,id,position,payload) VALUES($1,'agent',0,'{\"id\":\"agent\"}')",
    [id],
  );
  await admin.query(
    "INSERT INTO loan.templates(workspace_id,id,position,payload) VALUES($1,'template',0,'{\"id\":\"template\"}')",
    [id],
  );
  await admin.query(
    'INSERT INTO loan.funnels(workspace_id,id,position,payload) VALUES($1,\'funnel\',0,\'{"id":"funnel","product":"Home loan"}\')',
    [id],
  );
  const campaign = {
    id: "campaign",
    product: "Home loan",
    status: "Running",
    agentId: "agent",
    funnelId: "funnel",
    templateId: "template",
    leads: [{ contactId: "contact", applicationId: "lead", delivery: "Sent" }],
  };
  await admin.query(
    "INSERT INTO loan.campaigns(workspace_id,id,position,payload) VALUES($1,'campaign',0,$2::jsonb)",
    [id, JSON.stringify(campaign)],
  );
  const payload = {
    id: "outgoing",
    contactId: "contact",
    direction: "outbound",
    channel: "whatsapp-cloud",
    sender: "Campaign assistant",
    text: "Approved template content",
    at: new Date().toISOString(),
    deliveryStatus: "sent",
    deliveryUpdatedAt: new Date().toISOString(),
  };
  await admin.query(
    "INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES($1,'outgoing',$2::jsonb,$3)",
    [id, JSON.stringify(payload), payload.at],
  );
  if (kind === "LAUNCH") {
    await admin.query(
      "INSERT INTO loan.outbound_commands(workspace_id,command_id,kind,contact_id,campaign_id,lead_id,binding_version,request_json,account_id,recipient,reply_text,outbound_message_id,status,processing_token,provider_message_id,principal_id) VALUES($1,$2,'LAUNCH','contact','campaign','lead',1,'{}',$3,'15551234567','Approved template content','outgoing','SENT',$4,$5,$6)",
      [id, randomUUID(), accountId, randomUUID(), providerMessageId, principal],
    );
  } else {
    const admissionId = randomUUID();
    const turnId = randomUUID();
    await admin.query(
      "INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES($1,'incoming',$2::jsonb,$3)",
      [
        id,
        JSON.stringify({
          id: "incoming",
          contactId: "contact",
          direction: "inbound",
          text: "Hello",
          at: payload.at,
        }),
        payload.at,
      ],
    );
    await admin.query(
      "INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,campaign_id,lead_id,agent_id,binding_version,status) VALUES($1,$2,$3,'wamid.incoming',$4,'contact','incoming',0,'campaign','lead','agent',1,'COMPLETED')",
      [id, admissionId, accountId, "a".repeat(64)],
    );
    await admin.query(
      "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status) VALUES($1,$2,$3,'contact','SENT')",
      [id, turnId, admissionId],
    );
    await admin.query(
      "INSERT INTO loan.response_outbox(workspace_id,turn_id,outbound_message_id,account_id,recipient,reply_text,status,provider_message_id) VALUES($1,$2,'outgoing',$3,'15551234567','Approved template content','SENT',$4)",
      [id, turnId, accountId, providerMessageId],
    );
  }
  return payload;
}

describe("durable WhatsApp Cloud inbox", () => {
  it("retains verified unresolved senders for owner review without replaying permanent admission failures", async () => {
    const actor = await fixture();
    const event = { ...message(), accountId: "whap-account" };
    const admit = vi.fn(async () => {
      throw applicationFailure({
        code: "LOAN_WHATSAPP_SENDER_UNRESOLVED",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "Synthetic unresolved customer",
      });
    });
    const receiving = new PostgresLoanCloudInbox(uow, { admit });
    await receiving.enqueue(actor, [event]);
    await receiving.enqueue(actor, [event]);
    expect(await rows(actor)).toMatchObject([
      {
        state: "DEAD_LETTER",
        attempts: 0,
        last_error_code: "LOAN_WHATSAPP_SENDER_UNRESOLVED",
        lease_token: null,
      },
    ]);
    const receive = vi.fn<LoanWhatsappIncomingHandler["receive"]>();
    expect(await receiving.tick(actor, handler(receive))).toMatchObject({
      claimed: false,
    });
    expect(receive).not.toHaveBeenCalled();
    await receiving.retry(actor, {
      accountId: event.accountId,
      providerMessageId: event.providerMessageId,
      reason: "Customer mapping has been corrected",
    });
    receive.mockResolvedValue({
      admissionId: randomUUID(),
      status: "COMPLETED",
      duplicate: false,
      reason: "RESPONSE_SENT",
    });
    expect(await receiving.tick(actor, handler(receive))).toMatchObject({
      completed: true,
    });
  });
  it("commits lightweight admission with the inbox and rolls both back on failure", async () => {
    const actor = await fixture();
    const admit = vi.fn(async (scope: TenantScope) => {
      await sql`UPDATE loan.workspaces SET revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        tenantDatabase(scope),
      );
    });
    const accepting = new PostgresLoanCloudInbox(uow, { admit });
    const ignored = { ...message(), accountId: "whap-account" };
    await accepting.enqueue(actor, [ignored], false);
    await accepting.enqueue(actor, [ignored], true);
    expect(admit).not.toHaveBeenCalled();
    const accepted = { ...message(), accountId: "whap-account" };
    await accepting.enqueue(actor, [accepted]);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(
      (await rows(actor)).find(
        (row) => row.message.providerMessageId === accepted.providerMessageId,
      )?.state,
    ).toBe("PENDING");
    const rejected = new PostgresLoanCloudInbox(uow, {
      admit: async (scope) => {
        await sql`UPDATE loan.workspaces SET revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        );
        throw new Error("synthetic admission failure");
      },
    });
    await expect(
      rejected.enqueue(actor, [{ ...message(), accountId: "whap-account" }]),
    ).rejects.toThrow("synthetic admission failure");
    expect(await rows(actor)).toHaveLength(2);
    expect(
      (
        await admin.query<{ revision: string }>(
          "SELECT revision FROM loan.workspaces WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows[0]!.revision,
    ).toBe("1");
  });
  it("renews a live slow-handler lease and never starts its next message early", async () => {
    const actor = await fixture();
    const queue = new PostgresLoanCloudInbox(uow, { leaseMs: 1000 });
    await queue.enqueue(actor, [message(), message()]);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockImplementation(async () => {
        started();
        await gate;
        return {
          admissionId: randomUUID(),
          status: "COMPLETED",
          duplicate: false,
          reason: "RESPONSE_SENT",
        };
      });
    const tick = queue.tick(actor, handler(receive));
    await running;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await queue.tick(actor, handler(receive))).toMatchObject({
      claimed: false,
    });
    expect(receive).toHaveBeenCalledTimes(1);
    release();
    await tick;
  });

  it("recovers an expired partition after a crash while a stalled customer leaves other customers free", async () => {
    const actor = await fixture();
    const first = message();
    await inbox.enqueue(actor, [first, message()]);
    const abandonedLease = randomUUID();
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET state='PROCESSING',attempts=1,lease_token=$2,available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND provider_message_id=$3",
      [actor.workspaceId, abandonedLease, first.providerMessageId],
    );
    await admin.query(
      "UPDATE loan.inbound_partitions SET lease_token=$2,lease_until=clock_timestamp()-interval '1 second',active_receipt_sequence=(SELECT receipt_sequence FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$3) WHERE workspace_id=$1",
      [actor.workspaceId, abandonedLease, first.providerMessageId],
    );
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stalled = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockImplementation(async (event) => {
        expect(event.providerMessageId).toBe(first.providerMessageId);
        started();
        await gate;
        return {
          admissionId: randomUUID(),
          status: "COMPLETED",
          duplicate: false,
          reason: "RESPONSE_SENT",
        };
      });
    const tick = inbox.tick(actor, handler(stalled));
    await running;
    const other = { ...message(), sender: "15557777777" };
    await inbox.enqueue(actor, [other]);
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "RESPONSE_SENT",
      });
    expect(await inbox.tick(actor, handler(receive))).toMatchObject({
      completed: true,
    });
    expect(receive).toHaveBeenCalledWith(other, actor.requestId, actor.traceId);
    expect(await inbox.tick(actor, handler(receive))).toMatchObject({
      claimed: false,
    });
    release();
    await tick;
    expect((await rows(actor))[0]).toMatchObject({
      state: "DONE",
      attempts: 2,
    });
  });

  it("lists failure metadata with ordered pagination and rejects stale read permissions", async () => {
    const actor = await fixture();
    await inbox.enqueue(
      actor,
      Array.from({ length: 3 }, (_, index) => ({
        ...message(),
        sender: `1555123400${index}`,
      })),
    );
    for (let index = 0; index < 3; index++)
      await inbox.tick(
        actor,
        handler(async () => {
          throw Object.assign(new Error("Synthetic invalid configuration"), {
            code: "INVALID_CONFIGURATION",
            retryable: false,
          });
        }),
      );
    const first = await inbox.listFailures(actor, { limit: 2 });
    expect(first.failures).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const next = await inbox.listFailures(actor, {
      limit: 2,
      after: first.nextCursor!,
    });
    expect(next.failures).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    expect(BigInt(next.failures[0]!.receiptSequence)).toBeGreaterThan(
      BigInt(first.failures[1]!.receiptSequence),
    );
    expect(Object.keys(first.failures[0]!).sort()).toEqual(
      [
        "accountId",
        "providerMessageId",
        "state",
        "lastErrorCode",
        "attempts",
        "receivedAt",
        "receiptSequence",
      ].sort(),
    );
    await expect(
      inbox.listFailures({ ...actor, membershipRole: "OPERATOR" }),
    ).rejects.toMatchObject({ code: "LOAN_INBOUND_QUEUE_FORBIDDEN" });
    await expect(
      inbox.readMetrics({ ...actor, permissionsVersion: 999 }),
    ).rejects.toMatchObject({ code: "LOAN_INBOUND_QUEUE_FORBIDDEN" });
  });

  it("processes different customers concurrently but orders one phone across accounts and provider timestamps", async () => {
    const actor = await fixture();
    const first = {
      ...message(),
      sender: "919876543210",
      occurredAt: "2026-10-03T12:00:00.000Z",
    };
    const second = {
      ...message(),
      sender: "9876543210",
      accountId: "whap-account",
      occurredAt: "2026-10-02T12:00:00.000Z",
    };
    const other = { ...message(), sender: "15557777777" };
    await inbox.enqueue(actor, [first, second, other]);
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET received_at='2026-10-01T00:00:00Z' WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockImplementation(async () => {
        await gate;
        return {
          admissionId: randomUUID(),
          status: "COMPLETED",
          duplicate: false,
          reason: "RESPONSE_SENT",
        };
      });
    const running = Array.from({ length: 4 }, () =>
      inbox.tick(actor, handler(receive)),
    );
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2));
    expect(
      receive.mock.calls.map((call) => call[0].providerMessageId).sort(),
    ).toEqual([first.providerMessageId, other.providerMessageId].sort());
    expect((await inbox.readMetrics(actor)).activePartitions).toBe(2);
    release();
    const results = await Promise.all(running);
    expect(results.filter((result) => result.claimed)).toHaveLength(2);
    const next = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "RESPONSE_SENT",
      });
    await inbox.tick(actor, handler(next));
    expect(next).toHaveBeenCalledWith(second, actor.requestId, actor.traceId);
    expect((await rows(actor)).every((row) => row.state === "DONE")).toBe(true);
  });

  it("keeps retry/backoff and dead letters ahead of later messages, without blocking another customer", async () => {
    const actor = await fixture();
    const queue = new PostgresLoanCloudInbox(uow, {
      maxAttempts: 2,
      retryBaseMs: 1000,
      retryMaxMs: 2000,
      random: () => 1,
    });
    const first = message();
    const later = message();
    await queue.enqueue(actor, [first, later]);
    const failed = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockRejectedValue({
        code: "TEMPORARY_PROVIDER_FAILURE",
        retryable: true,
      });
    expect(await queue.tick(actor, handler(failed))).toMatchObject({
      claimed: true,
      state: "PENDING",
    });
    expect(await queue.tick(actor, handler(failed))).toMatchObject({
      claimed: false,
    });
    await queue.enqueue(actor, [{ ...message(), sender: "15557777777" }]);
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "RESPONSE_SENT",
      });
    await queue.tick(actor, handler(receive));
    expect(receive).toHaveBeenCalledTimes(1);
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND provider_message_id=$2",
      [actor.workspaceId, first.providerMessageId],
    );
    expect(await queue.tick(actor, handler(failed))).toMatchObject({
      claimed: true,
      state: "DEAD_LETTER",
    });
    expect(await queue.tick(actor, handler(receive))).toMatchObject({
      claimed: false,
    });
    const metrics = await queue.readMetrics(actor);
    expect(metrics).toMatchObject({
      deadLetter: 1,
      pending: 1,
      processing: 0,
      activePartitions: 0,
    });
    await expect(
      queue.retry(
        { ...actor, membershipRole: "OPERATOR" },
        {
          accountId,
          providerMessageId: first.providerMessageId,
          reason: "Provider recovered",
        },
      ),
    ).rejects.toMatchObject({ code: "LOAN_INBOUND_RETRY_FORBIDDEN" });
    await queue.retry(actor, {
      accountId,
      providerMessageId: first.providerMessageId,
      reason: "Provider recovered",
    });
    await queue.tick(actor, handler(receive));
    await queue.tick(actor, handler(receive));
    expect(
      receive.mock.calls.slice(1).map((call) => call[0].providerMessageId),
    ).toEqual([first.providerMessageId, later.providerMessageId]);
  });

  it("does not burn poison-message attempts for a shared provider quota delay", async () => {
    const actor = await fixture();
    const queue = new PostgresLoanCloudInbox(uow, { maxAttempts: 1 });
    await queue.enqueue(actor, [message()]);
    expect(
      await queue.tick(
        actor,
        handler(async () => {
          throw Object.assign(new Error("Synthetic quota delay"), {
            code: "LOAN_PROVIDER_THROTTLED",
            retryable: true,
          });
        }),
      ),
    ).toMatchObject({ state: "PENDING" });
    expect((await rows(actor))[0]).toMatchObject({
      state: "PENDING",
      attempts: 0,
      last_error_code: "LOAN_PROVIDER_THROTTLED",
    });
    expect(await queue.tick(actor, handler(vi.fn()))).toMatchObject({
      claimed: false,
    });
  });
  it("defers a send-budget refusal for its one-second window without consuming an attempt", async () => {
    const actor = await fixture();
    const queue = new PostgresLoanCloudInbox(uow, { maxAttempts: 1 });
    await queue.enqueue(actor, [message()]);
    await queue.tick(
      actor,
      handler(async () => {
        throw applicationFailure({
          code: "LOAN_PROVIDER_THROTTLED",
          category: "RATE_LIMIT",
          retryable: true,
          safeMessage: "Synthetic one-second send limit",
          details: { retryAfterMs: 1000 },
        });
      }),
    );
    const saved = await admin.query<{ attempts: number; delay_ms: number }>(
      "SELECT attempts,extract(epoch FROM available_at-clock_timestamp())*1000 AS delay_ms FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(saved.rows[0]!.attempts).toBe(0);
    expect(Number(saved.rows[0]!.delay_ms)).toBeGreaterThan(0);
    expect(Number(saved.rows[0]!.delay_ms)).toBeLessThanOrEqual(1000);
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "RESPONSE_SENT",
      });
    expect(await queue.tick(actor, handler(receive))).toMatchObject({
      claimed: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await queue.tick(actor, handler(receive))).toMatchObject({
      completed: true,
    });
    expect(receive).toHaveBeenCalledTimes(1);
  });

  it("freezes uncertain delivery and requires reconciliation before releasing later messages", async () => {
    const actor = await fixture();
    const first = message("wamid.incoming");
    await inbox.enqueue(actor, [first, message()]);
    const unknown = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "RESPONSE_DELIVERY_UNKNOWN",
      });
    expect(await inbox.tick(actor, handler(unknown))).toMatchObject({
      state: "UNKNOWN",
      completed: false,
    });
    expect(await inbox.tick(actor, handler(unknown))).toMatchObject({
      claimed: false,
    });
    await expect(
      inbox.retry(actor, {
        accountId,
        providerMessageId: first.providerMessageId,
        reason: "Needs review",
      }),
    ).rejects.toMatchObject({ code: "LOAN_INBOUND_RETRY_NOT_ALLOWED" });
    await makeOutgoing(actor, "wamid.confirmed", "RESPONSE");
    await inbox.retry(actor, {
      accountId,
      providerMessageId: first.providerMessageId,
      reason: "Delivery confirmed by owner",
    });
    expect((await rows(actor))[0]).toMatchObject({
      state: "DONE",
      attempts: 1,
    });
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "RESPONSE_SENT",
      });
    await inbox.tick(actor, handler(receive));
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive.mock.calls[0]![0].providerMessageId).not.toBe(
      first.providerMessageId,
    );
  });

  it("terminalizes an expired last attempt after a crashed worker rather than replaying forever", async () => {
    const actor = await fixture();
    await inbox.enqueue(actor, [message(), message()]);
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET state='PROCESSING',attempts=max_attempts,lease_token=$2,available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND receipt_sequence=(SELECT min(receipt_sequence) FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1)",
      [actor.workspaceId, randomUUID()],
    );
    const receive = vi.fn<LoanWhatsappIncomingHandler["receive"]>();
    expect(await inbox.tick(actor, handler(receive))).toMatchObject({
      claimed: true,
      state: "DEAD_LETTER",
    });
    expect(receive).not.toHaveBeenCalled();
    expect((await rows(actor))[0]).toMatchObject({
      state: "DEAD_LETTER",
      last_error_code: "INBOUND_ATTEMPTS_EXHAUSTED",
    });
  });

  it("durably ignores disabled deliveries even if replayed after activation", async () => {
    const actor = await fixture();
    const event = message();
    await inbox.enqueue(actor, [event], false);
    expect((await rows(actor))[0]).toMatchObject({
      state: "IGNORED",
      attempts: 0,
      last_error_code: "WHATSAPP_CLOUD_DISABLED",
    });
    await inbox.enqueue(actor, [event], true);
    const receive = vi.fn<LoanWhatsappIncomingHandler["receive"]>();
    await inbox.tick(actor, handler(receive));
    expect(receive).not.toHaveBeenCalled();
    expect((await rows(actor))[0]).toMatchObject({
      state: "IGNORED",
      attempts: 0,
    });
  });
  it("commits before processing, deduplicates replay, and rejects a conflicting batch atomically", async () => {
    const actor = await fixture();
    const first = message();
    await inbox.enqueue(actor, [first]);
    expect(await rows(actor)).toEqual([
      expect.objectContaining({
        state: "PENDING",
        attempts: 0,
        message: first,
      }),
    ]);
    await inbox.enqueue(actor, [first]);
    expect(await rows(actor)).toHaveLength(1);
    await expect(
      inbox.enqueue(actor, [
        message(),
        { ...first, text: "tampered", payloadHash: "f".repeat(64) },
      ]),
    ).rejects.toMatchObject({ code: "WHATSAPP_EVENT_CONFLICT" });
    expect(await rows(actor)).toHaveLength(1);
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: randomUUID(),
        status: "COMPLETED",
        duplicate: false,
        reason: "CONTEXT_BUILT",
      });
    await new PostgresLoanCloudInbox(uow).tick(actor, handler(receive));
    expect(receive).toHaveBeenCalledWith(first, actor.requestId, actor.traceId);
    expect((await rows(actor))[0]).toMatchObject({
      state: "DONE",
      attempts: 1,
      lease_token: null,
    });
    await inbox.tick(actor, handler(receive));
    expect(receive).toHaveBeenCalledTimes(1);
  });

  it("isolates identical provider IDs by tenant and account", async () => {
    const firstActor = await fixture();
    const secondActor = await fixture();
    const event = message();
    await inbox.enqueue(firstActor, [
      event,
      { ...event, accountId: `meta:${randomUUID()}` },
    ]);
    await inbox.enqueue(secondActor, [event]);
    const found = await uow.withActor(firstActor, async (scope) =>
      sql<{
        workspace_id: string;
      }>`SELECT workspace_id FROM loan.whatsapp_cloud_inbox`.execute(
        tenantDatabase(scope),
      ),
    );
    expect(found.rows).toHaveLength(2);
    expect(
      found.rows.every((row) => row.workspace_id === firstActor.workspaceId),
    ).toBe(true);
    expect(await rows(secondActor)).toHaveLength(1);
  });

  it("does not run an active lease twice and recovers an expired lease after restart", async () => {
    const actor = await fixture();
    await inbox.enqueue(actor, [message()]);
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockImplementation(async () => {
        started?.();
        await pending;
        return {
          admissionId: randomUUID(),
          status: "COMPLETED",
          duplicate: false,
          reason: "CONTEXT_BUILT",
        };
      });
    const tick = inbox.tick(actor, handler(receive));
    await running;
    expect((await rows(actor))[0]).toMatchObject({
      state: "PROCESSING",
      attempts: 1,
    });
    await new PostgresLoanCloudInbox(uow).tick(actor, handler(receive));
    expect(receive).toHaveBeenCalledTimes(1);
    release?.();
    await tick;
    // A crashed process left its event claimed with an expired lease.
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET state='PROCESSING',lease_token=$2,available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId, randomUUID()],
    );
    await new PostgresLoanCloudInbox(uow).tick(actor, handler(receive));
    expect(receive).toHaveBeenCalledTimes(2);
    expect((await rows(actor))[0]).toMatchObject({
      state: "DONE",
      attempts: 2,
      lease_token: null,
    });
  });

  it("retains retryable processing failures with redacted diagnostics", async () => {
    const actor = await fixture();
    await inbox.enqueue(actor, [message()]);
    await inbox.tick(
      actor,
      handler(async () => {
        throw new Error("sensitive provider response");
      }),
    );
    expect((await rows(actor))[0]).toMatchObject({
      state: "PENDING",
      attempts: 1,
      lease_token: null,
      last_error_code: "PROCESSING_FAILED",
    });
    const receive = vi.fn<LoanWhatsappIncomingHandler["receive"]>();
    await inbox.tick(actor, handler(receive));
    expect(receive).not.toHaveBeenCalled();
  });

  it("retains early receipts until the send is saved, then maps launch delivery monotonically", async () => {
    const actor = await fixture();
    const providerMessageId = `wamid.${randomUUID()}`;
    const read = receipt(providerMessageId, "read");
    await inbox.receipts(actor, [read, read]);
    await inbox.applyReceipts(actor);
    const early = await admin.query<{ applied: boolean }>(
      "SELECT applied FROM loan.whatsapp_cloud_receipts WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(early.rows).toEqual([{ applied: false }]);
    const original = await makeOutgoing(actor, providerMessageId);
    await inbox.applyReceipts(actor);
    await inbox.receipts(actor, [
      receipt(providerMessageId, "failed", new Date(Date.now() + 1000)),
      receipt(providerMessageId, "delivered", new Date(Date.now() + 2000)),
      receipt(providerMessageId, "sent", new Date(Date.now() + 3000)),
    ]);
    await inbox.applyReceipts(actor);
    const campaign = await admin.query<{ delivery: string }>(
      "SELECT payload->'leads'->0->>'delivery' AS delivery FROM loan.campaigns WHERE workspace_id=$1 AND id='campaign'",
      [actor.workspaceId],
    );
    expect(campaign.rows[0]?.delivery).toBe("Read");
    const saved = await admin.query<{ payload: unknown }>(
      "SELECT payload FROM loan.messages WHERE workspace_id=$1 AND id='outgoing'",
      [actor.workspaceId],
    );
    expect(saved.rows[0]?.payload).toEqual(original);
    const received = await admin.query<{ applied: boolean }>(
      "SELECT applied FROM loan.whatsapp_cloud_receipts WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(received.rows).toHaveLength(4);
    expect(received.rows.every((row) => row.applied)).toBe(true);
    // Read-time delivery state may change; the persisted transcript remains append-only.
    const page = await new PostgresLoanWorkspaceService(uow).listMessages(
      actor,
      { contactId: "contact", limit: "50" },
    );
    expect(
      page.messages.find((item) => item.id === "outgoing")?.deliveryStatus,
    ).toBe("read");
  });

  it("resolves response outbox receipts through the original admission and ignores another account", async () => {
    const actor = await fixture();
    const events: LoanTelemetryEvent[] = [];
    const telemetry = createLoanTelemetry({
      serviceRole: "messaging-worker",
      sink: {
        record(event) {
          events.push(event);
        },
        observeProviderCall() {},
        async flush() {},
      },
    });
    const observedInbox = new PostgresLoanCloudInbox(uow, { telemetry });
    const providerMessageId = `wamid.${randomUUID()}`;
    const original = await makeOutgoing(actor, providerMessageId, "RESPONSE");
    await inbox.receipts(actor, [
      receipt(providerMessageId, "delivered"),
      {
        ...receipt(providerMessageId, "read"),
        accountId: `meta:${randomUUID()}`,
      },
    ]);
    await observedInbox.applyReceipts(actor);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      stage: "delivery",
      outcome: "succeeded",
      correlation: {
        workspaceId: actor.workspaceId,
        accountId,
        providerMessageId,
        contactId: "contact",
        campaignId: "campaign",
        leadId: "lead",
      },
    });
    expect(events[0]?.correlation.traceId).toMatch(/^[a-f0-9]{32}$/u);
    await observedInbox.applyReceipts(actor);
    expect(events).toHaveLength(1);
    const received = await admin.query<{
      account_id: string;
      applied: boolean;
    }>(
      "SELECT account_id,applied FROM loan.whatsapp_cloud_receipts WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(
      received.rows.find((row) => row.account_id === accountId)?.applied,
    ).toBe(true);
    expect(
      received.rows.find((row) => row.account_id !== accountId)?.applied,
    ).toBe(false);
    const saved = await admin.query<{ payload: unknown }>(
      "SELECT payload FROM loan.messages WHERE workspace_id=$1 AND id='outgoing'",
      [actor.workspaceId],
    );
    expect(saved.rows[0]?.payload).toEqual(original);
    const page = await new PostgresLoanWorkspaceService(uow).listMessages(
      actor,
      { contactId: "contact", limit: "50" },
    );
    expect(
      page.messages.find((item) => item.id === "outgoing")?.deliveryStatus,
    ).toBe("delivered");
  });

  it("does not let unmatched test-message receipts starve matched sends", async () => {
    const actor = await fixture();
    const providerMessageId = `wamid.${randomUUID()}`;
    await makeOutgoing(actor, providerMessageId);
    const unmatched = Array.from({ length: 101 }, () =>
      receipt(`wamid.${randomUUID()}`, "read", new Date(Date.now() - 10000)),
    );
    await inbox.receipts(actor, [
      ...unmatched,
      receipt(providerMessageId, "delivered"),
    ]);
    await inbox.applyReceipts(actor);
    const applied = await admin.query<{ provider_message_id: string }>(
      "SELECT provider_message_id FROM loan.whatsapp_cloud_receipts WHERE workspace_id=$1 AND applied",
      [actor.workspaceId],
    );
    expect(applied.rows).toEqual([{ provider_message_id: providerMessageId }]);
  });

  it("uses ordered indexes to find a due head among 10000 distinct customer partitions", async () => {
    const actor = await fixture();
    const events = Array.from({ length: 10_000 }, (_, customer) => {
      const fields = {
        accountId: "whap-account",
        providerMessageId: `plan.${customer}`,
        sender: String(919010000000 + customer),
        text: "Synthetic request",
        occurredAt: "2026-10-03T12:00:00.000Z",
      };
      return {
        ...fields,
        payloadHash: createHash("sha256")
          .update(JSON.stringify(fields))
          .digest("hex"),
      };
    });
    await admin.query(
      "INSERT INTO loan.inbound_partitions(workspace_id,partition_key) SELECT $1::uuid,value FROM unnest($2::text[]) AS value",
      [actor.workspaceId, events.map((event) => event.sender)],
    );
    await admin.query(
      "INSERT INTO loan.whatsapp_cloud_inbox(workspace_id,account_id,provider_message_id,payload_hash,message) SELECT $1::uuid,item.value->>'accountId',item.value->>'providerMessageId',item.value->>'payloadHash',item.value FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS item(value,ordinal) ORDER BY item.ordinal",
      [actor.workspaceId, JSON.stringify(events)],
    );
    await admin.query(
      "ANALYZE loan.whatsapp_cloud_inbox, loan.inbound_partitions",
    );
    const explained = await uow.withActor(actor, async (scope) =>
      sql<{
        "QUERY PLAN": Record<string, unknown>[];
      }>`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
      SELECT p.workspace_id,p.partition_key,i.account_id,i.provider_message_id,i.receipt_sequence
      FROM loan.whatsapp_cloud_inbox i JOIN loan.inbound_partitions p ON p.workspace_id=i.workspace_id AND p.partition_key=i.partition_key
      WHERE i.workspace_id=${scope.workspaceId}::uuid AND (p.lease_until IS NULL OR p.lease_until<=clock_timestamp())
        AND i.state IN ('PENDING','PROCESSING') AND i.available_at<=clock_timestamp()
        AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_inbox earlier WHERE earlier.workspace_id=i.workspace_id AND earlier.partition_key=i.partition_key
          AND earlier.receipt_sequence<i.receipt_sequence AND earlier.state IN ('PENDING','PROCESSING','DEAD_LETTER','UNKNOWN'))
      ORDER BY i.receipt_sequence LIMIT 1 FOR UPDATE OF p SKIP LOCKED`.execute(
        tenantDatabase(scope),
      ),
    );
    const explanation = explained.rows[0]!["QUERY PLAN"][0]!;
    const nodes: {
      type: string;
      index: string | undefined;
      rows: number;
      loops: number;
      removedRows: number;
    }[] = [];
    const visit = (node: Record<string, unknown>) => {
      nodes.push({
        type: String(node["Node Type"]),
        index: node["Index Name"] as string | undefined,
        rows: Number(node["Actual Rows"]),
        loops: Number(node["Actual Loops"]),
        removedRows: Number(node["Rows Removed by Filter"] ?? 0),
      });
      for (const child of (node["Plans"] ?? []) as Record<string, unknown>[])
        visit(child);
    };
    visit(explanation["Plan"] as Record<string, unknown>);
    process.stdout.write(
      "INBOUND_DISTINCT_PARTITIONS_PLAN " +
        JSON.stringify({
          partitions: 10_000,
          executionMs: explanation["Execution Time"],
          nodes,
        }) +
        "\n",
    );
    expect(
      nodes.some(
        (node) =>
          node.index === "loan_inbound_pending_order_idx" ||
          node.index === "loan_inbound_receipt_order_unique",
      ),
    ).toBe(true);
    expect(
      nodes.some((node) => node.index === "loan_inbound_partition_order_idx"),
    ).toBe(true);
    expect(
      nodes.reduce(
        (total, node) => total + (node.rows + node.removedRows) * node.loops,
        0,
      ),
    ).toBeLessThan(1000);
  }, 30_000);

  it("drains a real PostgreSQL burst of 10000 events across 250 customers with four bounded workers", async () => {
    const actor = await fixture();
    const customers = 250;
    const eventsPerCustomer = 40;
    const events = Array.from({ length: customers }, (_, customer) =>
      Array.from({ length: eventsPerCustomer }, (_, ordinal) => {
        const fields = {
          accountId: ordinal % 2 ? "whap-account" : accountId,
          providerMessageId: `burst.${customer}.${ordinal}`,
          sender: String(919000000000 + customer),
          text: String(ordinal),
          occurredAt: "2026-10-03T12:00:00.000Z",
        };
        return {
          ...fields,
          payloadHash: createHash("sha256")
            .update(JSON.stringify(fields))
            .digest("hex"),
        };
      }),
    ).flat();
    // Fixture loading measures queue draining independently from HTTP ingress.
    // All rows obey the same durable indexes, partitions and leases as enqueue.
    await admin.query(
      "INSERT INTO loan.inbound_partitions(workspace_id,partition_key) SELECT $1::uuid,value FROM unnest($2::text[]) AS value",
      [
        actor.workspaceId,
        Array.from(new Set(events.map((event) => event.sender))),
      ],
    );
    await admin.query(
      "INSERT INTO loan.whatsapp_cloud_inbox(workspace_id,account_id,provider_message_id,payload_hash,message) SELECT $1::uuid,item.value->>'accountId',item.value->>'providerMessageId',item.value->>'payloadHash',item.value FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS item(value,ordinal) ORDER BY item.ordinal",
      [actor.workspaceId, JSON.stringify(events)],
    );
    const perCustomer = new Map<string, number>();
    let active = 0;
    let maxActive = 0;
    let completed = 0;
    const receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockImplementation(async (event) => {
        const expected = perCustomer.get(event.sender) ?? 0;
        expect(Number(event.text)).toBe(expected);
        perCustomer.set(event.sender, expected + 1);
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        completed++;
        return {
          admissionId: randomUUID(),
          status: "COMPLETED",
          duplicate: false,
          reason: "RESPONSE_SENT",
        };
      });
    const start = performance.now();
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while ((await inbox.tick(actor, handler(receive))).claimed) {
          /* Drain continuously; the database caps each conversation at one worker. */
        }
      }),
    );
    const elapsedSeconds = (performance.now() - start) / 1000;
    expect(completed).toBe(10_000);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(Array.from(perCustomer.values())).toEqual(
      Array(customers).fill(eventsPerCustomer),
    );
    expect(await inbox.readMetrics(actor)).toMatchObject({
      pending: 0,
      processing: 0,
      deadLetter: 0,
      unknown: 0,
      activePartitions: 0,
    });
    process.stdout.write(
      "INBOUND_BURST_EVIDENCE " +
        JSON.stringify({
          events: completed,
          customers,
          workers: 4,
          scriptedHandlerDelayMs: 2,
          elapsedSeconds: Number(elapsedSeconds.toFixed(2)),
          eventsPerSecond: Number((completed / elapsedSeconds).toFixed(2)),
          maxConcurrentHandlers: maxActive,
        }) +
        "\n",
    );
  }, 300_000);
});
