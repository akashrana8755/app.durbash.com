import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { PostgresLoanContextService } from "../composition/postgres-loan-context-service.js";
import { PostgresLoanResponseService } from "../composition/postgres-loan-response-service.js";
import { PostgresLoanLibraryService } from "../composition/postgres-loan-library-service.js";
import type { LoanPrivateFileStore } from "../loan-documents/contracts.js";
import { PostgresLoanToolService } from "../composition/postgres-loan-tool-service.js";
import { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import { providerThrottled } from "../composition/postgres-loan-provider-budget.js";
import { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import { LoanJobWorker } from "../loan-server/job-worker.js";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import { createLoanApplication } from "../loan-server/application.js";
import { loadLocalLoanWhatsappServerConfig } from "../loan-whatsapp/local-server-config.js";
import { createWhapAdapter } from "../loan-whatsapp/whap-adapter.js";
import type {
  LoanContextPackage,
  LoanContextIdentity,
} from "../loan-context/types.js";
import type {
  LoanResponseModel,
  LoanResponseSender,
  LoanResponseTools,
} from "./contracts.js";
import type { LoanTurnOutput } from "../loan-tools/contracts.js";
import {
  createLoanTelemetry,
  loanTraceId,
} from "../loan-observability/telemetry.js";
import type { LoanTelemetryEvent } from "../loan-observability/contracts.js";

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
let context: PostgresLoanContextService;
const clock = { now: () => new Date() };
const ids = { next: () => randomUUID() };
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','response-test',$1::text,'Response test')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "loan-response-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  await database.assertRuntimeRole("durbash_app");
  uow = new PostgresTenantUnitOfWork(database);
  workspace = new PostgresLoanWorkspaceService(uow);
  whatsapp = new PostgresLoanWhatsappService(uow);
  context = new PostgresLoanContextService(
    uow,
    {
      search: async () => ({
        status: "EMPTY",
        matches: [],
        sourceFingerprint: "empty",
      }),
    },
    clock,
    ids,
    { enableTools: true },
  );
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
function output(context: LoanContextPackage): LoanTurnOutput {
  return {
    intent: {
      primary: "loan_enquiry",
      secondary: [],
      confidence: 0.8,
      evidenceMessageIds: [context.identity.inboundMessageId],
    },
    sentiment: {
      label: "NEUTRAL",
      confidence: 0.9,
      evidenceMessageIds: [context.identity.inboundMessageId],
    },
    replyDraft: {
      text: "Which loan amount do you need?",
      language: "en",
      evidenceRefs: [context.identity.inboundMessageId],
    },
    proposedActions: [],
  };
}
function runtime(
  options: {
    model?: LoanResponseModel;
    tools?: LoanResponseTools;
    sender?: LoanResponseSender;
  } = {},
) {
  const model = {
    generate: vi.fn(
      async (...args: Parameters<LoanResponseModel["generate"]>) =>
        options.model ? options.model.generate(...args) : output(args[0]),
    ),
  };
  const tools = {
    execute: vi.fn(async (...args: Parameters<LoanResponseTools["execute"]>) =>
      options.tools
        ? options.tools.execute(...args)
        : {
            results: [],
            workspaceRevision: args[1].sources.workspaceRevision,
            summaryVersion: args[1].sources.summaryVersion,
            suppressReply: false,
          },
    ),
  };
  const sender = {
    ...(options.sender?.beforeDispatch
      ? {
          beforeDispatch: (
            input: Parameters<
              NonNullable<LoanResponseSender["beforeDispatch"]>
            >[0],
          ) => options.sender!.beforeDispatch!(input),
        }
      : {}),
    sendText: vi.fn(
      async (...args: Parameters<LoanResponseSender["sendText"]>) =>
        options.sender
          ? options.sender.sendText(...args)
          : { providerMessageId: randomUUID() },
    ),
  };
  return {
    service: new PostgresLoanResponseService(
      uow,
      context,
      tools,
      model,
      sender,
      clock,
      ids,
    ),
    model,
    tools,
    sender,
  };
}
async function incoming(
  actor: ActorContext,
  text = "I need a home loan",
): Promise<LoanContextIdentity> {
  const providerMessageId = randomUUID();
  const row = await whatsapp.admit(actor, {
    accountId: "whap-account",
    providerMessageId,
    sender: "919999999999",
    text,
    occurredAt: new Date().toISOString(),
    payloadHash: createHash("sha256").update(providerMessageId).digest("hex"),
  });
  return row.identity!;
}
async function active() {
  const actor = await fixture();
  await whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "customer",
    campaignId: "campaign-a",
    leadId: "lead-a",
    expectedBindingVersion: "0",
  });
  return actor;
}

async function documentRuntime(
  options: {
    approved?: boolean;
    linked?: boolean;
    failSend?: boolean;
    revokeBeforeSend?: boolean;
  } = {},
) {
  const actor = {
    ...(await active()),
    authenticationMethod: "API_KEY" as const,
  };
  const content = Buffer.from(
    "Fictional home-loan checklist: discuss documents with your advisor.",
  );
  const saved = new Map<string, Uint8Array>();
  const store: LoanPrivateFileStore = {
    async put(workspaceId, fileId, bytes) {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const key = `${fileId}-${sha256}.bin`;
      saved.set(`${workspaceId}/${key}`, bytes);
      return { key, sha256, byteSize: bytes.byteLength };
    },
    async read(workspaceId, key) {
      const bytes = saved.get(`${workspaceId}/${key}`);
      if (!bytes) throw new Error("Missing test file");
      return bytes;
    },
  };
  const library = new PostgresLoanLibraryService(uow, store, clock);
  const { document } = await library.upload(actor, {
    commandId: randomUUID(),
    name: "Home-loan checklist",
    product: "Home loan",
    purpose: "Customer handout",
    fileName: "checklist.txt",
    mimeType: "text/plain",
    contentBase64: content.toString("base64"),
  });
  if (options.approved !== false)
    await library.approve(actor, document.id, {
      approvedForCustomerSharing: true,
      expectedSha256: document.sha256,
    });
  if (options.linked !== false) {
    const snapshot = await workspace.load(actor);
    snapshot.data.campaigns
      .find((entry) => entry.id === "campaign-a")!
      .documentIds.push(document.id);
    await workspace.save(actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
  }
  const identity = await incoming(
    actor,
    "Please send the home-loan checklist document.",
  );
  const model = {
    generate: vi.fn(async (context: LoanContextPackage) => ({
      ...output(context),
      proposedActions: [
        {
          id: "send-checklist",
          tool: "send_document",
          arguments: {
            libraryDocumentId: document.id,
            caption: "Here is the checklist you requested.",
          },
          evidenceMessageIds: [identity.inboundMessageId],
          evidenceAttachmentIds: [],
        },
      ],
    })),
  };
  const realTools = new PostgresLoanToolService(uow, clock, ids);
  const tools: LoanResponseTools = {
    async execute(...args) {
      const result = await realTools.execute(...args);
      if (options.revokeBeforeSend && result.documentToSend)
        await library.approve(actor, document.id, {
          approvedForCustomerSharing: false,
          expectedSha256: document.sha256,
        });
      return result;
    },
  };
  const sender = {
    sendText: vi.fn(async () => ({ providerMessageId: randomUUID() })),
    sendDocument: vi.fn(async () => {
      if (options.failSend)
        throw new Error("Simulated uncertain document send");
      return { providerMessageId: randomUUID() };
    }),
  };
  const service = new PostgresLoanResponseService(
    uow,
    context,
    tools,
    model,
    sender,
    clock,
    ids,
    undefined,
    library,
  );
  return { actor, identity, model, sender, service, document, content };
}

describe("AI library document delivery", () => {
  it("sends one campaign-approved file with its caption and safely replays the completed turn", async () => {
    const r = await documentRuntime();
    const built = await context.build(r.actor, r.identity);
    expect(built.trace.availableDocumentIds).toContain(r.document.id);
    expect(JSON.stringify(built.llmRequest)).not.toContain(
      r.content.toString("base64"),
    );
    expect((await r.service.build(r.actor, r.identity)).responseStatus).toBe(
      "SENT",
    );
    expect((await r.service.build(r.actor, r.identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.sender.sendDocument).toHaveBeenCalledTimes(1);
    expect(r.sender.sendDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        caption: "Here is the checklist you requested.",
        fileName: "checklist.txt",
        bytes: r.content,
      }),
    );
    expect(r.sender.sendText).not.toHaveBeenCalled();
    expect(r.model.generate).toHaveBeenCalledTimes(1);
    const messages = await admin.query<{
      payload: { documentAttachment: unknown };
    }>(
      "SELECT payload FROM loan.messages WHERE workspace_id=$1 AND payload->>'direction'='outbound'",
      [r.actor.workspaceId],
    );
    expect(messages.rows).toHaveLength(1);
    expect(messages.rows[0]!.payload.documentAttachment).toMatchObject({
      libraryDocumentId: r.document.id,
      fileName: "checklist.txt",
    });
  });
  it.each([{ approved: false }, { linked: false }])(
    "rejects files unavailable to this campaign: %j",
    async (options) => {
      const r = await documentRuntime(options);
      expect(
        (await context.build(r.actor, r.identity)).trace.availableDocumentIds,
      ).not.toContain(r.document.id);
      expect((await r.service.build(r.actor, r.identity)).responseStatus).toBe(
        "SUPPRESSED",
      );
      expect(r.sender.sendDocument).not.toHaveBeenCalled();
      expect(r.sender.sendText).not.toHaveBeenCalled();
    },
  );
  it("rechecks revoked sharing approval before the provider attempt", async () => {
    const r = await documentRuntime({ revokeBeforeSend: true });
    expect((await r.service.build(r.actor, r.identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    expect(r.sender.sendDocument).not.toHaveBeenCalled();
  });
  it("never retries an ambiguous file delivery", async () => {
    const r = await documentRuntime({ failSend: true });
    expect((await r.service.build(r.actor, r.identity)).responseStatus).toBe(
      "UNKNOWN",
    );
    expect((await r.service.build(r.actor, r.identity)).responseStatus).toBe(
      "UNKNOWN",
    );
    expect(r.sender.sendDocument).toHaveBeenCalledTimes(1);
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });
});

describe("durable loan response runtime", () => {
  it("correlates real context, RAG, tool and send stages without making telemetry persistence part of delivery", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const events: LoanTelemetryEvent[] = [];
    const telemetry = createLoanTelemetry({
      serviceRole: "messaging-worker",
      sink: {
        record(event) {
          events.push(event);
          throw new Error("telemetry database unavailable");
        },
        observeProviderCall() {},
        async flush() {},
      },
    });
    const observedContext = new PostgresLoanContextService(
      uow,
      {
        search: async () => ({
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "empty",
        }),
      },
      clock,
      ids,
      { enableTools: true },
      telemetry,
    );
    const tools = new PostgresLoanToolService(
      uow,
      clock,
      ids,
      undefined,
      telemetry,
    );
    const sendText = vi.fn(async () => ({ providerMessageId: randomUUID() }));
    const service = new PostgresLoanResponseService(
      uow,
      observedContext,
      tools,
      { generate: async (current) => output(current) },
      { sendText },
      clock,
      ids,
      undefined,
      undefined,
      telemetry,
    );
    const result = await service.build(actor, identity);
    expect(result.responseStatus).toBe("SENT");
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(new Set(events.map((event) => event.stage))).toEqual(
      new Set(["context", "rag", "llm", "tools", "send", "delivery"]),
    );
    expect(
      events.every(
        (event) => event.correlation.traceId === loanTraceId(actor.traceId),
      ),
    ).toBe(true);
    expect(
      events.every(
        (event) =>
          event.correlation.turnId === result.turnId &&
          event.correlation.contactId === "customer",
      ),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain("home loan");
    expect(events.filter((event) => event.stage === "delivery")).toMatchObject([
      { outcome: "succeeded" },
    ]);
  });

  it("runs four customer pipelines concurrently with isolated CRM, summaries and ordered messages", async () => {
    const actor = await fixture();
    const snapshot = await workspace.load(actor);
    const baseContact = snapshot.data.contacts[0]!;
    const baseLead = snapshot.data.applications[0]!;
    const baseCampaign = snapshot.data.campaigns[0]!;
    const customers = Array.from({ length: 4 }, (_, index) => ({
      id: `parallel-customer-${index}`,
      leadId: `parallel-lead-${index}`,
      phone: `91900000000${index}`,
      city: `City ${index}`,
      index,
    }));
    snapshot.data.contacts = customers.map((customer) => ({
      ...baseContact,
      id: customer.id,
      phone: customer.phone,
      name: customer.id,
    }));
    snapshot.data.applications = customers.map((customer) => ({
      ...baseLead,
      id: customer.leadId,
      contactId: customer.id,
    }));
    snapshot.data.campaigns = [
      {
        ...baseCampaign,
        leads: customers.map((customer) => ({
          contactId: customer.id,
          applicationId: customer.leadId,
          delivery: "Pending",
          replied: false,
        })),
      },
    ];
    await workspace.save(actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
    for (const customer of customers)
      await whatsapp.activate(actor, {
        activationId: randomUUID(),
        contactId: customer.id,
        campaignId: baseCampaign.id,
        leadId: customer.leadId,
        expectedBindingVersion: "0",
      });
    const messages: VerifiedWhatsappMessage[] = customers.map((customer) => {
      const providerMessageId = randomUUID();
      return {
        accountId: "whap-account",
        providerMessageId,
        sender: customer.phone,
        text: `turn1 city=${customer.city}; amount=${1_000_000 + customer.index * 1000}`,
        occurredAt: new Date().toISOString(),
        payloadHash: createHash("sha256")
          .update(providerMessageId)
          .digest("hex"),
      };
    });
    for (const turn of [2, 3]) {
      const providerMessageId = randomUUID();
      messages.push({
        ...messages[0]!,
        providerMessageId,
        text: `turn${turn} city=City 0; amount=${1_000_000 + turn * 10}`,
        payloadHash: createHash("sha256")
          .update(providerMessageId)
          .digest("hex"),
      });
    }
    const queue = new PostgresLoanCloudInbox(uow, {
      retryBaseMs: 100,
      retryMaxMs: 1000,
      random: () => 0,
    });
    await queue.enqueue(actor, messages);
    const enteredContacts = new Set<string>();
    const roundOrder = new Map<string, string[]>();
    const sent: { recipient: string; text: string }[] = [];
    let ready!: () => void;
    let release!: () => void;
    let delivered!: () => void;
    const allReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const allDelivered = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const response = new PostgresLoanResponseService(
      uow,
      context,
      new PostgresLoanToolService(uow, clock, ids),
      {
        async generate(c, continuation) {
          const body = JSON.parse(
            c.llmRequest.messages.find((message) => message.role === "user")!
              .content,
          ) as { currentInput: { text: string } };
          const text = body.currentInput.text;
          const turn = /^turn(\d+)/u.exec(text)![1]!;
          const city = /city=([^;]+)/u.exec(text)![1]!;
          const amount = Number(/amount=(\d+)/u.exec(text)![1]);
          const rounds = roundOrder.get(c.identity.contactId) ?? [];
          rounds.push(`${turn}:${continuation ? 2 : 1}`);
          roundOrder.set(c.identity.contactId, rounds);
          if (!continuation && !enteredContacts.has(c.identity.contactId)) {
            enteredContacts.add(c.identity.contactId);
            if (enteredContacts.size === 4) ready();
            await gate;
          }
          const evidenceMessageIds = [...c.trace.includedMessageIds];
          return {
            ...output(c),
            replyDraft: {
              text: `${c.identity.contactId}:turn${turn}:${amount}`,
              language: "en",
              evidenceRefs: [c.identity.inboundMessageId],
            },
            proposedActions: continuation
              ? []
              : [
                  {
                    id: "city",
                    tool: "update_contact_details",
                    arguments: { fields: { city } },
                    evidenceMessageIds: [c.identity.inboundMessageId],
                    evidenceAttachmentIds: [],
                  },
                  {
                    id: "amount",
                    tool: "update_lead_details",
                    arguments: { fields: { amount } },
                    evidenceMessageIds: [c.identity.inboundMessageId],
                    evidenceAttachmentIds: [],
                  },
                  {
                    id: "summary",
                    tool: "save_conversation_summary",
                    arguments: {
                      throughPosition: c.identity.admittedThroughPosition,
                      segments: [
                        {
                          scope: "LEAD",
                          text: `${c.identity.contactId} lives in ${city} and requests ${amount}.`,
                          evidenceMessageIds,
                        },
                      ],
                    },
                    evidenceMessageIds,
                    evidenceAttachmentIds: [],
                  },
                ],
          };
        },
      },
      {
        async sendText(input) {
          sent.push({ recipient: input.recipient, text: input.text });
          if (sent.length === 6) delivered();
          return { providerMessageId: randomUUID() };
        },
      },
      clock,
      ids,
    );
    const handler = new LoanWhatsappIncomingHandler(
      whatsapp,
      response,
      async (_accountId, nextRequest, nextTrace) => ({
        ...actor,
        requestId: nextRequest,
        traceId: nextTrace,
      }),
    );
    const worker = new LoanJobWorker({
      concurrency: 4,
      pollMs: 100,
      runOne: async () => (await queue.tick(actor, handler)).claimed,
    });
    const deadline = (wait: Promise<void>) =>
      Promise.race([
        wait,
        new Promise<never>((_resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Concurrent pipeline did not complete")),
            10_000,
          );
          timeout.unref();
        }),
      ]);
    worker.start();
    try {
      await deadline(allReady);
      expect(enteredContacts.size).toBe(4);
      expect((await queue.readMetrics(actor)).processing).toBe(4);
      expect(sent).toHaveLength(0);
      release();
      await deadline(allDelivered);
    } finally {
      release();
      await worker.close();
    }
    const saved = await workspace.load(actor);
    for (const customer of customers) {
      expect(
        saved.data.contacts.find((contact) => contact.id === customer.id)?.city,
      ).toBe(customer.city);
      expect(
        saved.data.applications.find((lead) => lead.id === customer.leadId)
          ?.amount,
      ).toBe(
        customer.index === 0 ? 1_000_030 : 1_000_000 + customer.index * 1000,
      );
      const versions = await admin.query<{
        version: number;
        segments: unknown;
      }>(
        "SELECT version,segments FROM loan.context_summaries WHERE workspace_id=$1 AND contact_id=$2 ORDER BY version DESC LIMIT 1",
        [actor.workspaceId, customer.id],
      );
      expect(versions.rows[0]!.version).toBe(customer.index === 0 ? 3 : 1);
      expect(JSON.stringify(versions.rows[0]!.segments)).toContain(customer.id);
      expect(
        sent
          .filter((item) => item.recipient === customer.phone)
          .every((item) => item.text.startsWith(`${customer.id}:`)),
      ).toBe(true);
    }
    expect(roundOrder.get(customers[0]!.id)).toEqual([
      "1:1",
      "1:2",
      "2:1",
      "2:2",
      "3:1",
      "3:2",
    ]);
    expect(
      sent
        .filter((item) => item.recipient === customers[0]!.phone)
        .map((item) => item.text),
    ).toEqual([
      "parallel-customer-0:turn1:1000000",
      "parallel-customer-0:turn2:1000020",
      "parallel-customer-0:turn3:1000030",
    ]);
    const turns = await admin.query<{ status: string }>(
      "SELECT status FROM loan.response_turns WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(turns.rows).toHaveLength(6);
    expect(turns.rows.every((row) => row.status === "SENT")).toBe(true);
    expect(await queue.readMetrics(actor)).toMatchObject({
      pending: 0,
      processing: 0,
      deadLetter: 0,
      unknown: 0,
    });
  });
  it("commits dispatch before provider I/O and permits workspace edits while delivery is in flight", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = runtime({
      sender: {
        sendText: async () => {
          started();
          await gate;
          return { providerMessageId: "wamid.short-transaction" };
        },
      },
    });
    const running = r.service.build(actor, identity);
    await entered;
    try {
      const boundary = await admin.query<{ started: boolean; status: string }>(
        "SELECT send_started_at IS NOT NULL AND dispatch_token IS NOT NULL AS started,status FROM loan.response_outbox WHERE workspace_id=$1",
        [actor.workspaceId],
      );
      expect(boundary.rows[0]).toEqual({ started: true, status: "SENDING" });
      const snapshot = await workspace.load(actor);
      snapshot.data.contacts[0]!.city = "Mumbai";
      await workspace.save(actor, {
        expectedRevision: snapshot.revision,
        data: snapshot.data,
      });
      await workspace.appendMessage(actor, {
        id: randomUUID(),
        contactId: "customer",
        text: "Conversation assigned to advisor",
        direction: "note",
        sender: "Advisor",
        at: new Date().toISOString(),
      });
      await expect(r.service.build(actor, identity)).rejects.toMatchObject({
        code: "LOAN_RESPONSE_BUSY",
      });
    } finally {
      release();
    }
    expect((await running).responseStatus).toBe("SENT");
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
    const later = await incoming(actor, "Are you there?");
    const admission = await admin.query(
      "SELECT status,reason FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND admission_id=$2",
      [actor.workspaceId, later.admissionId],
    );
    expect(admission.rows[0]).toEqual({
      status: "SUPPRESSED",
      reason: "HUMAN_TAKEOVER",
    });
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });
  it("suppresses a takeover committed while waiting for provider capacity before dispatch", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = runtime({
      sender: {
        beforeDispatch: async () => {
          started();
          await gate;
        },
        sendText: async () => ({ providerMessageId: "must-not-send" }),
      },
    });
    const running = r.service.build(actor, identity);
    await entered;
    try {
      await workspace.appendMessage(actor, {
        id: randomUUID(),
        contactId: "customer",
        text: "Conversation assigned to advisor",
        direction: "note",
        sender: "Advisor",
        at: new Date().toISOString(),
      });
    } finally {
      release();
    }
    expect((await running).responseStatus).toBe("SUPPRESSED");
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const state = await admin.query(
      "SELECT status,send_started_at FROM loan.response_outbox WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(state.rows[0]).toEqual({
      status: "CANCELLED",
      send_started_at: null,
    });
  });
  it("reuses cached model and tools after capacity refusal without marking delivery unknown", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const throttle = providerThrottled(725);
    const capacity = vi
      .fn()
      .mockRejectedValueOnce(throttle)
      .mockResolvedValue(undefined);
    const r = runtime({
      sender: {
        beforeDispatch: capacity,
        sendText: async () => ({ providerMessageId: "wamid.after-budget" }),
      },
    });
    await expect(r.service.build(actor, identity)).rejects.toBe(throttle);
    expect(throttle).toMatchObject({
      providerAttempted: false,
      details: { retryAfterMs: 725 },
    });
    const state = await admin.query(
      "SELECT status,send_started_at FROM loan.response_outbox WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(state.rows[0]).toEqual({ status: "SENDING", send_started_at: null });
    expect(r.sender.sendText).not.toHaveBeenCalled();
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(1);
    expect(r.tools.execute).toHaveBeenCalledTimes(1);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });
  it("cancels an unstarted capacity-refused intent when the relevant CRM snapshot changes", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const realTools = new PostgresLoanToolService(uow, clock, ids);
    const r = runtime({
      tools: realTools,
      sender: {
        beforeDispatch: async () => {
          throw applicationFailure({
            code: "LOAN_PROVIDER_THROTTLED",
            category: "DEPENDENCY",
            retryable: true,
            safeMessage: "Capacity unavailable",
          });
        },
        sendText: async () => ({ providerMessageId: "must-not-send" }),
      },
    });
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_PROVIDER_THROTTLED",
    });
    const snapshot = await workspace.load(actor);
    snapshot.data.contacts[0]!.city = "Mumbai";
    await workspace.save(actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
    expect(await r.service.build(actor, identity)).toMatchObject({
      responseStatus: "SUPPRESSED",
      reason: "SOURCE_CHANGED_AFTER_ACTIONS",
    });
    const outbox = await admin.query(
      "SELECT status,send_started_at FROM loan.response_outbox WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(outbox.rows[0]).toEqual({
      status: "CANCELLED",
      send_started_at: null,
    });
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });
  it("fences a late completion after owner cancellation of an ambiguous dispatch", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = runtime({
      sender: {
        sendText: async () => {
          started();
          await gate;
          return { providerMessageId: "wamid.late" };
        },
      },
    });
    const running = r.service.build(actor, identity);
    await entered;
    try {
      const rows = await admin.query<{ turn_id: string }>(
        "UPDATE loan.response_turns SET status='UNKNOWN',lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 RETURNING turn_id",
        [actor.workspaceId],
      );
      await admin.query(
        "UPDATE loan.response_outbox SET status='UNKNOWN' WHERE workspace_id=$1",
        [actor.workspaceId],
      );
      await r.service.reconcile(actor, {
        turnId: rows.rows[0]!.turn_id,
        reconciliationId: randomUUID(),
        outcome: "CANCELLED",
        reason: "Verified cancellation for dispatch recovery test",
      });
    } finally {
      release();
    }
    expect((await running).responseStatus).toBe("SUPPRESSED");
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    const messages = await admin.query(
      "SELECT 1 FROM loan.messages WHERE workspace_id=$1 AND direction='outbound'",
      [actor.workspaceId],
    );
    expect(messages.rows).toHaveLength(0);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });
  it.each(["known", "unknown", "native"] as const)(
    "persists only safe processing failure codes and remains retryable: %s",
    async (kind) => {
      const actor = await active();
      const identity = await incoming(actor);
      const secret = "provider-private-credential-never-persist";
      const error =
        kind === "native"
          ? new Error(`SQL network failure: ${secret}`)
          : applicationFailure({
              code:
                kind === "known"
                  ? "LOAN_RESPONSE_MODEL_INVALID_OUTPUT"
                  : `LOAN_RESPONSE_MODEL_${secret}`,
              category: "DEPENDENCY",
              retryable: true,
              safeMessage: secret,
              details: { authorization: secret },
            });
      let attempts = 0;
      const r = runtime({
        model: {
          generate: async (context) => {
            attempts += 1;
            if (attempts === 1) throw error;
            return output(context);
          },
        },
      });
      await expect(r.service.build(actor, identity)).rejects.toBe(error);
      const saved = await admin.query<{
        turn_id: string;
        status: string;
        reason: string;
        model_output: unknown;
        processing_token: string | null;
      }>(
        "SELECT turn_id,status,reason,model_output,processing_token FROM loan.response_turns WHERE workspace_id=$1 AND admission_id=$2",
        [actor.workspaceId, identity.admissionId],
      );
      expect(saved.rows[0]).toMatchObject({
        status: "NEW",
        reason:
          kind === "known"
            ? "LOAN_RESPONSE_MODEL_INVALID_OUTPUT"
            : "RESPONSE_PROCESSING_FAILED",
        model_output: null,
        processing_token: null,
      });
      const status = await r.service.getTurn(actor, saved.rows[0]!.turn_id);
      expect(JSON.stringify(status)).not.toContain(secret);
      expect(r.sender.sendText).not.toHaveBeenCalled();
      expect((await r.service.build(actor, identity)).responseStatus).toBe(
        "SENT",
      );
      expect(r.sender.sendText).toHaveBeenCalledTimes(1);
      expect(
        await r.service.getTurn(actor, saved.rows[0]!.turn_id),
      ).toMatchObject({ reason: "REPLY_SENT" });
    },
  );
  it("attributes quoted outbound replies to their original lead without switching the active campaign", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const outboundProviderId = `wamid.${randomUUID()}`;
    const r = runtime({
      sender: {
        sendText: async () => ({ providerMessageId: outboundProviderId }),
      },
    });
    const sent = await r.service.build(actor, identity);
    expect(sent.responseStatus).toBe("SENT");
    const quote = async () => {
      const providerMessageId = randomUUID();
      return whatsapp.admit(actor, {
        accountId: "whap-account",
        providerMessageId,
        sender: "919999999999",
        text: "About this reply",
        occurredAt: new Date().toISOString(),
        quotedProviderMessageId: outboundProviderId,
        payloadHash: createHash("sha256")
          .update(providerMessageId)
          .digest("hex"),
      });
    };
    const same = await quote();
    expect(same.topicMismatch).toBe(false);
    expect(same.identity).toMatchObject({
      campaignId: "campaign-a",
      leadId: "lead-a",
      bindingVersion: "1",
    });
    const sameContext = await context.build(actor, same.identity!);
    const sameData = JSON.parse(
      sameContext.llmRequest.messages.find((m) => m.role === "user")!.content,
    ) as {
      priorMessages: {
        direction: string;
        campaignId: string | null;
        leadId: string | null;
        text: string;
      }[];
    };
    expect(
      sameData.priorMessages.find((m) => m.direction === "outbound"),
    ).toMatchObject({
      campaignId: "campaign-a",
      leadId: "lead-a",
      text: "Which loan amount do you need?",
    });
    await whatsapp.activate(actor, {
      activationId: randomUUID(),
      contactId: "customer",
      campaignId: "campaign-b",
      leadId: "lead-b",
      expectedBindingVersion: "1",
    });
    const old = await quote();
    expect(old.topicMismatch).toBe(true);
    expect(old.identity).toMatchObject({
      campaignId: "campaign-b",
      leadId: "lead-b",
      bindingVersion: "2",
    });
    const changed = await context.build(actor, old.identity!);
    expect(changed.disposition).toBe("NEEDS_CLARIFICATION");
    const changedData = JSON.parse(
      changed.llmRequest.messages.find((m) => m.role === "user")!.content,
    ) as {
      activeScope: { campaignId: string; leadId: string };
      priorMessages: {
        direction: string;
        campaignId: string | null;
        leadId: string | null;
      }[];
    };
    expect(changedData.activeScope).toMatchObject({
      campaignId: "campaign-b",
      leadId: "lead-b",
    });
    expect(
      changedData.priorMessages.find((m) => m.direction === "outbound"),
    ).toMatchObject({ campaignId: "campaign-a", leadId: "lead-a" });
  });
  it("recovers a crash after real CRM tools committed without applying them twice", async () => {
    const actor = await active();
    const identity = await incoming(actor, "I live in Mumbai");
    const realTools = new PostgresLoanToolService(uow, clock, ids);
    let crash = true;
    const r = runtime({
      model: {
        generate: async (c, continuation) => ({
          ...output(c),
          proposedActions: continuation
            ? []
            : [
                {
                  id: "city",
                  tool: "update_contact_details",
                  arguments: { fields: { city: "Mumbai" } },
                  evidenceMessageIds: [identity.inboundMessageId],
                  evidenceAttachmentIds: [],
                },
              ],
        }),
      },
      tools: {
        execute: async (...args) => {
          const applied = await realTools.execute(...args);
          if (crash) {
            crash = false;
            throw new Error("process interrupted after commit");
          }
          return applied;
        },
      },
    });
    await expect(r.service.build(actor, identity)).rejects.toThrow(
      "interrupted",
    );
    expect((await workspace.load(actor)).data.contacts[0]?.city).toBe("Mumbai");
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
    const rows = await admin.query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM loan.tool_audit WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(rows.rows[0]?.n).toBe(1);
  });
  it("withholds after committed tools if sources change instead of rebuilding actions", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const realTools = new PostgresLoanToolService(uow, clock, ids);
    const r = runtime({
      tools: {
        execute: async (...args) => {
          await realTools.execute(...args);
          throw applicationFailure({
            code: "LOAN_CONTEXT_SOURCE_CHANGED",
            category: "CONFLICT",
            retryable: true,
            safeMessage: "Changed after commit",
          });
        },
      },
    });
    expect((await r.service.build(actor, identity)).reason).toBe(
      "SOURCE_CHANGED_AFTER_ACTIONS",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(1);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const attempts = await admin.query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM loan.response_attempts WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(attempts.rows[0]?.n).toBe(0);
  });
  it.skipIf(!process.env["WHAP_SMOKE_BASE_URL"])(
    "connects real Whap through application wiring, model proposals, CRM/summary tools and one outbound reply",
    async () => {
      const actor = await active();
      const token = randomBytes(32).toString("base64url");
      const secret = "local-whap-test-secret-at-least-32-bytes";
      const local = loadLocalLoanWhatsappServerConfig({
        NODE_ENV: "test",
        HOST: "127.0.0.1",
        PORT: process.env["WHAP_SMOKE_WEBHOOK_PORT"] ?? "4519",
        DATABASE_URL: config.database.url,
        LOAN_ACCESS_TOKEN_SHA256: createHash("sha256")
          .update(token)
          .digest("hex"),
        LOAN_ACCESS_TOKEN_EXPIRES_AT: new Date(
          Date.now() + 3600000,
        ).toISOString(),
        LOAN_WORKSPACE_ID: actor.workspaceId,
        LOAN_PRINCIPAL_ID: actor.principalId,
        LOAN_WHATSAPP_ENABLED: "true",
        LOAN_WHATSAPP_PROVIDER: "whap",
        WHAP_BASE_URL: process.env["WHAP_SMOKE_BASE_URL"]!,
        WHAP_WEBHOOK_SECRET: secret,
        WHAP_ACCOUNTS_JSON: JSON.stringify([
          { accountId: "whap-account", workspaceId: actor.workspaceId },
        ]),
      });
      const model = {
        generate: vi.fn<LoanResponseModel["generate"]>(
          async (c, continuation) => ({
            ...output(c),
            replyDraft: {
              text: "Thank you. I have recorded Mumbai and your requested amount of 500000.",
              language: "en",
              evidenceRefs: [c.identity.inboundMessageId],
            },
            proposedActions: continuation
              ? []
              : [
                  {
                    id: "contact-city",
                    tool: "update_contact_details",
                    arguments: { fields: { city: "Mumbai" } },
                    evidenceMessageIds: [c.identity.inboundMessageId],
                    evidenceAttachmentIds: [],
                  },
                  {
                    id: "lead-amount",
                    tool: "update_lead_details",
                    arguments: { fields: { amount: 500000 } },
                    evidenceMessageIds: [c.identity.inboundMessageId],
                    evidenceAttachmentIds: [],
                  },
                  {
                    id: "summary",
                    tool: "save_conversation_summary",
                    arguments: {
                      throughPosition: c.identity.admittedThroughPosition,
                      segments: [
                        {
                          scope: "LEAD",
                          text: "Customer lives in Mumbai and requests a home loan of 500000.",
                          evidenceMessageIds: [c.identity.inboundMessageId],
                        },
                      ],
                    },
                    evidenceMessageIds: [c.identity.inboundMessageId],
                    evidenceAttachmentIds: [],
                  },
                ],
          }),
        ),
      };
      const app = await createLoanApplication(local.server, local.whatsapp, {
        response: { enabled: true, provider: "local" },
        modelOverride: model,
      });
      let webhooks = 0;
      app.http.server.on("request", (request, response) => {
        response.once("finish", () => {
          if (request.url?.includes("/webhooks/")) webhooks++;
        });
      });
      try {
        await app.http.listen({
          host: "127.0.0.1",
          port: Number(process.env["WHAP_SMOKE_WEBHOOK_PORT"] ?? "4519"),
        });
        const adapter = createWhapAdapter(local.whatsapp);
        await adapter.health();
        const input = {
          accountId: "whap-account",
          sender: "919999999999",
          providerMessageId: randomUUID(),
          text: "I live in Mumbai and need a home loan of 500000",
          occurredAt: new Date().toISOString(),
        };
        await adapter.simulateIncomingText(input);
        await vi.waitFor(
          async () => {
            const saved = await admin.query<{ status: string; reason: string }>(
              "SELECT status,reason FROM loan.response_turns WHERE workspace_id=$1",
              [actor.workspaceId],
            );
            expect(saved.rows).toEqual([
              { status: "SENT", reason: "REPLY_SENT" },
            ]);
          },
          { timeout: 10000, interval: 100 },
        );
        const saved = await workspace.load(actor);
        expect(saved.data.contacts[0]?.city).toBe("Mumbai");
        expect(
          saved.data.applications.find((a) => a.id === "lead-a")?.amount,
        ).toBe(500000);
        const summaries = await admin.query<{
          version: number;
          segments: unknown;
        }>(
          "SELECT version,segments FROM loan.context_summaries WHERE workspace_id=$1",
          [actor.workspaceId],
        );
        expect(summaries.rows).toHaveLength(1);
        expect(summaries.rows[0]?.version).toBe(1);
        const sent = await admin.query<{
          turn_id: string;
          provider_message_id: string;
        }>(
          "SELECT turn_id,provider_message_id FROM loan.response_outbox WHERE workspace_id=$1 AND status='SENT'",
          [actor.workspaceId],
        );
        expect(sent.rows).toHaveLength(1);
        const conversation = await fetch(
          `${process.env["WHAP_SMOKE_BASE_URL"]!}/conversation`,
        );
        const body = (await conversation.json()) as {
          messages: { id: string; text: string; direction: string }[];
        };
        expect(
          body.messages.filter(
            (m) => m.id === sent.rows[0]!.provider_message_id,
          ),
        ).toMatchObject([
          {
            id: sent.rows[0]!.provider_message_id,
            text: "Thank you. I have recorded Mumbai and your requested amount of 500000.",
            direction: "sent",
          },
        ]);
        const before = webhooks;
        await adapter.simulateIncomingText(input);
        await vi.waitFor(
          () => {
            expect(webhooks).toBeGreaterThan(before);
          },
          { timeout: 3000, interval: 50 },
        );
        expect(model.generate).toHaveBeenCalledTimes(2);
        const executions = await admin.query<{ n: number }>(
          "SELECT count(*)::integer AS n FROM loan.tool_executions WHERE workspace_id=$1",
          [actor.workspaceId],
        );
        expect(executions.rows[0]?.n).toBe(2);
        expect(
          (
            await workspace.listMessages(actor, { contactId: "customer" })
          ).messages.filter((m) => m.direction === "outbound"),
        ).toHaveLength(1);
        const response = await app.http.inject({
          method: "GET",
          url: `/api/v1/loan-responses/${sent.rows[0]!.turn_id}`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ status: "SENT" });
      } finally {
        await app.close();
      }
    },
  );
  it("archives a stale proposal and rebuilds before any action committed", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const execute = vi
      .fn<LoanResponseTools["execute"]>()
      .mockRejectedValueOnce(
        applicationFailure({
          code: "LOAN_CONTEXT_SOURCE_CHANGED",
          category: "CONFLICT",
          retryable: true,
          safeMessage: "Changed",
        }),
      )
      .mockImplementation(async (_actor, c) => ({
        results: [],
        workspaceRevision: c.sources.workspaceRevision,
        summaryVersion: null,
        suppressReply: false,
      }));
    const r = runtime({ tools: { execute } });
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
    });
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    const attempts = await admin.query<{
      attempt: number;
      model_output: LoanTurnOutput;
    }>(
      "SELECT attempt,model_output FROM loan.response_attempts WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(attempts.rows).toHaveLength(1);
    expect(attempts.rows[0]?.model_output.intent.primary).toBe("loan_enquiry");
  });
  it("bounds source-conflict rebuilds to three attempts", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const r = runtime({
      tools: {
        execute: async () => {
          throw applicationFailure({
            code: "LOAN_CONTEXT_SOURCE_CHANGED",
            category: "CONFLICT",
            retryable: true,
            safeMessage: "Changed",
          });
        },
      },
    });
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
    });
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
    });
    expect((await r.service.build(actor, identity)).reason).toBe(
      "CONTEXT_REBUILD_LIMIT",
    );
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(3);
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });
  it("fences the expired worker when another claimant completes", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const start = new Promise<void>((r) => {
      started = r;
    });
    const model = {
      generate: vi
        .fn<LoanResponseModel["generate"]>()
        .mockImplementationOnce(async (c) => {
          started();
          await gate;
          return output(c);
        })
        .mockImplementation(async (c) => output(c)),
    };
    const r = runtime({ model });
    const original = r.service.build(actor, identity);
    const failed = expect(original).rejects.toMatchObject({
      code: "LOAN_RESPONSE_LEASE_LOST",
    });
    await start;
    await admin.query(
      "UPDATE loan.response_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await admin.query(
      "UPDATE loan.response_contact_locks SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    release();
    await failed;
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });
  it("persists analysis, executes once and sends one outbound transcript across replay", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const { service, model, tools, sender } = runtime();
    const first = await service.build(actor, identity);
    expect(first.responseStatus).toBe("SENT");
    expect(await service.build(actor, identity)).toEqual(first);
    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(tools.execute).toHaveBeenCalledTimes(1);
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    const rows = await admin.query<{
      model_output: LoanTurnOutput;
      tool_result: unknown;
      status: string;
    }>(
      "SELECT model_output,tool_result,status FROM loan.response_turns WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.model_output.intent.primary).toBe("loan_enquiry");
    expect(rows.rows[0]!.status).toBe("SENT");
    const messages = await workspace.listMessages(actor, {
      contactId: "customer",
    });
    expect(
      messages.messages.filter((m) => m.direction === "outbound"),
    ).toHaveLength(1);
    const trace = JSON.stringify(await service.getTurn(actor, first.turnId));
    expect(trace).not.toContain("Which loan amount");
    expect(trace).not.toContain("context_json");
  });
  it("reuses the durable proposal after an action-service failure", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const tools = {
      execute: vi
        .fn()
        .mockRejectedValueOnce(new Error("transient database failure"))
        .mockImplementationOnce(
          async (_actor: ActorContext, context: LoanContextPackage) => ({
            results: [],
            workspaceRevision: context.sources.workspaceRevision,
            summaryVersion: context.sources.summaryVersion,
            suppressReply: false,
          }),
        ),
    };
    const r = runtime({ tools });
    await expect(r.service.build(actor, identity)).rejects.toThrow();
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(1);
  });
  it("withholds drafts when actions fail", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const r = runtime({
      tools: {
        execute: async (_a, c) => ({
          results: [
            {
              actionId: "bad",
              tool: "update_lead_details",
              status: "REJECTED",
              code: "INVALID_EVIDENCE",
            },
          ],
          workspaceRevision: c.sources.workspaceRevision,
          summaryVersion: null,
          suppressReply: true,
        }),
      },
    });
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });
  it("does not repeat an uncertain send and requires owner reconciliation", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const r = runtime({
      sender: {
        sendText: vi.fn(async () => {
          throw new Error("timeout after provider accepted");
        }),
      },
    });
    const result = await r.service.build(actor, identity);
    expect(result.responseStatus).toBe("UNKNOWN");
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "UNKNOWN",
    );
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
    const next = await incoming(actor, "Another question");
    await expect(r.service.build(actor, next)).rejects.toMatchObject({
      code: "LOAN_RESPONSE_EARLIER_TURN_PENDING",
    });
    const reconciliation = {
      turnId: result.turnId,
      reconciliationId: randomUUID(),
      outcome: "CONFIRMED_SENT" as const,
      providerMessageId: "verified-provider-id",
      reason: "Observed matching message in local Whap store",
    };
    expect(await r.service.reconcile(actor, reconciliation)).toMatchObject({
      status: "SENT",
    });
    expect(await r.service.reconcile(actor, reconciliation)).toMatchObject({
      status: "SENT",
    });
    expect(
      (
        await workspace.listMessages(actor, { contactId: "customer" })
      ).messages.filter((m) => m.direction === "outbound"),
    ).toHaveLength(1);
  });
  it("rejects fabricated analysis evidence before tools or sends", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const r = runtime({
      model: {
        generate: async (c) => ({
          ...output(c),
          intent: { ...output(c).intent, evidenceMessageIds: ["unseen"] },
        }),
      },
    });
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_RESPONSE_INVALID_EVIDENCE",
    });
    const saved = await admin.query<{ reason: string }>(
      "SELECT reason FROM loan.response_turns WHERE workspace_id=$1 AND admission_id=$2",
      [actor.workspaceId, identity.admissionId],
    );
    expect(saved.rows[0]?.reason).toBe("LOAN_RESPONSE_INVALID_EVIDENCE");
    expect(r.tools.execute).not.toHaveBeenCalled();
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });
  it("withholds a reply when CRM changes after actions", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const r = runtime({
      tools: {
        execute: async (_a, c) => {
          await admin.query(
            "UPDATE loan.workspaces SET revision=revision+1 WHERE workspace_id=$1",
            [actor.workspaceId],
          );
          return {
            results: [],
            workspaceRevision: c.sources.workspaceRevision,
            summaryVersion: null,
            suppressReply: false,
          };
        },
      },
    });
    expect((await r.service.build(actor, identity)).reason).toBe(
      "PRE_SEND_STATE_CHANGED",
    );
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });
  it("serializes concurrent model work per contact", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const start = new Promise<void>((r) => {
      started = r;
    });
    const r = runtime({
      model: {
        generate: vi.fn(async (c: LoanContextPackage) => {
          started();
          await gate;
          return output(c);
        }),
      },
    });
    const first = r.service.build(actor, identity);
    await start;
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_RESPONSE_BUSY",
    });
    release();
    expect((await first).responseStatus).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(1);
  });
  it("orders admissions before beginning a later turn", async () => {
    const actor = await active();
    const first = await incoming(actor);
    const second = await incoming(actor, "I have a second question");
    const r = runtime();
    await expect(r.service.build(actor, second)).rejects.toMatchObject({
      code: "LOAN_RESPONSE_EARLIER_TURN_PENDING",
    });
    expect(r.model.generate).not.toHaveBeenCalled();
    await r.service.build(actor, first);
    expect((await r.service.build(actor, second)).responseStatus).toBe("SENT");
  });
  it("sends a side-effect-free clarification without calling model or tools", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET topic_mismatch=true WHERE workspace_id=$1 AND admission_id=$2",
      [actor.workspaceId, identity.admissionId],
    );
    const r = runtime();
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.tools.execute).not.toHaveBeenCalled();
    expect(r.model.generate).not.toHaveBeenCalled();
    expect(r.sender.sendText.mock.calls[0]?.[0].text).toContain(
      "Which loan application",
    );
  });
  it("rejects a caller whose current membership was revoked", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    await admin.query(
      "UPDATE iam.workspace_memberships SET status='SUSPENDED' WHERE workspace_id=$1 AND principal_id=$2",
      [actor.workspaceId, principal],
    );
    const r = runtime();
    await expect(r.service.build(actor, identity)).rejects.toMatchObject({
      code: "LOAN_RESPONSE_ACTOR_CHANGED",
    });
    expect(r.model.generate).not.toHaveBeenCalled();
  });
  it("does not let another workspace read or reconcile a turn", async () => {
    const actor = await active();
    const identity = await incoming(actor);
    const r = runtime();
    const saved = await r.service.build(actor, identity);
    const other = await active();
    await expect(r.service.getTurn(other, saved.turnId)).rejects.toMatchObject({
      code: "LOAN_RESPONSE_NOT_FOUND",
    });
    await expect(r.service.build(other, identity)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_STALE_SCOPE",
    });
  });
});

async function fixture(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces (workspace_id,slug,display_name) VALUES ($1,$2,'Whap test')",
    [id, `whap-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships (workspace_id,principal_id,role,permissions) VALUES ($1,$2,'OWNER',ARRAY['loan:read','loan:write','knowledge:read'])",
    [id, principal],
  );
  const actor: ActorContext = {
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "WEBHOOK",
    membershipRole: "OWNER",
    grantedPermissions: ["loan:read", "loan:write", "knowledge:read"],
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  };
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts: [
      {
        id: "customer",
        name: "Synthetic Customer",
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
        role: "Loans",
        initials: "TA",
        active: true,
        languages: ["English"],
        handoff: "Advisor",
        configuration: {
          fileName: "whap-agent.json",
          importedAt: "2026-09-25T00:00:00.000Z",
          revision: 1,
          document: {
            id: "whap-agent-graph",
            title: "Local loan assistant",
            ai_name: "Loan assistant",
            type: "whatsapp",
            lang: "hi",
            version: 1,
            advanced_settings: {
              advanced_prompt:
                "LOCAL_WHAP_AGENT_INSTRUCTIONS: Ask the customer's preferred language and loan amount. Use approved evidence only.",
            },
            flow: {
              id: "whap-flow",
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
                    title: "Assist",
                    prompt: "Ask which loan they need.",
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
                    prompt: "End the enquiry.",
                    outcomes: [],
                  },
                },
              ],
              edges: [
                {
                  id: "edge",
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
        name: "Test funnel",
        product: "Home loan",
        stages: ["New enquiry"],
      },
    ],
    applications: ["a", "b"].map((k) => ({
      id: `lead-${k}`,
      contactId: "customer",
      product: "Home loan",
      amount: 100,
      stage: "New enquiry",
      lender: "Unknown",
      documents: [],
    })),
    campaigns: ["a", "b"].map((k) => ({
      id: `campaign-${k}`,
      name: `Campaign ${k}`,
      product: "Home loan",
      objective: "Test",
      status: "Active",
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
      createdAt: "2026-09-25T00:00:00.000Z",
    })),
  };
  await workspace.save(actor, { expectedRevision: 0, data });
  return actor;
}
