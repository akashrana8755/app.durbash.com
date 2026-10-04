import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { PostgresLoanOutboundService } from "../composition/postgres-loan-outbound-service.js";
import { PostgresLoanContextService } from "../composition/postgres-loan-context-service.js";
import {
  loanFollowUpConfigHash,
  type LaunchLoanCampaign,
  type SendLoanFollowUp,
} from "./contracts.js";
import type { LibraryFile } from "../loan-library/contracts.js";
import { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import { cloudRoutingFailure } from "../loan-whatsapp-cloud/routing.js";
import type { LoanResponseSender } from "../loan-response/contracts.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
const extraPrincipals: string[] = [];
let db: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let workspace: PostgresLoanWorkspaceService;
let whatsapp: PostgresLoanWhatsappService;
const now = new Date("2026-09-26T10:00:00.000Z");
const clock = { now: () => now };
const followUpConfig = {
  enabled: true,
  steps: [
    {
      id: "reminder",
      templateId: "template",
      language: "English",
      delay: 1,
      unit: "hours" as const,
    },
  ],
  sendingWindow: { start: "00:00", end: "23:59", days: [0, 1, 2, 3, 4, 5, 6] },
  afterLast: { action: "stop" as const, delay: 1, unit: "days" as const },
};
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','outbound-test',$1::text,'Outbound test')",
    [principal],
  );
  db = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "loan-outbound-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(db);
  workspace = new PostgresLoanWorkspaceService(uow);
  whatsapp = new PostgresLoanWhatsappService(uow);
});
afterAll(async () => {
  await db?.destroy();
  if (workspaces.length)
    await admin.query(
      "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
      [workspaces],
    );
  await admin.query(
    "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
    [[principal, ...extraPrincipals]],
  );
  await admin.end();
});
function runtime(
  send = async () => ({ providerMessageId: `wamid.${randomUUID()}` }),
  beforeDispatch?: LoanResponseSender["beforeDispatch"],
) {
  const sender = {
    sendText: vi.fn(send),
    ...(beforeDispatch ? { beforeDispatch } : {}),
  };
  return {
    service: new PostgresLoanOutboundService(
      uow,
      whatsapp,
      sender,
      "whap-account",
      clock,
    ),
    sender,
  };
}
function documentRuntime(
  send = async () => ({ providerMessageId: `wamid.document.${randomUUID()}` }),
) {
  const bytes = Buffer.from("%PDF-1.7\nSynthetic customer checklist\n%%EOF");
  const document: LibraryFile = {
    id: randomUUID(),
    name: "Customer checklist",
    product: "All products",
    purpose: "Customer handout",
    size: "1 KB",
    updatedAt: now.toISOString(),
    fileName: "customer-checklist.pdf",
    mimeType: "application/pdf",
    byteSize: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    approvedForCustomerSharing: true,
    createdAt: now.toISOString(),
    downloadPath: "/unused-test-download",
  };
  const library = {
    loadForSendInScope: vi.fn(async () => ({ document, bytes })),
  };
  const sender = { sendText: vi.fn(), sendDocument: vi.fn(send) };
  return {
    bytes,
    document,
    library,
    sender,
    service: new PostgresLoanOutboundService(
      uow,
      whatsapp,
      sender,
      "whap-account",
      clock,
      library,
    ),
    input: {
      commandId: randomUUID(),
      contactId: "customer",
      leadId: "lead-a",
      text: "",
      libraryDocumentId: document.id,
    },
  };
}
async function launchAndProcess(
  service: PostgresLoanOutboundService,
  actor: ActorContext,
  input: LaunchLoanCampaign,
) {
  await service.launch(actor, input);
  await service.tickLaunches(actor, { limit: 10 });
  return service.getLaunch(actor, input.commandId);
}
async function incoming(actor: ActorContext, text = "Hello", quote?: string) {
  const id = randomUUID();
  return whatsapp.admit(actor, {
    accountId: "whap-account",
    sender: "919999999999",
    text,
    providerMessageId: id,
    occurredAt: now.toISOString(),
    payloadHash: createHash("sha256").update(id).digest("hex"),
    ...(quote ? { quotedProviderMessageId: quote } : {}),
  });
}
function followUp(): SendLoanFollowUp {
  return {
    commandId: randomUUID(),
    contactId: "customer",
    campaignId: "campaign-a",
    leadId: "lead-a",
    bindingVersion: "1",
    templateId: "template",
    stage: "New enquiry",
    stageEnteredAt: now.toISOString(),
    baselineInboundPosition: "-1",
    stepId: "reminder",
    followUpConfigHash: loanFollowUpConfigHash(followUpConfig),
  };
}
async function activate(
  actor: ActorContext,
  campaignId = "campaign-a",
  version = "0",
) {
  await admin.query(
    "UPDATE loan.campaigns SET payload=jsonb_set(payload,'{status}','\"Active\"'::jsonb) WHERE workspace_id=$1 AND id=$2",
    [actor.workspaceId, campaignId],
  );
  await whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "customer",
    campaignId,
    leadId: campaignId === "campaign-a" ? "lead-a" : "lead-b",
    expectedBindingVersion: version,
  });
}

describe("operational local Whap sending", () => {
  it("holds no database locks during provider I/O and blocks overlapping commands for the same customer", async () => {
    const actor = await fixture();
    await activate(actor);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = runtime(async () => {
      started();
      await gate;
      return { providerMessageId: "wamid.outbound-short" };
    });
    const input = followUp();
    const running = r.service.sendFollowUp(actor, input);
    await entered;
    try {
      const state = await admin.query(
        "SELECT status,send_started_at IS NOT NULL AS started FROM loan.outbound_commands WHERE workspace_id=$1 AND command_id=$2",
        [actor.workspaceId, input.commandId],
      );
      expect(state.rows[0]).toEqual({ status: "SENDING", started: true });
      const snapshot = await workspace.load(actor);
      snapshot.data.contacts[0]!.city = "Mumbai";
      await workspace.save(actor, {
        expectedRevision: snapshot.revision,
        data: snapshot.data,
      });
      expect((await r.service.sendFollowUp(actor, input)).status).toBe(
        "SENDING",
      );
      await expect(
        r.service.sendFollowUp(actor, followUp()),
      ).rejects.toMatchObject({
        code: "LOAN_OUTBOUND_EARLIER_DELIVERY_PENDING",
      });
    } finally {
      release();
    }
    expect((await running).status).toBe("SENT");
    expect((await r.service.sendFollowUp(actor, input)).status).toBe("SENT");
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });
  it("cancels opt-out committed before the dispatch boundary while provider capacity is pending", async () => {
    const actor = await fixture();
    await activate(actor);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = runtime(undefined, async () => {
      started();
      await gate;
    });
    const input = followUp();
    const running = r.service.sendFollowUp(actor, input);
    await entered;
    try {
      const snapshot = await workspace.load(actor);
      snapshot.data.contacts[0]!.consent = "Opted out";
      await workspace.save(actor, {
        expectedRevision: snapshot.revision,
        data: snapshot.data,
      });
    } finally {
      release();
    }
    expect(await running).toMatchObject({
      status: "CANCELLED",
      reason: "LOAN_OUTBOUND_CONSENT_REQUIRED",
    });
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const state = await admin.query<{ send_started_at: Date | null }>(
      "SELECT send_started_at FROM loan.outbound_commands WHERE workspace_id=$1 AND command_id=$2",
      [actor.workspaceId, input.commandId],
    );
    expect(state.rows[0]!.send_started_at).toBeNull();
  });
  it("retries a capacity-refused launch with its original command and binding", async () => {
    const actor = await fixture();
    const throttle = applicationFailure({
      code: "LOAN_PROVIDER_THROTTLED",
      category: "DEPENDENCY",
      retryable: true,
      safeMessage: "Provider capacity unavailable",
    });
    const budget = vi
      .fn()
      .mockRejectedValueOnce(throttle)
      .mockResolvedValue(undefined);
    const r = runtime(undefined, budget);
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await r.service.launch(actor, input);
    expect(await r.service.tickLaunches(actor, { limit: 10 })).toEqual({
      processed: 1,
    });
    const first = await r.service.getLaunch(actor, input.commandId);
    expect(first.completed).toBe(0);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const prepared = await admin.query<{
      command_id: string;
      status: string;
      send_started_at: Date | null;
    }>(
      "SELECT command_id,status,send_started_at FROM loan.outbound_commands WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(prepared.rows[0]).toMatchObject({
      status: "SENDING",
      send_started_at: null,
    });
    const binding = await admin.query(
      "SELECT binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await admin.query(
      "UPDATE loan.outbound_launch_jobs SET available_at=clock_timestamp() WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(await r.service.tickLaunches(actor)).toEqual({ processed: 1 });
    expect((await r.service.getLaunch(actor, input.commandId)).status).toBe(
      "COMPLETE",
    );
    const after = await admin.query(
      "SELECT binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(after.rows).toEqual(binding.rows);
    const commands = await admin.query(
      "SELECT command_id,status FROM loan.outbound_commands WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(commands.rows).toEqual([
      { command_id: prepared.rows[0]!.command_id, status: "SENT" },
    ]);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });
  it("refuses to launch an agent graph which cannot produce usable context", async () => {
    const actor = await fixture();
    const { service, sender } = runtime();
    await admin.query(
      "UPDATE loan.agents SET payload=jsonb_set(payload,'{configuration,document,flow,edges}','[]'::jsonb) WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await expect(
      service.launch(actor, {
        commandId: randomUUID(),
        campaignId: "campaign-a",
      }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_CAMPAIGN_NOT_READY" });
    expect(sender.sendText).not.toHaveBeenCalled();
  });
  it("launches, activates and persists acknowledged delivery once; replay does not reactivate after a campaign switch", async () => {
    const actor = await fixture();
    const { service, sender } = runtime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    const first = await launchAndProcess(service, actor, input);
    expect(first.status).toBe("COMPLETE");
    expect(first.results[0]?.status).toBe("SENT");
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(await service.launch(actor, input)).toEqual(first);
    const snapshot = await workspace.load(actor);
    expect(snapshot.data.campaigns[0]?.status).toBe("Active");
    expect(snapshot.data.campaigns[0]?.leads[0]?.delivery).toBe("Delivered");
    await activate(actor, "campaign-b", "1");
    await service.launch(actor, input);
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    const binding = await admin.query(
      "SELECT campaign_id,binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(binding.rows[0]).toMatchObject({
      campaign_id: "campaign-b",
      binding_version: "2",
    });
  });
  it("uses one saved stage timestamp for legacy leads even when the clock advances", async () => {
    const actor = await fixture();
    await admin.query(
      "UPDATE loan.applications SET payload=payload-'stageEnteredAt' WHERE workspace_id=$1 AND id='lead-a'",
      [actor.workspaceId],
    );
    let ticks = 0;
    const advancingClock = {
      now: () => new Date(now.valueOf() + ticks++ * 10),
    };
    const sender = {
      sendText: vi.fn(async () => ({ providerMessageId: "wamid.advancing" })),
    };
    const service = new PostgresLoanOutboundService(
      uow,
      whatsapp,
      sender,
      "whap-account",
      advancingClock,
    );
    const result = await launchAndProcess(service, actor, {
      commandId: randomUUID(),
      campaignId: "campaign-a",
    });
    expect(result).toMatchObject({ status: "COMPLETE", completed: 1 });
    expect(sender.sendText).toHaveBeenCalledOnce();
  });
  it("queues without sending, resumes in a new worker one target at a time, and discovers persisted progress", async () => {
    const actor = await fixture(true);
    const first = runtime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    expect(await first.service.latestLaunch(actor, "campaign-a")).toEqual({
      launch: null,
    });
    const queued = await first.service.launch(actor, input);
    expect(queued).toMatchObject({
      status: "QUEUED",
      total: 2,
      completed: 0,
      results: [],
    });
    expect(first.sender.sendText).not.toHaveBeenCalled();
    expect(await first.service.launch(actor, input)).toEqual(queued);
    const restarted = runtime();
    expect(await restarted.service.latestLaunch(actor, "campaign-a")).toEqual({
      launch: queued,
    });
    expect(await restarted.service.tickLaunches(actor)).toEqual({
      processed: 1,
    });
    expect(
      await restarted.service.getLaunch(actor, input.commandId),
    ).toMatchObject({ status: "PROCESSING", total: 2, completed: 1 });
    expect(restarted.sender.sendText).toHaveBeenCalledTimes(1);
    await restarted.service.tickLaunches(actor);
    expect(
      await restarted.service.getLaunch(actor, input.commandId),
    ).toMatchObject({ status: "COMPLETE", total: 2, completed: 2 });
    expect(restarted.sender.sendText).toHaveBeenCalledTimes(2);
    expect(await runtime().service.tickLaunches(actor)).toEqual({
      processed: 0,
    });
    const other = await fixture();
    await expect(
      restarted.service.getLaunch(other, input.commandId),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_LAUNCH_NOT_FOUND" });
    await expect(
      restarted.service.latestLaunch(
        {
          ...actor,
          membershipRole: "OPERATOR",
          grantedPermissions: ["loan:read", "loan:write", "staff:advisor"],
        },
        "campaign-a",
      ),
    ).rejects.toMatchObject({ code: "LOAN_STAFF_FORBIDDEN" });
  });
  it("excludes another worker during delivery and recovers an expired acknowledgement without rebinding or resending", async () => {
    const actor = await fixture();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = runtime(async () => {
      entered();
      await blocked;
      return { providerMessageId: "wamid.leased" };
    });
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await first.service.launch(actor, input);
    const running = first.service.tickLaunches(actor);
    await started;
    const restarted = runtime();
    try {
      expect(await restarted.service.tickLaunches(actor)).toEqual({
        processed: 0,
      });
    } finally {
      release();
    }
    await running;
    await activate(actor, "campaign-b", "1");
    // Simulate process loss after the committed provider result and before job acknowledgement.
    await admin.query(
      "UPDATE loan.outbound_launch_jobs SET state='PROCESSING',results='[]',lease_token=$2,lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId, randomUUID()],
    );
    await restarted.service.tickLaunches(actor);
    expect(
      await restarted.service.getLaunch(actor, input.commandId),
    ).toMatchObject({ status: "COMPLETE", completed: 1 });
    expect(first.sender.sendText).toHaveBeenCalledTimes(1);
    expect(restarted.sender.sendText).not.toHaveBeenCalled();
    expect(
      (
        await admin.query(
          "SELECT campaign_id,binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows[0],
    ).toMatchObject({ campaign_id: "campaign-b", binding_version: "2" });
  });
  it.each(["pause", "stage", "consent"] as const)(
    "cancels queued outreach after a %s change",
    async (change) => {
      const actor = await fixture();
      const { service, sender } = runtime();
      const input = { commandId: randomUUID(), campaignId: "campaign-a" };
      await service.launch(actor, input);
      if (change === "pause")
        await admin.query(
          "UPDATE loan.campaigns SET payload=jsonb_set(payload,'{status}','\"Paused\"') WHERE workspace_id=$1 AND id='campaign-a'",
          [actor.workspaceId],
        );
      if (change === "stage")
        await admin.query(
          "UPDATE loan.applications SET payload=jsonb_set(payload,'{stage}','\"Interested\"') WHERE workspace_id=$1 AND id='lead-a'",
          [actor.workspaceId],
        );
      if (change === "consent")
        await admin.query(
          "UPDATE loan.contacts SET payload=jsonb_set(payload,'{consent}','\"Opted out\"') WHERE workspace_id=$1",
          [actor.workspaceId],
        );
      await service.tickLaunches(actor);
      expect(await service.getLaunch(actor, input.commandId)).toMatchObject({
        status: "PARTIAL",
        completed: 1,
        results: [{ status: "CANCELLED" }],
      });
      expect(sender.sendText).not.toHaveBeenCalled();
      expect(
        (
          await admin.query(
            "SELECT contact_id FROM loan.whatsapp_bindings WHERE workspace_id=$1",
            [actor.workspaceId],
          )
        ).rows,
      ).toEqual([]);
    },
  );
  it("fences revocation between requester resolution and activation before changing any binding", async () => {
    const actor = await fixture();
    const { service, sender } = runtime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await service.launch(actor, input);
    const original = whatsapp.activate.bind(whatsapp);
    const intercepted = vi
      .spyOn(whatsapp, "activate")
      .mockImplementationOnce(async (requester, activation, fence) => {
        await admin.query(
          "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1 WHERE workspace_id=$1 AND principal_id=$2",
          [actor.workspaceId, actor.principalId],
        );
        return original(requester, activation, fence);
      });
    try {
      await service.tickLaunches(actor);
    } finally {
      intercepted.mockRestore();
    }
    expect(
      await service.getLaunch(
        { ...actor, permissionsVersion: 2 },
        input.commandId,
      ),
    ).toMatchObject({
      status: "PARTIAL",
      completed: 1,
      results: [{ status: "CANCELLED", reason: "LOAN_OUTBOUND_ACTOR_CHANGED" }],
    });
    expect(
      (
        await admin.query(
          "SELECT contact_id FROM loan.whatsapp_bindings WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toEqual([]);
    expect(sender.sendText).not.toHaveBeenCalled();
  });
  it("serializes competing command IDs so an unfinished campaign gets only one job", async () => {
    const actor = await fixture();
    const { service, sender } = runtime();
    const requests = await Promise.allSettled(
      [randomUUID(), randomUUID()].map((commandId) =>
        service.launch(actor, { commandId, campaignId: "campaign-a" }),
      ),
    );
    expect(
      requests.filter((request) => request.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      requests.find((request) => request.status === "rejected"),
    ).toMatchObject({
      reason: { code: "LOAN_OUTBOUND_LAUNCH_ALREADY_ACTIVE" },
    });
    expect(
      (
        await admin.query(
          "SELECT command_id FROM loan.outbound_launch_jobs WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toHaveLength(1);
    expect(sender.sendText).not.toHaveBeenCalled();
  });
  it("backs off a busy response before creating an intent and sends the same target once after it clears", async () => {
    const actor = await fixture();
    await activate(actor);
    const accepted = await incoming(actor);
    const turnId = randomUUID();
    await admin.query(
      "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id) VALUES($1,$2,$3,'customer')",
      [actor.workspaceId, turnId, accepted.identity!.admissionId],
    );
    await admin.query(
      "INSERT INTO loan.response_contact_locks(workspace_id,contact_id,turn_id,processing_token,lease_until) VALUES($1,'customer',$2,$3,clock_timestamp()+interval '1 minute')",
      [actor.workspaceId, turnId, randomUUID()],
    );
    const { service, sender } = runtime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await service.launch(actor, input);
    await service.tickLaunches(actor);
    expect(await service.getLaunch(actor, input.commandId)).toMatchObject({
      status: "QUEUED",
      completed: 0,
      results: [],
    });
    expect(
      (
        await admin.query(
          "SELECT command_id FROM loan.outbound_commands WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toEqual([]);
    expect(await service.tickLaunches(actor)).toEqual({ processed: 0 });
    expect(sender.sendText).not.toHaveBeenCalled();
    await admin.query(
      "UPDATE loan.response_contact_locks SET turn_id=NULL,processing_token=NULL,lease_until=NULL WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await admin.query(
      "UPDATE loan.outbound_launch_jobs SET available_at=clock_timestamp() WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await service.tickLaunches(actor);
    expect(await service.getLaunch(actor, input.commandId)).toMatchObject({
      status: "COMPLETE",
      completed: 1,
    });
    expect(sender.sendText).toHaveBeenCalledOnce();
  });
  it("cancels revoked requester work under a separate automation actor", async () => {
    const actor = await fixture();
    const id = principalId(randomUUID());
    extraPrincipals.push(id);
    await admin.query(
      "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'SERVICE','outbound-worker',$1::text,'Launch worker')",
      [id],
    );
    await admin.query(
      "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'SERVICE',ARRAY['loan:read','loan:write'])",
      [actor.workspaceId, id],
    );
    const worker: ActorContext = {
      ...actor,
      principalId: id,
      principalType: "SERVICE",
      membershipRole: "SERVICE",
    };
    const { service, sender } = runtime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await service.launch(actor, input);
    await admin.query(
      "UPDATE iam.workspace_memberships SET status='SUSPENDED',permissions_version=permissions_version+1 WHERE workspace_id=$1 AND principal_id=$2",
      [actor.workspaceId, actor.principalId],
    );
    await service.tickLaunches(worker);
    expect(await service.getLaunch(worker, input.commandId)).toMatchObject({
      status: "PARTIAL",
      completed: 1,
      results: [
        {
          status: "CANCELLED",
          reason: "LOAN_OUTBOUND_LAUNCH_REQUESTER_CHANGED",
        },
      ],
    });
    expect(sender.sendText).not.toHaveBeenCalled();
  });
  it("never queues historical snapshots during upgrade or replays them on POST", async () => {
    const actor = await fixture();
    const { service, sender } = runtime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await service.launch(actor, input);
    await admin.query(
      "DELETE FROM loan.outbound_launch_jobs WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(await service.tickLaunches(actor)).toEqual({ processed: 0 });
    expect(await service.launch(actor, input)).toMatchObject({
      status: "PARTIAL",
      completed: 1,
      results: [{ status: "CANCELLED", reason: "LEGACY_LAUNCH_NOT_QUEUED" }],
    });
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(
      (
        await admin.query(
          "SELECT command_id FROM loan.outbound_launch_jobs WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toEqual([]);
  });
  it("attributes launch messages and quotes to their original campaign for context", async () => {
    const actor = await fixture();
    const { service } = runtime();
    const sent = await launchAndProcess(service, actor, {
      commandId: randomUUID(),
      campaignId: "campaign-a",
    });
    const accepted = await incoming(
      actor,
      "About this loan",
      sent.results[0]!.providerMessageId,
    );
    expect(accepted.topicMismatch).toBe(false);
    const context = new PostgresLoanContextService(
      uow,
      {
        search: async () => ({
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "empty",
        }),
      },
      clock,
      { next: () => randomUUID() },
    );
    const result = await context.build(actor, accepted.identity!);
    expect(result.disposition, result.reasons.join(",")).not.toBe("BLOCKED");
    const body = JSON.parse(
      result.llmRequest.messages.find((m) => m.role === "user")!.content,
    ) as {
      priorMessages: {
        direction: string;
        campaignId: string;
        leadId: string;
      }[];
    };
    expect(
      body.priorMessages.find((m) => m.direction === "outbound"),
    ).toMatchObject({ campaignId: "campaign-a", leadId: "lead-a" });
    await activate(actor, "campaign-b", "1");
    expect(
      (
        await incoming(
          actor,
          "About the old loan",
          sent.results[0]!.providerMessageId,
        )
      ).topicMismatch,
    ).toBe(true);
  });
  it("keeps timeout UNKNOWN without phantom transcript or retry; owner can reconcile the original command", async () => {
    const actor = await fixture();
    const { service, sender } = runtime(async () => {
      throw new Error("Ambiguous timeout");
    });
    const launch = { commandId: randomUUID(), campaignId: "campaign-a" };
    const first = await launchAndProcess(service, actor, launch);
    const command = first.results[0]!;
    expect(command.status).toBe("UNKNOWN");
    await service.launch(actor, launch);
    expect(await runtime().service.tickLaunches(actor)).toEqual({
      processed: 0,
    });
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(
      (
        await admin.query<{ n: number }>(
          "SELECT count(*)::integer AS n FROM loan.messages WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows[0]!.n,
    ).toBe(0);
    const reconciliation = {
      commandId: command.commandId,
      reconciliationId: randomUUID(),
      outcome: "CONFIRMED_SENT" as const,
      providerMessageId: "wamid.confirmed",
      reason: "Verified in local simulator store",
    };
    await expect(
      service.reconcile(
        { ...actor, membershipRole: "OPERATOR" },
        reconciliation,
      ),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_OWNER_REQUIRED" });
    expect((await service.reconcile(actor, reconciliation)).status).toBe(
      "SENT",
    );
    expect((await service.reconcile(actor, reconciliation)).status).toBe(
      "SENT",
    );
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(
      (
        await admin.query<{ n: number }>(
          "SELECT count(*)::integer AS n FROM loan.messages WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows[0]!.n,
    ).toBe(1);
  });
  it("allows advisor replies during takeover, requires a recent inbound or exact approved template, and deduplicates", async () => {
    const actor = await fixture();
    await activate(actor);
    const { service, sender } = runtime();
    const input = {
      commandId: randomUUID(),
      contactId: "customer",
      leadId: "lead-a",
      text: "I will help you with these documents.",
    };
    await expect(service.sendAdvisor(actor, input)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_TEMPLATE_REQUIRED",
    });
    await incoming(actor);
    await workspace.appendMessage(actor, {
      id: randomUUID(),
      contactId: "customer",
      text: "Conversation assigned to advisor",
      direction: "note",
      sender: "Advisor",
      at: now.toISOString(),
    });
    expect((await service.sendAdvisor(actor, input)).status).toBe("SENT");
    await service.sendAdvisor(actor, input);
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    await expect(
      service.sendAdvisor(actor, { ...input, text: "Changed command" }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_COMMAND_CONFLICT" });
    await expect(
      service.sendAdvisor(actor, {
        ...input,
        commandId: randomUUID(),
        templateId: "template",
      }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_TEMPLATE_TEXT_MISMATCH" });
  });
  it("sends a private library file with real bytes and immutable history metadata exactly once", async () => {
    const actor = await fixture();
    await activate(actor);
    await incoming(actor);
    const f = documentRuntime();
    const first = await f.service.sendAdvisor(actor, f.input);
    expect(first.status).toBe("SENT");
    expect(await f.service.sendAdvisor(actor, f.input)).toEqual(first);
    expect(f.sender.sendDocument).toHaveBeenCalledTimes(1);
    expect(f.sender.sendDocument).toHaveBeenCalledWith({
      accountId: "whap-account",
      recipient: "919999999999",
      caption: "",
      fileName: f.document.fileName,
      mimeType: f.document.mimeType,
      bytes: f.bytes,
    });
    expect(f.sender.sendText).not.toHaveBeenCalled();
    expect(f.library.loadForSendInScope).toHaveBeenCalledTimes(2);
    expect(f.library.loadForSendInScope).toHaveBeenLastCalledWith(
      actor,
      expect.objectContaining({ workspaceId: actor.workspaceId }),
      { libraryDocumentId: f.document.id, campaignId: "campaign-a", ai: false },
    );
    const saved = await admin.query<{
      payload: LoanWorkspaceData["messages"][number];
    }>("SELECT payload FROM loan.messages WHERE workspace_id=$1 AND id=$2", [
      actor.workspaceId,
      first.messageId,
    ]);
    expect(saved.rows[0]!.payload).toMatchObject({
      text: f.document.fileName,
      direction: "outbound",
      sender: "Advisor",
      documentAttachment: {
        libraryDocumentId: f.document.id,
        fileName: f.document.fileName,
        mimeType: f.document.mimeType,
        byteSize: f.bytes.byteLength,
      },
    });
    for (const changed of [
      { ...f.input, text: "different" },
      { ...f.input, libraryDocumentId: randomUUID() },
    ])
      await expect(f.service.sendAdvisor(actor, changed)).rejects.toMatchObject(
        { code: "LOAN_OUTBOUND_COMMAND_CONFLICT" },
      );
  });

  it("cancels a prepared document if library approval or content changes before the provider attempt", async () => {
    for (const mode of ["revoked", "changed"] as const) {
      const actor = await fixture();
      await activate(actor);
      await incoming(actor);
      const f = documentRuntime();
      f.library.loadForSendInScope.mockImplementationOnce(async () => ({
        document: f.document,
        bytes: f.bytes,
      }));
      if (mode === "revoked")
        f.library.loadForSendInScope.mockRejectedValueOnce(
          Object.assign(new Error("Approval revoked"), {
            code: "LOAN_LIBRARY_NOT_APPROVED",
          }),
        );
      else
        f.library.loadForSendInScope.mockResolvedValueOnce({
          document: { ...f.document, sha256: "f".repeat(64) },
          bytes: f.bytes,
        });
      expect(await f.service.sendAdvisor(actor, f.input)).toMatchObject({
        status: "CANCELLED",
        reason:
          mode === "revoked"
            ? "LOAN_LIBRARY_NOT_APPROVED"
            : "LOAN_OUTBOUND_SOURCE_CHANGED",
      });
      expect(f.sender.sendDocument).not.toHaveBeenCalled();
      expect(
        (
          await admin.query(
            "SELECT 1 FROM loan.messages WHERE workspace_id=$1 AND direction='outbound'",
            [actor.workspaceId],
          )
        ).rows,
      ).toHaveLength(0);
    }
  });

  it("keeps uncertain document delivery UNKNOWN without resend and reconciles its attachment metadata", async () => {
    const actor = await fixture();
    await activate(actor);
    await incoming(actor);
    const f = documentRuntime(async () => {
      throw new Error("Ambiguous timeout");
    });
    expect((await f.service.sendAdvisor(actor, f.input)).status).toBe(
      "UNKNOWN",
    );
    expect((await f.service.sendAdvisor(actor, f.input)).status).toBe(
      "UNKNOWN",
    );
    expect(f.sender.sendDocument).toHaveBeenCalledTimes(1);
    expect(
      (
        await admin.query(
          "SELECT 1 FROM loan.messages WHERE workspace_id=$1 AND direction='outbound'",
          [actor.workspaceId],
        )
      ).rows,
    ).toHaveLength(0);
    const reconciled = await f.service.reconcile(actor, {
      commandId: f.input.commandId,
      reconciliationId: randomUUID(),
      outcome: "CONFIRMED_SENT",
      providerMessageId: "wamid.document.confirmed",
      reason: "Verified the downloadable document in Whap",
    });
    expect(reconciled.status).toBe("SENT");
    const stored = await admin.query<{
      payload: LoanWorkspaceData["messages"][number];
    }>("SELECT payload FROM loan.messages WHERE workspace_id=$1 AND id=$2", [
      actor.workspaceId,
      reconciled.messageId,
    ]);
    expect(stored.rows[0]!.payload.documentAttachment?.libraryDocumentId).toBe(
      f.document.id,
    );
    expect(f.sender.sendDocument).toHaveBeenCalledTimes(1);
  });

  it("applies the advisor conversation window and active lead fences to document sends", async () => {
    const actor = await fixture();
    await activate(actor);
    const f = documentRuntime();
    await expect(f.service.sendAdvisor(actor, f.input)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_TEMPLATE_REQUIRED",
    });
    await incoming(actor);
    await expect(
      f.service.sendAdvisor(actor, { ...f.input, templateId: "template" }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_INVALID_COMMAND" });
    await expect(
      f.service.sendAdvisor(actor, { ...f.input, text: "x".repeat(1025) }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_INVALID_COMMAND" });
    await activate(actor, "campaign-b", "1");
    await expect(f.service.sendAdvisor(actor, f.input)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_STALE_BINDING",
    });
    expect(f.sender.sendDocument).not.toHaveBeenCalled();
  });
  it("blocks opt-out, closed lead, stale binding and cross-workspace status reads", async () => {
    const actor = await fixture();
    await activate(actor);
    const { service, sender } = runtime();
    const request = followUp();
    await expect(
      service.sendFollowUp(actor, { ...request, bindingVersion: "2" }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_STALE_BINDING" });
    await admin.query(
      "UPDATE loan.contacts SET payload=jsonb_set(payload,'{consent}','\"Opted out\"'::jsonb) WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await expect(service.sendFollowUp(actor, request)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_CONSENT_REQUIRED",
    });
    await admin.query(
      "UPDATE loan.contacts SET payload=jsonb_set(payload,'{consent}','\"Opted in\"'::jsonb) WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await admin.query(
      "UPDATE loan.applications SET payload=jsonb_set(payload,'{stage}','\"Closed\"'::jsonb) WHERE workspace_id=$1 AND id='lead-a'",
      [actor.workspaceId],
    );
    await expect(service.sendFollowUp(actor, request)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_LEAD_CLOSED",
    });
    expect(sender.sendText).not.toHaveBeenCalled();
    const other = await fixture();
    await expect(service.get(other, request.commandId)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_NOT_FOUND",
    });
  });
  it("sends no-response follow-ups, then rejects a later inbound and enforces the contact cap", async () => {
    const actor = await fixture();
    await activate(actor);
    const { service, sender } = runtime();
    expect((await service.sendFollowUp(actor, followUp())).status).toBe("SENT");
    expect((await service.sendFollowUp(actor, followUp())).status).toBe("SENT");
    await expect(service.sendFollowUp(actor, followUp())).rejects.toMatchObject(
      { code: "LOAN_OUTBOUND_RATE_LIMIT" },
    );
    expect(sender.sendText).toHaveBeenCalledTimes(2);
    await incoming(actor);
    await expect(service.sendFollowUp(actor, followUp())).rejects.toMatchObject(
      { code: "LOAN_OUTBOUND_REPLIED" },
    );
  });
  it("fences edited stage, configuration and takeover before follow-up sending", async () => {
    const actor = await fixture();
    await activate(actor);
    const { service, sender } = runtime();
    const request = followUp();
    await expect(
      service.sendFollowUp(actor, { ...request, stage: "Interested" }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_STAGE_CHANGED" });
    await expect(
      service.sendFollowUp(actor, {
        ...request,
        followUpConfigHash: "changed",
      }),
    ).rejects.toMatchObject({ code: "LOAN_OUTBOUND_FOLLOW_UP_CHANGED" });
    await workspace.appendMessage(actor, {
      id: randomUUID(),
      contactId: "customer",
      text: "Conversation assigned to advisor",
      direction: "note",
      sender: "Advisor",
      at: now.toISOString(),
    });
    await expect(service.sendFollowUp(actor, request)).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_HUMAN_TAKEOVER",
    });
    expect(sender.sendText).not.toHaveBeenCalled();
  });
});

describe("cloud outbound routing and delivery fences", () => {
  const cloudAccount = `meta:${randomUUID()}`;
  function cloudRuntime(
    send: NonNullable<LoanResponseSender["sendTemplate"]> = async () => ({
      providerMessageId: `wamid.cloud.${randomUUID()}`,
    }),
  ) {
    const sender = { sendText: vi.fn(), sendTemplate: vi.fn(send) };
    const routing = { accountForCampaign: vi.fn(async () => cloudAccount) };
    const service = new PostgresLoanOutboundService(
      uow,
      whatsapp,
      sender,
      "whap-account",
      clock,
      undefined,
      routing,
    );
    return { service, sender, routing };
  }
  it("sends the selected cloud template and variables, keeping launch delivery Pending until a provider receipt", async () => {
    const actor = await fixture();
    const { service, sender } = cloudRuntime();
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    const sent = await launchAndProcess(service, actor, input);
    expect(sent.results[0]).toMatchObject({ status: "SENT" });
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(sender.sendTemplate).toHaveBeenCalledExactlyOnceWith({
      accountId: cloudAccount,
      recipient: "919999999999",
      template: {
        id: "template",
        name: "simulator_test",
        language: "English",
        category: "Utility",
        status: "Approved",
        body: "Hello {{name}}, may I help with your {{loan_type}}?",
      },
      variables: {
        name: "Rahul Test",
        loan_type: "Home loan",
        "BODY:name": "Rahul Test",
        "BODY:loan_type": "Home loan",
      },
    });
    expect(
      (await workspace.load(actor)).data.campaigns[0]?.leads[0]?.delivery,
    ).toBe("Pending");
    const transcript = await admin.query<{
      payload: LoanWorkspaceData["messages"][number];
    }>("SELECT payload FROM loan.messages WHERE workspace_id=$1", [
      actor.workspaceId,
    ]);
    expect(transcript.rows[0]!.payload).toMatchObject({
      channel: "whatsapp-cloud",
      deliveryStatus: "sent",
    });
    const inbox = new PostgresLoanCloudInbox(uow);
    await inbox.receipts(actor, [
      {
        accountId: cloudAccount,
        providerMessageId: sent.results[0]!.providerMessageId!,
        status: "delivered",
        occurredAt: now.toISOString(),
      },
    ]);
    await inbox.applyReceipts(actor);
    expect(
      (await workspace.load(actor)).data.campaigns[0]?.leads[0]?.delivery,
    ).toBe("Delivered");
    await service.launch(actor, input);
    expect(sender.sendTemplate).toHaveBeenCalledTimes(1);
  });
  it("cancels a prepared Whap command instead of rerouting it when the second guard resolves cloud", async () => {
    const actor = await fixture();
    await activate(actor);
    const { service, sender, routing } = cloudRuntime();
    routing.accountForCampaign.mockResolvedValueOnce("whap-account");
    const input = followUp();
    expect(await service.sendFollowUp(actor, input)).toMatchObject({
      status: "CANCELLED",
      reason: "LOAN_OUTBOUND_SOURCE_CHANGED",
    });
    expect(routing.accountForCampaign).toHaveBeenCalledTimes(2);
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(sender.sendTemplate).not.toHaveBeenCalled();
    const stored = await admin.query<{ account_id: string; status: string }>(
      "SELECT account_id,status FROM loan.outbound_commands WHERE workspace_id=$1 AND command_id=$2",
      [actor.workspaceId, input.commandId],
    );
    expect(stored.rows[0]).toEqual({
      account_id: "whap-account",
      status: "CANCELLED",
    });
    expect(
      (
        await admin.query("SELECT 1 FROM loan.messages WHERE workspace_id=$1", [
          actor.workspaceId,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it("resolves rich templates from the active lead and actual assigned advisor", async () => {
    const actor = await fixture();
    const snapshot = await workspace.load(actor);
    snapshot.data.templates[0] = {
      ...snapshot.data.templates[0]!,
      body: "Hi {{1}}, your requested amount is {{2}}.",
      header: { format: "TEXT", text: "Your advisor: {{1}}" },
      buttons: [
        { type: "URL", text: "Details", url: "https://example.test/{{1}}" },
      ],
      variableMappings: [
        {
          component: "BODY",
          parameter: "1",
          source: "contact.name",
          sample: "Review customer",
        },
        {
          component: "BODY",
          parameter: "2",
          source: "application.amount",
          sample: "999999",
        },
        {
          component: "HEADER",
          parameter: "1",
          source: "advisor.name",
          sample: "Review advisor",
        },
        {
          component: "BUTTON",
          buttonIndex: 0,
          parameter: "1",
          source: "literal",
          sample: "review",
          value: "live offer",
        },
      ],
    };
    await workspace.save(actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
    await admin.query(
      "INSERT INTO loan.staff_lead_assignments(workspace_id,lead_id,principal_id,assigned_by_principal_id) VALUES($1,'lead-a',$2,$2)",
      [actor.workspaceId, principal],
    );
    const { service, sender } = cloudRuntime();
    const result = await launchAndProcess(service, actor, {
      commandId: randomUUID(),
      campaignId: "campaign-a",
    });
    expect(result.results[0]!.status).toBe("SENT");
    const [delivery] = sender.sendTemplate.mock.calls[0]!;
    expect(delivery.variables).toEqual(
      expect.objectContaining({
        "BODY:1": "Rahul Test",
        "BODY:2": "100",
        "HEADER:1": "Outbound test",
        "BUTTON:0:1": "live offer",
      }),
    );
    const messages = await workspace.listMessages(actor, {
      contactId: "customer",
      limit: "20",
    });
    expect(messages.messages[0]!.text).toBe(
      "Hi Rahul Test, your requested amount is 100.",
    );
  });
  it("blocks missing mapped values and media setup before creating a launch or send intent", async () => {
    const actor = await fixture();
    const snapshot = await workspace.load(actor);
    snapshot.data.templates[0] = {
      ...snapshot.data.templates[0]!,
      body: "Hello {{1}}",
      variableMappings: [
        {
          component: "BODY",
          parameter: "1",
          source: "advisor.name",
          sample: "Review advisor",
        },
      ],
    };
    await workspace.save(actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
    const { service, sender } = cloudRuntime();
    await expect(
      service.launch(actor, {
        commandId: randomUUID(),
        campaignId: "campaign-a",
      }),
    ).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_TEMPLATE_VARIABLE_MISSING",
    });
    const next = await workspace.load(actor);
    next.data.templates[0] = {
      ...next.data.templates[0]!,
      body: "Static text",
      header: { format: "IMAGE", exampleHandle: "review" },
      variableMappings: [],
    };
    await workspace.save(actor, {
      expectedRevision: next.revision,
      data: next.data,
    });
    await expect(
      service.launch(actor, {
        commandId: randomUUID(),
        campaignId: "campaign-a",
      }),
    ).rejects.toMatchObject({
      code: "LOAN_OUTBOUND_TEMPLATE_DELIVERY_NOT_READY",
    });
    expect(sender.sendTemplate).not.toHaveBeenCalled();
    expect(
      (
        await admin.query(
          "SELECT 1 FROM loan.outbound_commands WHERE workspace_id=$1 UNION ALL SELECT 1 FROM loan.outbound_launches WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toHaveLength(0);
  });
  it("records a definite transport preflight refusal as CANCELLED without a transcript or retry", async () => {
    const actor = await fixture();
    const { service, sender } = cloudRuntime(async () => {
      throw cloudRoutingFailure("WHATSAPP_TEMPLATE_DEFINITION_MISMATCH");
    });
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    const sent = await launchAndProcess(service, actor, input);
    expect(sent.results[0]).toMatchObject({
      status: "CANCELLED",
      reason: "WHATSAPP_TEMPLATE_DEFINITION_MISMATCH",
    });
    await service.launch(actor, input);
    expect(sender.sendTemplate).toHaveBeenCalledTimes(1);
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(
      (
        await admin.query("SELECT 1 FROM loan.messages WHERE workspace_id=$1", [
          actor.workspaceId,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it("keeps ambiguous cloud network failures UNKNOWN and never automatically retries them", async () => {
    const actor = await fixture();
    const { service, sender } = cloudRuntime(async () => {
      throw new Error("Connection lost after request");
    });
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    const sent = await launchAndProcess(service, actor, input);
    expect(sent.results[0]).toMatchObject({
      status: "UNKNOWN",
      reason: "DELIVERY_UNKNOWN",
    });
    await service.launch(actor, input);
    expect(sender.sendTemplate).toHaveBeenCalledTimes(1);
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(
      (
        await admin.query("SELECT 1 FROM loan.messages WHERE workspace_id=$1", [
          actor.workspaceId,
        ])
      ).rows,
    ).toHaveLength(0);
  });
});

async function fixture(secondRecipient = false): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Operational outbound test')",
    [id, `outbound-${id}`],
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
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts: [
      {
        id: "customer",
        name: "Rahul Test",
        phone: "+91 99999 99999",
        city: "Pune",
        language: "English",
        group: "Test",
        consent: "Opted in",
        owner: "Advisor",
      },
    ],
    agents: [
      {
        id: "agent",
        name: "Test agent",
        role: "Loan support",
        initials: "TA",
        active: true,
        languages: ["English"],
        handoff: "Advisor",
        configuration: {
          fileName: "agent.json",
          importedAt: now.toISOString(),
          revision: 1,
          document: {
            id: "graph",
            title: "Local simulator",
            ai_name: "Assistant",
            type: "whatsapp",
            lang: "en",
            version: 1,
            advanced_settings: { advanced_prompt: "Ask about the loan." },
            flow: {
              id: "flow",
              version: 1,
              variables: [],
              functions: [],
              nodes: [
                {
                  id: "start",
                  type: "segment",
                  data: {
                    step: 0,
                    type: "start",
                    segment_type: "speak_action",
                    title: "Help",
                    prompt: "Ask how to help.",
                    outcomes: ["Complete"],
                  },
                },
                {
                  id: "end",
                  type: "end",
                  data: {
                    step: 1,
                    type: "end",
                    segment_type: "end",
                    title: "Finish",
                    prompt: "Finish the conversation.",
                    outcomes: [],
                  },
                },
              ],
              edges: [
                {
                  id: "complete",
                  source: "start",
                  target: "end",
                  sourceHandle: "Complete",
                },
              ],
            },
          },
        },
      },
    ],
    templates: [
      {
        id: "template",
        name: "simulator_test",
        language: "English",
        category: "Utility",
        status: "Approved",
        body: "Hello {{name}}, may I help with your {{loan_type}}?",
      },
    ],
    funnels: [
      {
        id: "funnel",
        name: "Test",
        product: "Home loan",
        stages: ["New enquiry", "Interested", "Documents pending"],
        followUps: { "New enquiry": followUpConfig },
      },
    ],
    applications: ["a", "b"].map((k) => ({
      id: `lead-${k}`,
      contactId: "customer",
      product: "Home loan",
      amount: 100,
      stage: "New enquiry",
      stageEnteredAt: now.toISOString(),
      lender: "Test",
      documents: [],
    })),
    campaigns: ["a", "b"].map((k) => ({
      id: `campaign-${k}`,
      name: `Campaign ${k}`,
      product: "Home loan",
      objective: "Test",
      status: "Draft",
      agentId: "agent",
      owner: "Advisor",
      audience: "Test",
      leads: [
        {
          contactId: "customer",
          applicationId: `lead-${k}`,
          delivery: "Pending",
          replied: false,
        },
      ],
      documentIds: [],
      funnelId: "funnel",
      templateId: "template",
      schedule: "Now",
      createdAt: now.toISOString(),
    })),
  };
  if (secondRecipient) {
    data.contacts.push({
      ...data.contacts[0]!,
      id: "customer-2",
      phone: "+91 99999 99998",
    });
    data.applications.push({
      ...data.applications[0]!,
      id: "lead-2",
      contactId: "customer-2",
    });
    data.campaigns[0]!.leads.push({
      contactId: "customer-2",
      applicationId: "lead-2",
      delivery: "Pending",
      replied: false,
    });
  }
  await workspace.save(actor, { expectedRevision: 0, data });
  return actor;
}
