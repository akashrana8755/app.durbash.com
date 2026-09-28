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
import { loanFollowUpConfigHash, type SendLoanFollowUp } from "./contracts.js";
import type { LibraryFile } from "../loan-library/contracts.js";
import { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import { cloudRoutingFailure } from "../loan-whatsapp-cloud/routing.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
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
  await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
    principal,
  ]);
  await admin.end();
});
function runtime(
  send = async () => ({ providerMessageId: `wamid.${randomUUID()}` }),
) {
  const sender = { sendText: vi.fn(send) };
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
    const first = await service.launch(actor, input);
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
  it("attributes launch messages and quotes to their original campaign for context", async () => {
    const actor = await fixture();
    const { service } = runtime();
    const sent = await service.launch(actor, {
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
    const first = await service.launch(actor, launch);
    const command = first.results[0]!;
    expect(command.status).toBe("UNKNOWN");
    await service.launch(actor, launch);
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
    send = async () => ({ providerMessageId: `wamid.cloud.${randomUUID()}` }),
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
    const sent = await service.launch(actor, input);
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
      variables: { name: "Rahul Test", loan_type: "Home loan" },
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
  it("records a definite transport preflight refusal as CANCELLED without a transcript or retry", async () => {
    const actor = await fixture();
    const { service, sender } = cloudRuntime(async () => {
      throw cloudRoutingFailure("WHATSAPP_TEMPLATE_DEFINITION_MISMATCH");
    });
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    const sent = await service.launch(actor, input);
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
    const sent = await service.launch(actor, input);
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

async function fixture(): Promise<ActorContext> {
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
  await workspace.save(actor, { expectedRevision: 0, data });
  return actor;
}
