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
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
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
    const providerMessageId = `wamid.${randomUUID()}`;
    const original = await makeOutgoing(actor, providerMessageId, "RESPONSE");
    await inbox.receipts(actor, [
      receipt(providerMessageId, "delivered"),
      {
        ...receipt(providerMessageId, "read"),
        accountId: `meta:${randomUUID()}`,
      },
    ]);
    await inbox.applyReceipts(actor);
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
});
