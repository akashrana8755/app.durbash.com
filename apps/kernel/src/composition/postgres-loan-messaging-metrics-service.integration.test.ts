import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import type { LoanMessagingMetricsQuery } from "@durbash/contracts";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanMessagingMetricsService } from "./postgres-loan-messaging-metrics-service.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principals = Array.from({ length: 3 }, () => principalId(randomUUID()));
const workspaces: string[] = [];
const now = "2026-10-04T12:00:00.000Z";
const todayStart = "2026-10-03T18:30:00.000Z";
const sevenDayStart = "2026-09-27T18:30:00.000Z";
const thirtyDayStart = "2026-09-04T18:30:00.000Z";
const recent = "2026-10-04T06:00:00.000Z";
const old = "2026-08-01T06:00:00.000Z";
const cloud = "meta:metrics-test";
const native = "whap-native-test";
const simulator = "simulator:campaign-a";
let connection: PostgresConnection;
let service: PostgresLoanMessagingMetricsService;
let whapService: PostgresLoanMessagingMetricsService;

interface Fixture {
  owner: ActorContext;
  advisor: ActorContext;
  other: ActorContext;
}
interface Attribution {
  lead?: string;
  campaign?: string;
  account?: string;
}
interface SendOptions extends Attribution {
  at?: string | null;
  status?: "SENT" | "SENDING" | "UNKNOWN" | "CANCELLED";
  kind?: "LAUNCH" | "FOLLOW_UP" | "ADVISOR";
  providerId?: string | null;
  messageId?: string;
}
interface Admission {
  id: string;
  providerId: string;
  account: string;
}

beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  for (const id of principals)
    await admin.query(
      "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','messaging-metrics-test',$1::text,'Metrics test')",
      [id],
    );
  connection = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 4,
    applicationName: "messaging-metrics-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  const uow = new PostgresTenantUnitOfWork(connection);
  const clock = { now: () => new Date(now) };
  service = new PostgresLoanMessagingMetricsService(
    uow,
    "whatsapp-cloud",
    clock,
  );
  whapService = new PostgresLoanMessagingMetricsService(uow, "whap", clock);
});

afterAll(async () => {
  await connection?.destroy();
  if (workspaces.length)
    await admin.query(
      "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
      [workspaces],
    );
  await admin.query(
    "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
    [principals],
  );
  await admin.end();
});

async function fixture(): Promise<Fixture> {
  const wid = workspaceId(randomUUID());
  workspaces.push(wid);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Metrics test')",
    [wid, `metrics-test-${wid}`],
  );
  const actors = principals.map((id, index): ActorContext => ({
    workspaceId: wid,
    principalId: id,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
    principalType: "HUMAN",
    membershipRole: index === 0 ? "OWNER" : "OPERATOR",
    authenticationMethod: "OIDC",
    permissionsVersion: 1,
    grantedPermissions: [
      "loan:read",
      index === 0 ? "staff:owner" : "staff:advisor",
    ],
  }));
  for (const actor of actors)
    await admin.query(
      "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,$3,$4)",
      [wid, actor.principalId, actor.membershipRole, actor.grantedPermissions],
    );
  const [owner, advisor, other] = actors as [
    ActorContext,
    ActorContext,
    ActorContext,
  ];
  await admin.query(
    "INSERT INTO loan.workspaces(workspace_id,updated_by_principal_id) VALUES($1,$2)",
    [wid, owner.principalId],
  );
  // Shared contact deliberately exercises lead attribution rather than phone ownership.
  await admin.query(
    "INSERT INTO loan.contacts(workspace_id,id,position,payload) VALUES($1,'contact',0,$2::jsonb)",
    [
      wid,
      JSON.stringify({
        id: "contact",
        name: "Private synthetic customer",
        phone: "+919000000001",
      }),
    ],
  );
  for (const table of ["agents", "templates"])
    await admin.query(
      `INSERT INTO loan.${table}(workspace_id,id,position,payload) VALUES($1,$2,0,$3::jsonb)`,
      [wid, table, JSON.stringify({ id: table })],
    );
  await admin.query(
    "INSERT INTO loan.funnels(workspace_id,id,position,payload) VALUES($1,'funnel',0,$2::jsonb)",
    [wid, JSON.stringify({ id: "funnel", product: "Home loan" })],
  );
  const leads = ["lead-a", "lead-b", "lead-c", "lead-d"];
  for (const [position, id] of leads.entries())
    await admin.query(
      "INSERT INTO loan.applications(workspace_id,id,position,payload) VALUES($1,$2,$3,$4::jsonb)",
      [
        wid,
        id,
        position,
        JSON.stringify({
          id,
          contactId: "contact",
          product: "Home loan",
          stage: "New",
          amount: 100,
        }),
      ],
    );
  for (const [position, id] of [
    "campaign-a",
    "campaign-b",
    "campaign-hidden",
  ].entries()) {
    await admin.query(
      "INSERT INTO loan.campaigns(workspace_id,id,position,payload) VALUES($1,$2,$3,$4::jsonb)",
      [
        wid,
        id,
        position,
        JSON.stringify({
          id,
          product: "Home loan",
          status: "Running",
          agentId: "agents",
          funnelId: "funnel",
          templateId: "templates",
        }),
      ],
    );
    const audience = id === "campaign-hidden" ? ["lead-b"] : leads;
    for (const [leadPosition, lead] of audience.entries())
      await admin.query(
        "INSERT INTO loan.campaign_leads(workspace_id,campaign_id,position,contact_id,application_id) VALUES($1,$2,$3,'contact',$4)",
        [wid, id, leadPosition, lead],
      );
  }
  for (const [lead, actor] of [
    ["lead-a", advisor],
    ["lead-b", other],
  ] as const)
    await admin.query(
      "INSERT INTO loan.staff_lead_assignments(workspace_id,lead_id,principal_id,assigned_by_principal_id) VALUES($1,$2,$3,$4)",
      [wid, lead, actor.principalId, owner.principalId],
    );
  return { owner, advisor, other };
}

async function message(
  actor: ActorContext,
  direction: "inbound" | "outbound" | "note",
  at: string,
  id = randomUUID(),
) {
  await admin.query(
    "INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES($1,$2,$3::jsonb,$4)",
    [
      actor.workspaceId,
      id,
      JSON.stringify({
        id,
        contactId: "contact",
        direction,
        sender: "Private synthetic advisor",
        text: "Private message body excluded from metrics",
        at,
      }),
      at,
    ],
  );
  return id;
}

async function send(actor: ActorContext, options: SendOptions = {}) {
  const messageId =
    options.messageId ?? (await message(actor, "outbound", recent));
  const providerId =
    options.providerId === undefined ? randomUUID() : options.providerId;
  const account = options.account ?? cloud;
  await admin.query(
    "INSERT INTO loan.outbound_commands(workspace_id,command_id,kind,contact_id,campaign_id,lead_id,binding_version,request_json,account_id,recipient,reply_text,outbound_message_id,status,processing_token,provider_message_id,principal_id,sent_at) VALUES($1,$2,$3,'contact',$4,$5,1,'{}',$6,'919000000001','Private provider message',$7,$8,$9,$10,$11,$12)",
    [
      actor.workspaceId,
      randomUUID(),
      options.kind ?? "LAUNCH",
      options.campaign ?? "campaign-a",
      options.lead ?? "lead-a",
      account,
      messageId,
      options.status ?? "SENT",
      randomUUID(),
      providerId,
      actor.principalId,
      options.at === undefined ? recent : options.at,
    ],
  );
  return { messageId, providerId, account };
}

async function inbound(
  actor: ActorContext,
  at = recent,
  attribution: Attribution & {
    unattributed?: boolean;
    providerId?: string;
    admittedAt?: string;
  } = {},
): Promise<Admission> {
  const messageId = await message(actor, "inbound", at);
  const id = randomUUID();
  const providerId = attribution.providerId ?? randomUUID();
  const account = attribution.account ?? cloud;
  await admin.query(
    "INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,campaign_id,lead_id,agent_id,binding_version,status,admitted_at) VALUES($1,$2,$3,$4,$5,'contact',$6,0,$7,$8,$9,$10,$11,$12)",
    [
      actor.workspaceId,
      id,
      account,
      providerId,
      "a".repeat(64),
      messageId,
      attribution.unattributed ? null : (attribution.campaign ?? "campaign-a"),
      attribution.unattributed ? null : (attribution.lead ?? "lead-a"),
      attribution.unattributed ? null : "agents",
      attribution.unattributed ? null : 1,
      attribution.unattributed ? "SUPPRESSED" : "COMPLETED",
      attribution.admittedAt ?? at,
    ],
  );
  return { id, providerId, account };
}

async function aiReply(
  actor: ActorContext,
  admission: Admission,
  options: SendOptions = {},
) {
  const turnId = randomUUID();
  const messageId =
    options.messageId ?? (await message(actor, "outbound", recent));
  const providerId =
    options.providerId === undefined ? randomUUID() : options.providerId;
  const account = options.account ?? admission.account;
  await admin.query(
    "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status) VALUES($1,$2,$3,'contact','SENT')",
    [actor.workspaceId, turnId, admission.id],
  );
  await admin.query(
    "INSERT INTO loan.response_outbox(workspace_id,turn_id,outbound_message_id,account_id,recipient,reply_text,status,provider_message_id,sent_at) VALUES($1,$2,$3,$4,'919000000001','Private AI body',$5,$6,$7)",
    [
      actor.workspaceId,
      turnId,
      messageId,
      account,
      options.status ?? "SENT",
      providerId,
      options.at === undefined ? recent : options.at,
    ],
  );
  return { messageId, providerId, account };
}

async function receipt(
  actor: ActorContext,
  sent: { account: string; providerId: string | null },
  status: "sent" | "delivered" | "read" | "failed",
  at = "2026-10-04T07:00:00.000Z",
) {
  await admin.query(
    "INSERT INTO loan.whatsapp_cloud_receipts(workspace_id,account_id,provider_message_id,status,occurred_at) VALUES($1,$2,$3,$4,$5)",
    [actor.workspaceId, sent.account, sent.providerId, status, at],
  );
}

async function inbox(
  actor: ActorContext,
  state: "PENDING" | "PROCESSING" | "DEAD_LETTER" | "UNKNOWN" | "DONE",
  admission?: Admission,
  account = cloud,
) {
  const providerId = admission?.providerId ?? randomUUID();
  await admin.query(
    "INSERT INTO loan.inbound_partitions(workspace_id,partition_key) VALUES($1,'919000000001') ON CONFLICT DO NOTHING",
    [actor.workspaceId],
  );
  await admin.query(
    "INSERT INTO loan.whatsapp_cloud_inbox(workspace_id,account_id,provider_message_id,payload_hash,message,state,received_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)",
    [
      actor.workspaceId,
      admission?.account ?? account,
      providerId,
      "a".repeat(64),
      JSON.stringify({ sender: "919000000001", text: "Private queued body" }),
      state,
      old,
    ],
  );
}

async function hostedInbox(
  actor: ActorContext,
  state: "PENDING" | "PROCESSING" | "FAILED" | "DONE",
  options: Attribution & {
    commandId?: string;
    errorCode?: string;
    resultReason?: string;
  } = {},
) {
  const campaign = options.campaign ?? "campaign-a";
  const lead = options.lead ?? "lead-a";
  const commandId = options.commandId ?? randomUUID();
  await admin.query(
    "INSERT INTO loan.simulator_campaigns(workspace_id,campaign_id,registered_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [actor.workspaceId, campaign, actor.principalId],
  );
  await admin.query(
    "INSERT INTO loan.simulator_leads(workspace_id,campaign_id,lead_id,contact_id,registered_phone) VALUES($1,$2,$3,'contact','919000000001') ON CONFLICT DO NOTHING",
    [actor.workspaceId, campaign, lead],
  );
  await admin.query(
    "INSERT INTO loan.simulator_inbox(workspace_id,command_id,campaign_id,lead_id,contact_id,binding_version,request_hash,message,state,error_code,result_reason,requested_by,received_at) VALUES($1,$2,$3,$4,'contact',1,$5,'{}',$6,$7,$8,$9,$10)",
    [
      actor.workspaceId,
      commandId,
      campaign,
      lead,
      "a".repeat(64),
      state,
      options.errorCode ?? null,
      options.resultReason ?? null,
      actor.principalId,
      old,
    ],
  );
  return commandId;
}

describe("Postgres loan messaging metrics", () => {
  it.each([
    ["today", todayStart, "2026-10-04", 1, 2],
    ["7d", sevenDayStart, "2026-09-28", 7, 4],
    ["30d", thirtyDayStart, "2026-09-05", 30, 6],
  ] as const)(
    "uses inclusive IST midnight and exclusive now for %s, with a zero-filled daily trend",
    async (period, from, firstDate, days, count) => {
      const { owner } = await fixture();
      const before = (value: string) =>
        new Date(Date.parse(value) - 1).toISOString();
      const times = [
        before(thirtyDayStart),
        thirtyDayStart,
        before(sevenDayStart),
        sevenDayStart,
        before(todayStart),
        todayStart,
        before(now),
        now,
        "2026-10-04T12:00:00.001Z",
      ];
      for (const at of times) {
        await send(owner, { at });
        await inbound(owner, at);
      }
      const result = await service.read(owner, { period });
      expect(result).toMatchObject({
        period,
        channel: "whatsapp-cloud",
        simulated: false,
        timeZone: "Asia/Kolkata",
        from,
        to: now,
        generatedAt: now,
        totals: { sent: count, received: count },
      });
      expect(result.trend).toHaveLength(days);
      expect(result.trend[0]?.date).toBe(firstDate);
      expect(result.trend.at(-1)).toEqual({
        date: "2026-10-04",
        sent: 2,
        received: 2,
      });
      expect(result.trend.reduce((sum, day) => sum + day.sent, 0)).toBe(count);
      expect(result.trend.reduce((sum, day) => sum + day.received, 0)).toBe(
        count,
      );
      if (days > 1)
        expect(result.trend).toContainEqual({
          date: "2026-10-03",
          sent: 1,
          received: 1,
        });
      if (days > 7)
        expect(result.trend).toContainEqual({
          date: "2026-09-06",
          sent: 0,
          received: 0,
        });
    },
  );

  it("counts confirmed provider sends, preserves AI attribution, and folds delivery receipts per message", async () => {
    const { owner } = await fixture();
    const launch = await send(owner);
    const followUp = await send(owner, { kind: "FOLLOW_UP" });
    const advisor = await send(owner, { kind: "ADVISOR" });
    const ai = await aiReply(owner, await inbound(owner));
    for (const status of ["UNKNOWN", "CANCELLED", "SENDING"] as const)
      await send(owner, { status });
    await send(owner, { providerId: null });
    await send(owner, { at: null });
    await aiReply(owner, await inbound(owner), { status: "CANCELLED" });
    await aiReply(owner, await inbound(owner), { status: "UNKNOWN" });
    await aiReply(owner, await inbound(owner, recent, { unattributed: true }));
    await message(owner, "outbound", recent);
    await message(owner, "inbound", recent);
    await message(owner, "note", recent);
    await receipt(owner, launch, "delivered");
    await receipt(owner, launch, "read");
    await receipt(owner, launch, "failed");
    await receipt(owner, followUp, "read");
    await receipt(owner, advisor, "failed");
    await receipt(owner, advisor, "read", now);
    await receipt(owner, ai, "sent");
    await receipt(owner, { ...advisor, account: "meta:other-account" }, "read");
    await receipt(owner, { account: cloud, providerId: randomUUID() }, "read");

    const result = await service.read(owner, { period: "today" });
    expect(result.totals).toEqual({
      sent: 4,
      received: 4,
      leadsReached: 1,
      leadsReplied: 0,
      replyRate: 0,
      delivered: 2,
      deliveryRate: 50,
      failed: 1,
      receiptsObserved: 4,
    });
    expect(result.breakdown).toEqual({
      opening: 1,
      followUp: 1,
      aiReply: 1,
      advisorReply: 1,
    });
    expect(JSON.stringify(result)).not.toContain("Private");
    expect(JSON.stringify(result)).not.toContain("919000000001");
    expect(result.queue.uncertain).toBe(2);
    await send(owner, { campaign: "campaign-b" });
    expect(
      (await service.read(owner, { campaignId: "campaign-b" })).totals,
    ).toMatchObject({
      sent: 1,
      delivered: null,
      deliveryRate: null,
      failed: null,
      receiptsObserved: 0,
    });
  });

  it("counts each reached lead's later replies once within the same campaign and channel, isolated by workspace", async () => {
    const { owner } = await fixture();
    const foreign = await fixture();
    const first = "2026-10-04T03:00:00.000Z";
    const ownerProvider = await send(owner, { at: first });
    await send(owner, { at: recent, kind: "FOLLOW_UP" });
    await send(owner, { at: first, lead: "lead-b" });
    await send(owner, { at: first, lead: "lead-c" });
    await inbound(owner, "2026-10-04T02:00:00.000Z");
    await inbound(owner, first);
    await inbound(owner, "2026-10-04T04:00:00.000Z");
    await inbound(owner, "2026-10-04T05:00:00.000Z");
    await inbound(owner, "2026-10-04T02:00:00.000Z", { lead: "lead-b" });
    await inbound(owner, recent, { lead: "lead-c", campaign: "campaign-b" });
    await inbound(owner, now, { lead: "lead-c" });
    for (const account of [native, simulator]) {
      const outbound = await send(owner, {
        at: first,
        lead: "lead-d",
        account,
      });
      await inbound(owner, recent, { lead: "lead-d", account });
      // Even a stray Cloud-style receipt cannot establish Whap delivery metrics.
      await receipt(owner, outbound, "read");
    }
    const sameProvider = await send(foreign.owner, {
      at: first,
      providerId: ownerProvider.providerId,
    });
    await inbound(foreign.owner, recent);
    await receipt(foreign.owner, sameProvider, "read");

    const all = await service.read(owner, { period: "today" });
    expect(all.totals).toMatchObject({
      sent: 4,
      received: 6,
      leadsReached: 3,
      leadsReplied: 1,
      replyRate: 33.33,
      delivered: null,
      receiptsObserved: 0,
    });
    const a = await service.read(owner, { campaignId: "campaign-a" });
    expect(a.totals).toMatchObject({ sent: 4, received: 5, leadsReplied: 1 });
    const b = await service.read(owner, { campaignId: "campaign-b" });
    expect(b.totals).toMatchObject({
      sent: 0,
      received: 1,
      leadsReached: 0,
      leadsReplied: 0,
      replyRate: null,
    });
    const whap = await service.read(owner, { channel: "whap" });
    expect(whap).toMatchObject({
      simulated: true,
      channel: "whap",
      totals: {
        sent: 2,
        received: 2,
        leadsReached: 1,
        leadsReplied: 1,
        replyRate: 100,
        delivered: null,
        deliveryRate: null,
        failed: null,
        receiptsObserved: 0,
      },
    });
    expect(await whapService.read(owner)).toEqual(whap);
    expect((await service.read(foreign.owner)).totals).toMatchObject({
      sent: 1,
      received: 1,
      delivered: 1,
      deliveryRate: 100,
    });
  });

  it("scopes all advisor aggregates to assigned leads and makes missing and inaccessible campaigns indistinguishable", async () => {
    const { owner, advisor, other } = await fixture();
    for (const lead of ["lead-a", "lead-b"]) {
      const admission = await inbound(owner, recent, { lead });
      await send(owner, { at: "2026-10-04T03:00:00.000Z", lead });
      await inbox(owner, "PENDING", admission);
    }
    await inbox(owner, "PENDING");
    expect((await service.read(owner)).totals.sent).toBe(2);
    for (const actor of [advisor, other]) {
      const result = await service.read(actor, { campaignId: "campaign-a" });
      expect(result.totals).toMatchObject({
        sent: 1,
        received: 1,
        leadsReached: 1,
        leadsReplied: 1,
      });
      expect(result.queue.waiting).toBe(1);
      expect((await service.read(actor)).queue.waiting).toBe(1);
    }
    const failures = [];
    for (const campaignId of ["campaign-hidden", "campaign-absent"])
      failures.push(
        await service
          .read(advisor, { campaignId })
          .catch((error: unknown) => error),
      );
    for (const failure of failures)
      expect(failure).toMatchObject({
        code: "LOAN_MESSAGING_CAMPAIGN_NOT_FOUND",
        category: "NOT_FOUND",
        safeMessage: "The selected campaign is unavailable.",
      });
    await admin.query(
      "DELETE FROM loan.staff_lead_assignments WHERE workspace_id=$1 AND lead_id='lead-a'",
      [owner.workspaceId],
    );
    expect((await service.read(advisor)).totals).toMatchObject({
      sent: 0,
      received: 0,
      replyRate: null,
    });
    expect((await service.read(advisor)).queue.waiting).toBe(0);
  });

  it("uses admission time to recognize same-second provider replies without treating old or pre-send input as a reply", async () => {
    const { owner } = await fixture();
    const sentAt = "2026-10-04T10:00:00.500Z";
    for (const lead of ["lead-a", "lead-b", "lead-c"])
      await send(owner, { at: sentAt, lead });
    await inbound(owner, "2026-10-04T10:00:00.000Z", {
      lead: "lead-a",
      admittedAt: "2026-10-04T10:00:00.900Z",
    });
    await inbound(owner, "2026-10-04T09:59:59.000Z", {
      lead: "lead-b",
      admittedAt: "2026-10-04T10:00:00.900Z",
    });
    await inbound(owner, "2026-10-04T10:00:00.000Z", {
      lead: "lead-c",
      admittedAt: "2026-10-04T10:00:00.400Z",
    });
    expect((await service.read(owner)).totals).toMatchObject({
      sent: 3,
      received: 3,
      leadsReached: 3,
      leadsReplied: 1,
      replyRate: 33.33,
    });
  });

  it("rejects absent permission, revoked membership permissions, and stale advisor versions", async () => {
    const { owner, advisor } = await fixture();
    await expect(
      service.read({ ...advisor, grantedPermissions: ["staff:advisor"] }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions=ARRAY['staff:advisor'] WHERE workspace_id=$1 AND principal_id=$2",
      [owner.workspaceId, advisor.principalId],
    );
    await expect(service.read(advisor)).rejects.toMatchObject({
      code: "LOAN_STAFF_FORBIDDEN",
    });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions=$3,permissions_version=2 WHERE workspace_id=$1 AND principal_id=$2",
      [owner.workspaceId, advisor.principalId, advisor.grantedPermissions],
    );
    await expect(service.read(advisor)).rejects.toMatchObject({
      code: "LOAN_STAFF_FORBIDDEN",
    });
    await expect(
      service.read({ ...advisor, permissionsVersion: 2 }),
    ).resolves.toMatchObject({ totals: { sent: 0 } });
    // Legacy readers without staff claims still receive the current membership fence.
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=2 WHERE workspace_id=$1 AND principal_id=$2",
      [owner.workspaceId, owner.principalId],
    );
    await expect(
      service.read({ ...owner, grantedPermissions: ["loan:read"] }),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
  });

  it("reports current queue status independently of period and counts unknown inbox plus response only once", async () => {
    const { owner, advisor } = await fixture();
    for (const state of ["PENDING", "PROCESSING", "DEAD_LETTER"] as const)
      await inbox(owner, state, await inbound(owner, old));
    const admission = await inbound(owner, old);
    await inbox(owner, "UNKNOWN", admission);
    await aiReply(owner, admission, { status: "UNKNOWN", at: old });
    await inbox(owner, "UNKNOWN", await inbound(owner, old));
    await send(owner, { status: "UNKNOWN", at: old });
    await send(owner, { status: "CANCELLED", at: old });
    await inbox(owner, "PENDING");
    await inbox(owner, "DONE", await inbound(owner, old));
    await inbox(
      owner,
      "PROCESSING",
      await inbound(owner, old, { account: native }),
    );
    const expected = { waiting: 2, processing: 1, failed: 1, uncertain: 3 };
    for (const period of ["today", "7d", "30d"] as const) {
      const result = await service.read(owner, { period });
      expect(result.queue).toEqual(expected);
      expect(result.totals).toMatchObject({ sent: 0, received: 0 });
    }
    expect(
      (await service.read(owner, { campaignId: "campaign-a" })).queue,
    ).toEqual({ ...expected, waiting: 1 });
    expect((await service.read(advisor)).queue).toEqual({
      ...expected,
      waiting: 1,
    });
    expect((await service.read(owner, { channel: "whap" })).queue).toEqual({
      waiting: 0,
      processing: 1,
      failed: 0,
      uncertain: 0,
    });
  });

  it("merges hosted Whap queue states with native queue without duplicate inbox or ambiguous response counts", async () => {
    const { owner, advisor, other } = await fixture();
    await hostedInbox(owner, "PENDING");
    await hostedInbox(owner, "PROCESSING");
    await hostedInbox(owner, "FAILED", { errorCode: "MODEL_FAILED" });
    const commandId = await hostedInbox(owner, "FAILED", {
      resultReason: "RESPONSE_DELIVERY_UNKNOWN",
    });
    const admission = await inbound(owner, old, {
      account: simulator,
      providerId: `simulator:${commandId}`,
    });
    await inbox(owner, "UNKNOWN", admission);
    await aiReply(owner, admission, { status: "UNKNOWN", at: old });
    await hostedInbox(owner, "FAILED", {
      errorCode: "RESPONSE_DELIVERY_UNKNOWN",
    });
    await hostedInbox(owner, "DONE");
    await hostedInbox(owner, "PENDING", {
      campaign: "campaign-b",
      lead: "lead-b",
    });
    const duplicateId = await hostedInbox(owner, "PENDING");
    await inbox(
      owner,
      "PENDING",
      await inbound(owner, old, {
        account: simulator,
        providerId: `simulator:${duplicateId}`,
      }),
    );
    const result = await service.read(owner, { channel: "whap" });
    expect(result.queue).toEqual({
      waiting: 3,
      processing: 1,
      failed: 1,
      uncertain: 2,
    });
    expect(result.totals).toMatchObject({ sent: 0, received: 0 });
    expect((await service.read(owner)).queue).toEqual({
      waiting: 0,
      processing: 0,
      failed: 0,
      uncertain: 0,
    });
    expect((await service.read(advisor, { channel: "whap" })).queue).toEqual({
      ...result.queue,
      waiting: 2,
    });
    expect((await service.read(other, { channel: "whap" })).queue).toEqual({
      waiting: 1,
      processing: 0,
      failed: 0,
      uncertain: 0,
    });
    expect(
      (
        await service.read(owner, {
          channel: "whap",
          campaignId: "campaign-b",
        })
      ).queue,
    ).toEqual({ waiting: 1, processing: 0, failed: 0, uncertain: 0 });
  });

  it("defaults to seven days with empty aggregates and rejects invalid direct service queries", async () => {
    const { owner } = await fixture();
    const empty = await service.read(owner);
    expect(empty).toMatchObject({
      period: "7d",
      campaignId: null,
      from: sevenDayStart,
      to: now,
      totals: {
        sent: 0,
        received: 0,
        leadsReached: 0,
        leadsReplied: 0,
        replyRate: null,
        delivered: null,
        deliveryRate: null,
        failed: null,
        receiptsObserved: 0,
      },
      queue: { waiting: 0, processing: 0, failed: 0, uncertain: 0 },
    });
    expect(empty.trend).toHaveLength(7);
    for (const query of [
      { period: "all" },
      { channel: "email" },
      { campaignId: "" },
      { campaignId: "a".repeat(129) },
    ])
      await expect(
        service.read(owner, query as LoanMessagingMetricsQuery),
      ).rejects.toMatchObject({ code: "LOAN_MESSAGING_METRICS_QUERY_INVALID" });
  });

  it("aggregates 10000 durable historical messages with receipt and advisor scope within the query budget", async () => {
    const { owner, advisor } = await fixture();
    await admin.query(
      `WITH sends AS (
        SELECT ordinal,$2::timestamptz-ordinal*interval '8 minutes' AS at
        FROM generate_series(1,5000) ordinal
      ), records AS (
        SELECT 'scale-out-'||ordinal AS id,'outbound' AS direction,at FROM sends
        UNION ALL
        SELECT 'scale-in-'||ordinal,'inbound',at+interval '1 minute' FROM sends
      ) INSERT INTO loan.messages(workspace_id,id,payload,occurred_at)
        SELECT $1::uuid,id,jsonb_build_object('id',id,'contactId','contact',
          'direction',direction,'text','Private historical body','at',at),at FROM records`,
      [owner.workspaceId, now],
    );
    await admin.query(
      `INSERT INTO loan.outbound_commands(workspace_id,command_id,kind,contact_id,campaign_id,lead_id,
        binding_version,request_json,account_id,recipient,reply_text,outbound_message_id,status,
        processing_token,provider_message_id,principal_id,sent_at)
      SELECT $1::uuid,gen_random_uuid(),'LAUNCH','contact',
        CASE WHEN ordinal%2=0 THEN 'campaign-a' ELSE 'campaign-b' END,
        'lead-'||chr(97+ordinal%4),1,'{}',$2,'919000000001','Private historical body',
        'scale-out-'||ordinal,'SENT',gen_random_uuid(),'scale-provider-'||ordinal,$3::uuid,
        $4::timestamptz-ordinal*interval '8 minutes' FROM generate_series(1,5000) ordinal`,
      [owner.workspaceId, cloud, owner.principalId, now],
    );
    await admin.query(
      `INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,
        payload_hash,contact_id,inbound_message_id,admitted_through_position,campaign_id,
        lead_id,agent_id,binding_version,status,admitted_at)
      SELECT $1::uuid,gen_random_uuid(),$2,'scale-in-provider-'||ordinal,$3,'contact',
        'scale-in-'||ordinal,0,CASE WHEN ordinal%2=0 THEN 'campaign-a' ELSE 'campaign-b' END,
        'lead-'||chr(97+ordinal%4),'agents',1,'COMPLETED',
        $4::timestamptz-ordinal*interval '8 minutes'+interval '1 minute'
        FROM generate_series(1,5000) ordinal`,
      [owner.workspaceId, cloud, "a".repeat(64), now],
    );
    // Half of daily sends use the AI outbox, linked to their original admissions.
    await admin.query(
      `INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status)
      SELECT workspace_id,gen_random_uuid(),admission_id,'contact','SENT'
        FROM loan.whatsapp_admissions WHERE workspace_id=$1::uuid
        AND provider_message_id LIKE 'scale-in-provider-%'
        AND split_part(provider_message_id,'-',4)::integer%2=1`,
      [owner.workspaceId],
    );
    await admin.query(
      `INSERT INTO loan.response_outbox(workspace_id,turn_id,outbound_message_id,account_id,
        recipient,reply_text,status,provider_message_id,sent_at)
      SELECT t.workspace_id,t.turn_id,'scale-out-'||split_part(a.provider_message_id,'-',4),
        a.account_id,'919000000001','Private historical AI body','SENT',
        'scale-provider-'||split_part(a.provider_message_id,'-',4),a.admitted_at+interval '1 minute'
        FROM loan.response_turns t JOIN loan.whatsapp_admissions a
          ON a.workspace_id=t.workspace_id AND a.admission_id=t.admission_id
        WHERE t.workspace_id=$1::uuid`,
      [owner.workspaceId],
    );
    await admin.query(
      `DELETE FROM loan.outbound_commands WHERE workspace_id=$1::uuid
        AND outbound_message_id LIKE 'scale-out-%'
        AND split_part(outbound_message_id,'-',3)::integer%2=1`,
      [owner.workspaceId],
    );
    await admin.query(
      `INSERT INTO loan.whatsapp_cloud_receipts(workspace_id,account_id,provider_message_id,status,occurred_at)
      SELECT $1::uuid,$2,'scale-provider-'||ordinal,'read',
        $3::timestamptz-ordinal*interval '8 minutes'+interval '2 minutes'
        FROM generate_series(10,5000,10) ordinal`,
      [owner.workspaceId, cloud, now],
    );
    const previousPlanner = await sql<{
      enable_nestloop: string;
    }>`SHOW enable_nestloop`.execute(connection.database);
    expect(previousPlanner.rows[0]?.enable_nestloop).toBe("on");
    const ownerStarted = performance.now();
    const result = await service.read(owner, { period: "30d" });
    const ownerMs = performance.now() - ownerStarted;
    expect(result.totals).toEqual({
      sent: 5000,
      received: 5000,
      leadsReached: 4,
      leadsReplied: 4,
      replyRate: 100,
      delivered: 500,
      deliveryRate: 10,
      failed: 0,
      receiptsObserved: 500,
    });
    expect(result.breakdown).toEqual({
      opening: 2500,
      followUp: 0,
      aiReply: 2500,
      advisorReply: 0,
    });
    expect(result.trend.reduce((sum, day) => sum + day.sent, 0)).toBe(5000);
    const advisorStarted = performance.now();
    const scoped = await service.read(advisor, { period: "30d" });
    const advisorMs = performance.now() - advisorStarted;
    expect(scoped.totals).toMatchObject({
      sent: 1250,
      received: 1250,
      leadsReached: 1,
      leadsReplied: 1,
      delivered: 250,
      deliveryRate: 20,
    });
    const restoredPlanner = await sql<{
      enable_nestloop: string;
    }>`SHOW enable_nestloop`.execute(connection.database);
    expect(restoredPlanner.rows[0]?.enable_nestloop).toBe(
      previousPlanner.rows[0]?.enable_nestloop,
    );
    expect(ownerMs).toBeLessThan(5000);
    expect(advisorMs).toBeLessThan(5000);
    process.stdout.write(
      "MESSAGE_METRICS_HISTORY_EVIDENCE " +
        JSON.stringify({
          historyMessages: 10000,
          confirmedSends: 5000,
          admittedInbound: 5000,
          ownerAggregateMs: Math.round(ownerMs),
          advisorAggregateMs: Math.round(advisorMs),
        }) +
        "\n",
    );
  });
});
