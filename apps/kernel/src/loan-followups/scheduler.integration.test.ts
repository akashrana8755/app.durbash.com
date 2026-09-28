import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { PostgresLoanFollowUpService } from "../composition/postgres-loan-followup-service.js";
import { PostgresLoanOutboundService } from "../composition/postgres-loan-outbound-service.js";
import { loadTestConfig } from "../testing/test-environment.js";
import type {
  LoanOutboundResult,
  SendLoanFollowUp,
} from "../loan-outbound/contracts.js";
import type { LoanFollowUpConfiguration } from "./schedule.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
let database: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let workspace: PostgresLoanWorkspaceService;
let whatsapp: PostgresLoanWhatsappService;
const start = Date.parse("2026-09-25T05:00:00.000Z");
const hour = 3_600_000;

beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','follow-up-test',$1::text,'Follow-up test')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "loan-followup-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(database);
  workspace = new PostgresLoanWorkspaceService(uow);
  whatsapp = new PostgresLoanWhatsappService(uow);
});
afterAll(async () => {
  await database?.destroy();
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

describe("durable follow-up scheduler", () => {
  it("starts the first delay at activation when the lead stage is older", async () => {
    const f = await fixture();
    f.now = start + 2 * hour;
    await admin.query(
      "UPDATE loan.whatsapp_bindings SET activated_at=$2 WHERE workspace_id=$1 AND contact_id='customer'",
      [f.actor.workspaceId, new Date(f.now)],
    );
    expect((await f.service().tick(f.actor)).sent).toBe(0);
    f.now += hour;
    expect((await f.service().tick(f.actor)).sent).toBe(1);
  });

  it("uses the real durable outbound sender with matching binding, stage and config fences", async () => {
    const f = await fixture();
    const sendText = vi.fn(async () => ({ providerMessageId: randomUUID() }));
    const clock = { now: () => new Date(f.now) };
    const outbound = new PostgresLoanOutboundService(
      uow,
      whatsapp,
      { sendText },
      "whap-account",
      clock,
    );
    const scheduler = new PostgresLoanFollowUpService(uow, outbound, clock);
    f.now = start + hour;
    const tick = await scheduler.tick(f.actor);
    const sequences = await admin.query(
      "SELECT status,reason FROM loan.followup_sequences WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
    expect({ tick, sequences: sequences.rows }).toMatchObject({
      tick: { sent: 1 },
      sequences: [{ status: "ACTIVE", reason: null }],
    });
    await scheduler.tick(f.actor);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(
      (
        await workspace.listMessages(f.actor, { contactId: "customer" })
      ).messages.filter((message) => message.direction === "outbound"),
    ).toHaveLength(1);
  });

  it("fences a reply racing between scheduler claim and durable send", async () => {
    const f = await fixture();
    const sendText = vi.fn(async () => ({ providerMessageId: randomUUID() }));
    const clock = { now: () => new Date(f.now) };
    const outbound = new PostgresLoanOutboundService(
      uow,
      whatsapp,
      { sendText },
      "whap-account",
      clock,
    );
    const scheduler = new PostgresLoanFollowUpService(
      uow,
      {
        sendFollowUp: async (actor, input) => {
          await append(actor, "inbound", f.now);
          return outbound.sendFollowUp(actor, input);
        },
      },
      clock,
    );
    f.now = start + hour;
    expect((await scheduler.tick(f.actor)).cancelled).toBe(1);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("defers a confirmed-unsent rate-limit race using a fresh command", async () => {
    const f = await fixture();
    f.send.mockImplementationOnce(async (_actor, input) => ({
      commandId: input.commandId,
      contactId: input.contactId,
      status: "CANCELLED",
      reason: "LOAN_OUTBOUND_RATE_LIMIT",
    }));
    f.now = start + hour;
    expect((await f.service().tick(f.actor)).paused).toBe(1);
    f.now += 60_000;
    expect((await f.service().tick(f.actor)).sent).toBe(1);
    expect(f.send.mock.calls[0]![1].commandId).not.toBe(
      f.send.mock.calls[1]![1].commandId,
    );
  });

  it("waits independently from actual sends, survives worker recreation, and creates one final task", async () => {
    const f = await fixture();
    expect((await f.service().tick(f.actor)).sent).toBe(0);
    f.now = start + 2 * hour; // worker was late: the next 3h wait starts here
    expect((await f.service().tick(f.actor)).sent).toBe(1);
    f.now = start + 4 * hour;
    expect((await f.service().tick(f.actor)).sent).toBe(0);
    f.now = start + 5 * hour;
    expect((await f.service().tick(f.actor)).sent).toBe(1);
    expect(f.send).toHaveBeenCalledTimes(2);
    f.now = start + 6 * hour;
    expect((await f.service().tick(f.actor)).completed).toBe(1);
    await f.service().tick(f.actor);
    const saved = await workspace.load(f.actor);
    expect(saved.data.tasks).toHaveLength(1);
    expect(saved.data.tasks[0]).toMatchObject({
      contactId: "customer",
      applicationId: "lead",
      kind: "Follow-up",
    });
  });

  it("cancels a reply received before the first polling cycle", async () => {
    const f = await fixture();
    f.now = start + 30 * 60_000;
    await append(f.actor, "inbound", f.now);
    f.now = start + 2 * hour;
    expect((await f.service().tick(f.actor)).cancelled).toBe(1);
    await f.service().tick(f.actor);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("cancels later messages and final task after a customer reply", async () => {
    const f = await fixture();
    f.now = start + hour;
    await f.service().tick(f.actor);
    await append(f.actor, "inbound", f.now + 1);
    f.now = start + 5 * hour;
    expect((await f.service().tick(f.actor)).cancelled).toBe(1);
    f.now += 24 * hour;
    await f.service().tick(f.actor);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect((await workspace.load(f.actor)).data.tasks).toHaveLength(0);
  });

  it("pauses campaign and human handoff, then resumes only when both clear", async () => {
    const f = await fixture();
    await edit(f.actor, (data) => {
      data.campaigns[0]!.status = "Paused";
    });
    f.now = start + hour;
    expect((await f.service().tick(f.actor)).paused).toBe(1);
    await edit(f.actor, (data) => {
      data.campaigns[0]!.status = "Active";
    });
    await append(f.actor, "note", f.now, "Conversation assigned to advisor");
    f.now += 60_000;
    expect((await f.service().tick(f.actor)).paused).toBe(1);
    await append(f.actor, "note", f.now, "Conversation assigned to AI");
    f.now += 60_000;
    expect((await f.service().tick(f.actor)).sent).toBe(1);
  });

  it("counts launch/advisor/AI outbound messages toward the contact cap", async () => {
    const f = await fixture();
    await append(f.actor, "outbound", start);
    await append(f.actor, "outbound", start + 1);
    f.now = start + hour;
    expect((await f.service().tick(f.actor)).sent).toBe(0);
    f.now = start + 24 * hour;
    expect((await f.service().tick(f.actor)).sent).toBe(1);
  });

  it("cancels old stages and starts a new stage with its own delay", async () => {
    const f = await fixture();
    await f.service().tick(f.actor);
    f.now = start + 30 * 60_000;
    await edit(f.actor, (data) => {
      data.applications[0]!.stage = "Interested";
      data.applications[0]!.stageEnteredAt = new Date(f.now).toISOString();
    });
    expect((await f.service().tick(f.actor)).sent).toBe(0);
    f.now += hour;
    expect((await f.service().tick(f.actor)).sent).toBe(1);
    expect(f.send.mock.calls[0]![1].stage).toBe("Interested");
    const status = await admin.query(
      "SELECT status,reason FROM loan.followup_sequences WHERE workspace_id=$1 AND stage='New enquiry'",
      [f.actor.workspaceId],
    );
    expect(status.rows[0]).toMatchObject({
      status: "CANCELLED",
      reason: "BINDING_OR_STAGE_CHANGED",
    });
  });

  it("never retries unknown delivery, including after recreating the worker", async () => {
    const f = await fixture();
    f.send.mockImplementation(async (_actor, input) => ({
      commandId: input.commandId,
      contactId: input.contactId,
      status: "UNKNOWN",
    }));
    f.now = start + hour;
    expect((await f.service().tick(f.actor)).unknown).toBe(1);
    f.now += 48 * hour;
    await f.service().tick(f.actor);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate sends when two worker ticks race", async () => {
    const f = await fixture();
    f.now = start + hour;
    await Promise.all([f.service().tick(f.actor), f.service().tick(f.actor)]);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("stops on opt-out and completed document collection", async () => {
    const out = await fixture();
    await edit(out.actor, (data) => {
      data.contacts[0]!.consent = "Opted out";
    });
    out.now = start + hour;
    expect((await out.service().tick(out.actor)).cancelled).toBe(1);
    expect(out.send).not.toHaveBeenCalled();
    const docs = await fixture();
    await edit(docs.actor, (data) => {
      data.applications[0]!.stage = "Documents pending";
      data.applications[0]!.documents = [
        { name: "Income proof", received: true },
      ];
    });
    docs.now = start + hour;
    expect((await docs.service().tick(docs.actor)).cancelled).toBe(1);
    expect(docs.send).not.toHaveBeenCalled();
  });
});

async function append(
  actor: ActorContext,
  direction: "inbound" | "outbound" | "note",
  at: number,
  text = "Synthetic scheduler test",
) {
  return workspace.appendMessage(actor, {
    id: randomUUID(),
    contactId: "customer",
    direction,
    sender: "Test",
    at: new Date(at).toISOString(),
    text,
  });
}
async function edit(
  actor: ActorContext,
  change: (data: LoanWorkspaceData) => void,
) {
  const state = await workspace.load(actor);
  change(state.data);
  await workspace.save(actor, {
    expectedRevision: state.revision,
    data: state.data,
  });
}

async function fixture() {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Follow-up test')",
    [id, `follow-up-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write'])",
    [id, principal],
  );
  const actor: ActorContext = {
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
  const sequence: LoanFollowUpConfiguration = {
    enabled: true,
    steps: [
      {
        id: "first",
        templateId: "template",
        language: "English",
        delay: 1,
        unit: "hours",
      },
      {
        id: "second",
        templateId: "template",
        language: "English",
        delay: 3,
        unit: "hours",
      },
    ],
    sendingWindow: {
      start: "09:00",
      end: "19:00",
      days: [0, 1, 2, 3, 4, 5, 6],
    },
    afterLast: { action: "task", delay: 1, unit: "hours" },
  };
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts: [
      {
        id: "customer",
        name: "Fictional scheduler customer",
        phone: "+919000000099",
        city: "Pune",
        language: "English",
        group: "Test",
        consent: "Opted in",
        owner: "Advisor",
      },
    ],
    applications: [
      {
        id: "lead",
        contactId: "customer",
        product: "Home loan",
        amount: 100,
        stage: "New enquiry",
        stageEnteredAt: new Date(start).toISOString(),
        lender: "Sample",
        documents: [],
      },
    ],
    agents: [
      {
        id: "agent",
        name: "Test agent",
        role: "Loans",
        initials: "TA",
        active: true,
        languages: ["English"],
        handoff: "Advisor",
      },
    ],
    templates: [
      {
        id: "template",
        name: "Simulator template",
        language: "English",
        category: "Utility",
        status: "Approved",
        body: "Sample follow-up",
      },
    ],
    funnels: [
      {
        id: "funnel",
        name: "Test funnel",
        product: "Home loan",
        stages: ["New enquiry", "Interested", "Documents pending"],
        followUps: {
          "New enquiry": sequence,
          Interested: sequence,
          "Documents pending": sequence,
        },
      },
    ],
    campaigns: [
      {
        id: "campaign",
        name: "Test campaign",
        product: "Home loan",
        objective: "Test",
        status: "Active",
        agentId: "agent",
        owner: "Advisor",
        audience: "Test",
        leads: [
          {
            contactId: "customer",
            applicationId: "lead",
            delivery: "Pending",
            replied: false,
          },
        ],
        documentIds: [],
        funnelId: "funnel",
        templateId: "template",
        schedule: "Now",
        createdAt: new Date(start).toISOString(),
      },
    ],
  };
  await workspace.save(actor, { expectedRevision: 0, data });
  await whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "customer",
    campaignId: "campaign",
    leadId: "lead",
    expectedBindingVersion: "0",
  });
  // The test clock controls stage and activation time; the production binding
  // service deliberately uses PostgreSQL's clock for normal activation.
  await admin.query(
    "UPDATE loan.whatsapp_bindings SET activated_at=$2 WHERE workspace_id=$1 AND contact_id='customer'",
    [actor.workspaceId, new Date(start)],
  );
  const f = {
    actor,
    now: start,
    send: vi.fn(
      async (
        _actor: ActorContext,
        input: SendLoanFollowUp,
      ): Promise<LoanOutboundResult> => {
        const messageId = randomUUID();
        await workspace.appendMessage(actor, {
          id: messageId,
          contactId: input.contactId,
          direction: "outbound",
          sender: "Test",
          text: "Follow-up",
          at: new Date(f.now).toISOString(),
          templateId: input.templateId,
        });
        return {
          commandId: input.commandId,
          contactId: input.contactId,
          status: "SENT",
          messageId,
          providerMessageId: randomUUID(),
        };
      },
    ),
    service: () =>
      new PostgresLoanFollowUpService(
        uow,
        { sendFollowUp: f.send },
        { now: () => new Date(f.now) },
      ),
  };
  return f;
}
