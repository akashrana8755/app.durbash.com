import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import Fastify from "fastify";
import { createLoanApplication } from "../loan-server/application.js";
import { LoanJobWorker } from "../loan-server/job-worker.js";
import { loadLoanWorkerConfig } from "../loan-server/worker-config.js";
import { loadLocalLoanWhatsappServerConfig } from "./local-server-config.js";
import { createWhapAdapter } from "./whap-adapter.js";
import { registerLoanWhatsappWebhookRoutes } from "./routes.js";
import { installErrorHandler } from "../http/error-handler.js";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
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
import { PostgresLoanContextService } from "../composition/postgres-loan-context-service.js";
import { PostgresLoanContextKnowledgeProvider } from "../composition/postgres-loan-context-knowledge.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import { providerThrottled } from "../composition/postgres-loan-provider-budget.js";
import { createLoanTelemetry } from "../loan-observability/telemetry.js";
import type { LoanTelemetryEvent } from "../loan-observability/contracts.js";
import { LoanWhatsappIncomingHandler } from "./incoming-handler.js";
import type { VerifiedWhatsappMessage } from "./webhook.js";
import type { LoanWhatsappAdmittedIdentity } from "./contracts.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
let database: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let service: PostgresLoanWhatsappService;
let workspace: PostgresLoanWorkspaceService;

beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals (principal_id,principal_type,identity_provider,external_subject,display_name) VALUES ($1::uuid,'HUMAN','whap-test',$1::text,'Whap test')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "whap-admission-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  await database.assertRuntimeRole("durbash_app");
  uow = new PostgresTenantUnitOfWork(database);
  service = new PostgresLoanWhatsappService(uow);
  workspace = new PostgresLoanWorkspaceService(uow);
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

describe("durable WhatsApp admission and single active participation", () => {
  it.skipIf(!process.env["WHAP_SMOKE_BASE_URL"])(
    "connects real Whap to durable PostgreSQL admission, actual Context Engine and RAG provider",
    async () => {
      const actor = await fixture();
      await service.activate(actor, activation("campaign-a", "0"));
      const context = new PostgresLoanContextService(
        uow,
        new PostgresLoanContextKnowledgeProvider(uow),
        { now: () => new Date() },
        { next: () => randomUUID() },
      );
      const build = vi.fn(
        async (
          _actor: ActorContext,
          identity: LoanWhatsappAdmittedIdentity,
        ) => {
          expect(await service.verifyAdmission(actor, identity)).toBe(true);
          const saved = await workspace.listMessages(actor, {
            contactId: "customer",
          });
          expect(
            saved.messages.find((item) => item.id === identity.inboundMessageId)
              ?.text,
          ).toBe("मुझे होम लोन की जानकारी चाहिए");
          const composed = await context.build(_actor, identity);
          expect(composed.llmRequest.availableTools).toEqual([]);
          expect(JSON.stringify(composed.llmRequest.messages)).toContain(
            "LOCAL_WHAP_AGENT_INSTRUCTIONS",
          );
          expect(composed.trace.includedMessageIds).toContain(
            identity.inboundMessageId,
          );
          expect(composed.trace.knowledgeStatus).toBe("EMPTY");
          expect(
            await context.getTrace(_actor, composed.buildId),
          ).toBeDefined();
          return composed;
        },
      );
      const app = Fastify({ logger: false });
      let webhookResponses = 0;
      app.addHook("onResponse", async () => {
        webhookResponses += 1;
      });
      app.decorateRequest("durbashRequestId", actor.requestId);
      app.decorateRequest("durbashTraceId", actor.traceId);
      installErrorHandler(app);
      const secret = "local-whap-test-secret-at-least-32-bytes";
      registerLoanWhatsappWebhookRoutes(app, {
        handler: new LoanWhatsappIncomingHandler(
          service,
          { build },
          async (accountId) => {
            if (accountId !== "whap-account")
              throw new Error("Unknown account");
            return actor;
          },
        ),
        webhookSecret: secret,
      });
      await app.listen({ host: "127.0.0.1", port: 3319 });
      try {
        const adapter = createWhapAdapter({
          enabled: true,
          provider: "whap",
          baseUrl: process.env["WHAP_SMOKE_BASE_URL"]!,
          webhookSecret: secret,
          accounts: [
            { accountId: "whap-account", workspaceId: actor.workspaceId },
          ],
          requestTimeoutMs: 3000,
        });
        await adapter.health();
        const input = {
          accountId: "whap-account",
          sender: "919999999999",
          providerMessageId: randomUUID(),
          text: "मुझे होम लोन की जानकारी चाहिए",
          occurredAt: new Date().toISOString(),
        };
        await adapter.simulateIncomingText(input);
        await vi.waitFor(
          async () => {
            const rows = await admin.query(
              "SELECT status, reason FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND provider_message_id=$2",
              [actor.workspaceId, input.providerMessageId],
            );
            if (
              (rows.rows[0] as { status?: string } | undefined)?.status ===
              "FAILED"
            ) {
              const attempt = build.mock.results.at(-1);
              if (attempt?.type === "return") await attempt.value;
            }
            expect(rows.rows).toEqual([
              { status: "COMPLETED", reason: "CONTEXT_BUILT" },
            ]);
          },
          { timeout: 10000, interval: 100 },
        );
        await adapter.simulateIncomingText(input);
        await vi.waitFor(
          () => {
            expect(webhookResponses).toBe(2);
            expect(build).toHaveBeenCalledTimes(1);
          },
          {
            timeout: 2000,
            interval: 100,
          },
        );
        expect(
          (await workspace.listMessages(actor, { contactId: "customer" }))
            .messages,
        ).toHaveLength(1);
        const trace = await admin.query(
          "SELECT disposition,trace,sources FROM loan.context_builds WHERE workspace_id=$1",
          [actor.workspaceId],
        );
        expect(trace.rows).toHaveLength(1);
        expect(JSON.stringify(trace.rows)).not.toContain(
          "LOCAL_WHAP_AGENT_INSTRUCTIONS",
        );
        expect(JSON.stringify(trace.rows)).not.toContain(input.text);
      } finally {
        await app.close();
      }
    },
  );

  it.skipIf(!process.env["WHAP_SMOKE_BASE_URL"])(
    "boots the local application, authenticates activation and resolves the signed receiving account to current membership",
    async () => {
      const actor = await fixture();
      const token = randomBytes(32).toString("base64url");
      const secret = "local-whap-test-secret-at-least-32-bytes";
      const config = loadLocalLoanWhatsappServerConfig({
        NODE_ENV: "test",
        HOST: "127.0.0.1",
        PORT: "3319",
        DATABASE_URL: loadTestConfig().database.url,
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
        WHAP_BASE_URL: process.env["WHAP_SMOKE_BASE_URL"],
        WHAP_WEBHOOK_SECRET: secret,
        WHAP_ACCOUNTS_JSON: JSON.stringify([
          { accountId: "whap-account", workspaceId: actor.workspaceId },
        ]),
      });
      const app = await createLoanApplication(config.server, config.whatsapp);
      try {
        await app.http.listen({ host: "127.0.0.1", port: 3319 });
        const activateUrl = "/api/v1/loan-workspace/whatsapp/activate";
        expect(
          (
            await app.http.inject({
              method: "POST",
              url: activateUrl,
              payload: activation("campaign-a", "0"),
            })
          ).statusCode,
        ).toBe(401);
        const accepted = await app.http.inject({
          method: "POST",
          url: activateUrl,
          headers: { authorization: `Bearer ${token}` },
          payload: activation("campaign-a", "0"),
        });
        expect(accepted.statusCode).toBe(200);
        expect(JSON.parse(accepted.body) as unknown).toMatchObject({
          campaignId: "campaign-a",
          leadId: "lead-a",
          bindingVersion: "1",
        });
        const adapter = createWhapAdapter(config.whatsapp);
        const providerMessageId = randomUUID();
        await adapter.simulateIncomingText({
          accountId: "whap-account",
          sender: "919999999999",
          providerMessageId,
          text: "What loan information do you need?",
          occurredAt: new Date().toISOString(),
        });
        await vi.waitFor(
          async () => {
            const rows = await admin.query(
              "SELECT a.status,a.reason,b.disposition FROM loan.whatsapp_admissions a JOIN loan.context_builds b ON b.workspace_id=a.workspace_id AND b.admission_id=a.admission_id WHERE a.workspace_id=$1 AND a.provider_message_id=$2",
              [actor.workspaceId, providerMessageId],
            );
            expect(rows.rows).toEqual([
              {
                status: "COMPLETED",
                reason: "CONTEXT_BUILT",
                disposition: "DEGRADED",
              },
            ]);
          },
          { timeout: 10000, interval: 100 },
        );
        expect(
          (await workspace.listMessages(actor, { contactId: "customer" }))
            .messages,
        ).toHaveLength(1);
      } finally {
        await app.close();
      }
    },
  );
  it("preserves a provider retry delay through incoming-handler failure and allows a later retry", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const refusal = providerThrottled(725);
    const build = vi.fn(async () => ({ disposition: "READY" }));
    build.mockRejectedValueOnce(refusal);
    const handler = new LoanWhatsappIncomingHandler(
      service,
      { build },
      async () => actor,
    );
    const incoming = message();
    await expect(
      handler.receive(incoming, actor.requestId, actor.traceId),
    ).rejects.toBe(refusal);
    expect(refusal.details).toEqual({ retryAfterMs: 725 });
    await expect(
      handler.receive(incoming, actor.requestId, actor.traceId),
    ).resolves.toMatchObject({ status: "COMPLETED" });
    expect(build).toHaveBeenCalledTimes(2);
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toHaveLength(1);
  });

  it("requires explicit activation; historical campaigns never select themselves", async () => {
    const actor = await fixture();
    const before = await workspace.load(actor);
    const admitted = await service.admit(actor, message());
    expect(admitted).toMatchObject({
      status: "SUPPRESSED",
      reason: "NO_ACTIVE_BINDING",
      identity: null,
    });
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toHaveLength(1);
    const after = await workspace.load(actor);
    expect(after.revision).toBe(before.revision);
    expect(
      after.data.campaigns.every((campaign) => !campaign.leads[0]!.replied),
    ).toBe(true);
  });

  it("rolls back scoped admission and transcript with the enclosing receipt transaction", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const before = await workspace.load(actor);
    const incoming = message();
    await expect(
      uow.withActor(actor, async (scope) => {
        const admitted = await service.admitInScope(scope, actor, incoming);
        expect(admitted.status).toBe("ADMITTED");
        throw new Error("receipt insertion failed");
      }),
    ).rejects.toThrow("receipt insertion failed");
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toEqual([]);
    expect(
      (
        await admin.query(
          "SELECT 1 FROM loan.whatsapp_admissions WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toEqual([]);
    expect(await workspace.load(actor)).toEqual(before);
  });

  it("makes every queued receipt visible before processing, including while an earlier model call is held", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const inbox = new PostgresLoanCloudInbox(uow, {
      admit: (scope, current, input) =>
        service.admitInScope(scope, current, input),
    });
    const first = message(),
      second = message(randomUUID(), "Here are more details");
    await inbox.enqueue(actor, [first]);
    expect(
      (
        await workspace.listMessages(actor, { contactId: "customer" })
      ).messages.map((entry) => entry.text),
    ).toEqual([first.text]);
    let entered!: () => void;
    let release!: () => void;
    const modelEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const modelReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    const build = vi.fn(async () => {
      entered();
      await modelReleased;
      return { disposition: "READY" };
    });
    const handler = new LoanWhatsappIncomingHandler(
      service,
      { build },
      async () => actor,
    );
    const pending = inbox.tick(actor, handler);
    await modelEntered;
    try {
      await inbox.enqueue(actor, [second]);
      await inbox.enqueue(actor, [second]);
      const saved = await workspace.listMessages(actor, {
        contactId: "customer",
      });
      expect(saved.messages.map((entry) => entry.text).sort()).toEqual(
        [first.text, second.text].sort(),
      );
      expect(build).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await pending;
    }
    await inbox.tick(actor, handler);
    expect(build).toHaveBeenCalledTimes(2);
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toHaveLength(2);
  });

  it("preserves the receipt trace across duplicate webhooks and worker retry request IDs", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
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
    const inbox = new PostgresLoanCloudInbox(uow, {
      telemetry,
      admit: (scope, current, input) =>
        service.admitInScope(scope, current, input),
    });
    const incoming = message();
    await inbox.enqueue(actor, [incoming]);
    await inbox.enqueue({ ...actor, traceId: traceId(randomUUID()) }, [
      incoming,
    ]);
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET received_at=clock_timestamp()-interval '2 seconds' WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    let attempt = 0;
    const handler = new LoanWhatsappIncomingHandler(
      service,
      {
        build: async (current, identity) =>
          telemetry.run(
            {
              workspaceId: current.workspaceId,
              traceId: current.traceId,
              contactId: identity.contactId,
            },
            "context",
            async () => {
              if (++attempt === 1) throw providerThrottled(1);
              return { disposition: "READY" };
            },
          ),
      },
      async (_account, request, trace) => ({
        ...actor,
        requestId: request,
        traceId: trace,
      }),
      undefined,
      telemetry,
    );
    await inbox.tick({ ...actor, traceId: traceId(randomUUID()) }, handler);
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await inbox.tick({ ...actor, traceId: traceId(randomUUID()) }, handler);
    expect(attempt).toBe(2);
    const saved = await admin.query<{ trace_id: string; state: string }>(
      "SELECT trace_id,state FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]?.state).toBe("DONE");
    expect(saved.rows[0]?.trace_id).toMatch(/^[a-f0-9]{32}$/u);
    expect(new Set(events.map((event) => event.correlation.traceId))).toEqual(
      new Set([saved.rows[0]?.trace_id]),
    );
    expect(
      events
        .filter((event) => event.stage === "queue")
        .map((event) => event.outcome),
    ).toEqual(["started", "paused", "started", "succeeded"]);
    expect(
      events.find(
        (event) => event.stage === "queue" && event.outcome === "started",
      )?.durationMs,
    ).toBeGreaterThanOrEqual(1900);
    expect(telemetry.snapshot().stageDurations["queue"]?.count).toBe(2);
    expect(
      events.find((event) => event.stage === "context")?.correlation,
    ).toMatchObject({
      providerMessageId: incoming.providerMessageId,
      contactId: "customer",
      campaignId: "campaign-a",
      leadId: "lead-a",
    });
    expect(JSON.stringify(events)).not.toContain(incoming.text);
  });

  it("retains unknown senders for review without an admission or duplicate retry work", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const before = await workspace.load(actor);
    const inbox = new PostgresLoanCloudInbox(uow, {
      admit: (scope, current, input) =>
        service.admitInScope(scope, current, input),
    });
    const incoming = { ...message(), sender: "918888888888" };
    await inbox.enqueue(actor, [incoming]);
    await inbox.enqueue(actor, [incoming]);
    expect(
      (
        await admin.query(
          "SELECT state,attempts,last_error_code FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$2",
          [actor.workspaceId, incoming.providerMessageId],
        )
      ).rows,
    ).toEqual([
      {
        state: "DEAD_LETTER",
        attempts: 0,
        last_error_code: "LOAN_WHATSAPP_SENDER_UNRESOLVED",
      },
    ]);
    expect(
      (
        await admin.query(
          "SELECT 1 FROM loan.whatsapp_admissions WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows,
    ).toEqual([]);
    expect(await workspace.load(actor)).toEqual(before);
    const build = vi.fn(async () => ({ disposition: "READY" }));
    expect(
      await inbox.tick(
        actor,
        new LoanWhatsappIncomingHandler(service, { build }, async () => actor),
      ),
    ).toMatchObject({ claimed: false, completed: false });
    expect(build).not.toHaveBeenCalled();
  });

  it("pins campaign identity at receipt rather than moving queued messages to a later campaign", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const inbox = new PostgresLoanCloudInbox(uow, {
      admit: (scope, current, input) =>
        service.admitInScope(scope, current, input),
    });
    const incoming = message();
    await inbox.enqueue(actor, [incoming]);
    await service.activate(actor, activation("campaign-b", "1"));
    const build = vi.fn(async () => ({ disposition: "READY" }));
    await inbox.tick(
      actor,
      new LoanWhatsappIncomingHandler(service, { build }, async () => actor),
    );
    expect(build).not.toHaveBeenCalled();
    expect(
      (
        await admin.query(
          "SELECT campaign_id,lead_id,status FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND provider_message_id=$2",
          [actor.workspaceId, incoming.providerMessageId],
        )
      ).rows,
    ).toEqual([
      { campaign_id: "campaign-a", lead_id: "lead-a", status: "SUPPRESSED" },
    ]);
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toHaveLength(1);
  });

  it("API and document roles leave messaging queued until a dedicated messaging worker starts", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const secret = "local-whap-role-test-secret-at-least-32-bytes";
    const serverConfig = loadLocalLoanWhatsappServerConfig({
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      DATABASE_URL: config.database.url,
      LOAN_ACCESS_TOKEN_SHA256: createHash("sha256")
        .update(randomBytes(32))
        .digest("hex"),
      LOAN_ACCESS_TOKEN_EXPIRES_AT: new Date(
        Date.now() + 3600000,
      ).toISOString(),
      LOAN_WORKSPACE_ID: actor.workspaceId,
      LOAN_PRINCIPAL_ID: actor.principalId,
      LOAN_WHATSAPP_ENABLED: "true",
      LOAN_WHATSAPP_PROVIDER: "whap",
      WHAP_BASE_URL: "http://127.0.0.1:3310",
      WHAP_WEBHOOK_SECRET: secret,
      WHAP_ACCOUNTS_JSON: JSON.stringify([
        { accountId: "whap-account", workspaceId: actor.workspaceId },
      ]),
    });
    const id = randomUUID();
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { phone_number_id: "whap-account" },
                messages: [
                  {
                    id,
                    from: "919999999999",
                    type: "text",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    text: { body: "Please explain the next step" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const start = vi.spyOn(LoanJobWorker.prototype, "start");
    try {
      for (const role of ["api", "document-worker"] as const) {
        const app = await createLoanApplication(
          serverConfig.server,
          serverConfig.whatsapp,
          {
            workers: loadLoanWorkerConfig({
              LOAN_PROCESS_ROLE: role,
              LOAN_WORKER_POLL_MS: "100",
            }),
          },
        );
        try {
          if (role === "api") {
            const accepted = await app.http.inject({
              method: "POST",
              url: "/webhooks/loan-whatsapp/whap",
              payload,
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`,
              },
            });
            expect(accepted.statusCode).toBe(200);
            expect(
              (await workspace.listMessages(actor, { contactId: "customer" }))
                .messages,
            ).toHaveLength(1);
          }
          expect(start).not.toHaveBeenCalled();
          expect(
            (
              await admin.query(
                "SELECT state FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$2",
                [actor.workspaceId, id],
              )
            ).rows,
          ).toEqual([{ state: "PENDING" }]);
        } finally {
          await app.close();
        }
      }
      const worker = await createLoanApplication(
        serverConfig.server,
        serverConfig.whatsapp,
        {
          workers: loadLoanWorkerConfig({
            LOAN_PROCESS_ROLE: "messaging-worker",
            LOAN_WORKER_POLL_MS: "100",
          }),
        },
      );
      try {
        expect(start).toHaveBeenCalledTimes(1);
        await vi.waitFor(
          async () => {
            expect(
              (
                await admin.query(
                  "SELECT state FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$2",
                  [actor.workspaceId, id],
                )
              ).rows,
            ).toEqual([{ state: "DONE" }]);
          },
          { timeout: 3000 },
        );
      } finally {
        await worker.close();
      }
    } finally {
      start.mockRestore();
    }
  });
  it("marks only the admitted campaign lead replied once and fences stale workspace saves", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const before = await workspace.load(actor);
    const incoming = message();
    expect(await service.admit(actor, incoming)).toMatchObject({
      status: "ADMITTED",
      duplicate: false,
    });
    const after = await workspace.load(actor);
    expect(after.revision).toBe(before.revision + 1);
    expect(
      after.data.campaigns.map((campaign) => campaign.leads[0]!.replied),
    ).toEqual([true, false]);
    expect(after.data.campaigns[0]!.leads[0]!.delivery).toBe("Pending");
    await expect(
      workspace.save(actor, {
        expectedRevision: before.revision,
        data: before.data,
      }),
    ).rejects.toMatchObject({ code: "LOAN_WORKSPACE_REVISION_CONFLICT" });
    await service.admit(actor, incoming);
    await service.admit(actor, message());
    expect((await workspace.load(actor)).revision).toBe(after.revision);
    await service.activate(actor, activation("campaign-b", "1"));
    await service.admit(actor, message());
    const latest = await workspace.load(actor);
    expect(latest.revision).toBe(after.revision + 1);
    expect(
      latest.data.campaigns.map((campaign) => campaign.leads[0]!.replied),
    ).toEqual([true, true]);
  });
  it("replaces participation, preserves loan/campaign state, and cannot reactivate by command replay", async () => {
    const actor = await fixture();
    const first = activation("campaign-a", "0");
    expect(await service.activate(actor, first)).toMatchObject({
      bindingVersion: "1",
      campaignId: "campaign-a",
      leadId: "lead-a",
    });
    const incoming = await service.admit(actor, message());
    await service.activate(actor, activation("campaign-b", "1"));
    expect(await service.verifyAdmission(actor, incoming.identity!)).toBe(
      false,
    );
    expect(await service.activate(actor, first)).toMatchObject({
      bindingVersion: "1",
    });
    const current = await admin.query(
      "SELECT campaign_id,binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(current.rows).toEqual([
      { campaign_id: "campaign-b", binding_version: "2" },
    ]);
    const data = (await workspace.load(actor)).data;
    expect(data.campaigns.map((c) => c.status)).toEqual(["Active", "Active"]);
    expect(data.applications.map((l) => l.stage)).toEqual([
      "New enquiry",
      "New enquiry",
    ]);
    expect(
      (await service.admit(actor, message(incoming.admissionId))).identity
        ?.campaignId,
    ).toBe("campaign-b");
  });
  it("serializes concurrent activations using the expected binding version", async () => {
    const actor = await fixture();
    const results = await Promise.allSettled([
      service.activate(actor, activation("campaign-a", "0")),
      service.activate(actor, activation("campaign-b", "0")),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const count = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM loan.whatsapp_bindings WHERE workspace_id=$1 AND active",
      [actor.workspaceId],
    );
    expect(count.rows[0]!.n).toBe(1);
  });
  it("deduplicates concurrent provider replay and rejects changed content", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const incoming = message();
    const results = await Promise.all([
      service.admit(actor, incoming),
      service.admit(actor, incoming),
    ]);
    expect(new Set(results.map((r) => r.admissionId)).size).toBe(1);
    expect(results.filter((r) => r.duplicate)).toHaveLength(1);
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toHaveLength(1);
    await expect(
      service.admit(
        actor,
        message(incoming.providerMessageId, "different content"),
      ),
    ).rejects.toMatchObject({ code: "LOAN_WHATSAPP_MESSAGE_CONFLICT" });
  });
  it("claims one consumer, preserves ingress on failure, and resumes exact retry", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const build = vi.fn(
      async (_actor: ActorContext, identity: LoanWhatsappAdmittedIdentity) => {
        const saved = await workspace.listMessages(actor, {
          contactId: "customer",
        });
        expect(saved.messages.map((m) => m.id)).toContain(
          identity.inboundMessageId,
        );
        return { disposition: "READY" };
      },
    );
    build.mockRejectedValueOnce(
      Object.assign(new Error("source changed during context build"), {
        code: "LOAN_CONTEXT_SOURCE_CHANGED",
        retryable: true,
      }),
    );
    const handler = new LoanWhatsappIncomingHandler(
      service,
      { build },
      async () => actor,
    );
    const incoming = message();
    await expect(
      handler.receive(incoming, actor.requestId, actor.traceId),
    ).rejects.toMatchObject({ code: "LOAN_WHATSAPP_CONTEXT_FAILED" });
    const results = await Promise.allSettled([
      handler.receive(incoming, actor.requestId, actor.traceId),
      handler.receive(incoming, actor.requestId, actor.traceId),
    ]);
    expect(
      results.some(
        (r) => r.status === "fulfilled" && r.value.status === "COMPLETED",
      ),
    ).toBe(true);
    expect(build).toHaveBeenCalledTimes(2);
    expect(
      (await workspace.listMessages(actor, { contactId: "customer" })).messages,
    ).toHaveLength(1);
    await handler.receive(incoming, actor.requestId, actor.traceId);
    expect(build).toHaveBeenCalledTimes(2);
  });
  it("suppresses context completion if a campaign changes during the build", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const handler = new LoanWhatsappIncomingHandler(
      service,
      {
        build: async () => {
          await service.activate(actor, activation("campaign-b", "1"));
          return { disposition: "READY" };
        },
      },
      async () => actor,
    );
    expect(
      await handler.receive(message(), actor.requestId, actor.traceId),
    ).toMatchObject({ status: "SUPPRESSED", reason: "STALE_BINDING" });
  });
  it("preserves inbound while human takeover or withdrawn consent suppress automation", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    await workspace.appendMessage(actor, {
      id: randomUUID(),
      contactId: "customer",
      direction: "note",
      sender: "Advisor",
      text: "Conversation assigned to advisor Test.",
      at: new Date().toISOString(),
    });
    expect(await service.admit(actor, message())).toMatchObject({
      status: "SUPPRESSED",
      reason: "HUMAN_TAKEOVER",
    });
    const stopped = await service.admit(actor, message(randomUUID(), "STOP"));
    expect(stopped).toMatchObject({
      status: "SUPPRESSED",
      reason: "OPTED_OUT",
    });
    const snapshot = await workspace.load(actor);
    expect(snapshot.data.contacts[0]?.consent).toBe("Opted out");
    expect(
      snapshot.data.campaigns.every((campaign) => !campaign.leads[0]!.replied),
    ).toBe(true);
    expect(snapshot.revision).toBe(2);
    expect(await service.admit(actor, message())).toMatchObject({
      status: "SUPPRESSED",
      reason: "CONSENT_REQUIRED",
    });
  });
  it.each([1, 2] as const)(
    "resumes only the original committed round-%i handoff after a crash before its acknowledgment",
    async (round) => {
      const f = await committedHandoff({ round });
      expect(await service.verifyAdmission(f.actor, f.identity)).toBe(false);
      expect(await service.admit(f.actor, message())).toMatchObject({
        status: "SUPPRESSED",
        reason: "HUMAN_TAKEOVER",
      });
      await admin.query(
        "UPDATE loan.whatsapp_admissions SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND admission_id=$2",
        [f.actor.workspaceId, f.identity.admissionId],
      );
      const resumed = await service.claim(f.actor, f.identity);
      expect(resumed).not.toBeNull();
      expect(await service.finish(f.actor, f.identity, f.token, "FAILED")).toBe(
        false,
      );
      expect(
        await service.finish(
          f.actor,
          f.identity,
          resumed!,
          "FAILED",
          "CONTEXT_BUILD_FAILED",
        ),
      ).toBe(true);
      expect(
        await service.readAdmission(f.actor, f.identity.admissionId),
      ).toMatchObject({ status: "FAILED" });
      const retried = await service.claim(f.actor, f.identity);
      expect(retried).not.toBeNull();
      await saveHandoffDelivery(f, "SENT");
      expect(
        await service.finish(
          f.actor,
          f.identity,
          retried!,
          "COMPLETED",
          "RESPONSE_SENT",
        ),
      ).toBe(true);
      expect(
        await service.readAdmission(f.actor, f.identity.admissionId),
      ).toMatchObject({ status: "COMPLETED", reason: "RESPONSE_SENT" });
    },
  );
  it("finishes a confirmed acknowledgment after a crash without re-entering generation or delivery", async () => {
    const f = await committedHandoff();
    await saveHandoffDelivery(f, "SENT");
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND admission_id=$2",
      [f.actor.workspaceId, f.identity.admissionId],
    );
    const token = await service.claim(f.actor, f.identity);
    expect(token).not.toBeNull();
    expect(
      await service.finish(
        f.actor,
        f.identity,
        token!,
        "COMPLETED",
        "RESPONSE_SENT",
      ),
    ).toBe(true);
    const saved = await admin.query(
      "SELECT status,provider_message_id FROM loan.response_outbox WHERE workspace_id=$1 AND turn_id=$2",
      [f.actor.workspaceId, f.turnId],
    );
    expect(saved.rows).toEqual([
      { status: "SENT", provider_message_id: "handoff-ack-provider-id" },
    ]);
  });
  it.each(["SENDING", "UNKNOWN"] as const)(
    "does not resume an ambiguous %s handoff acknowledgment",
    async (status) => {
      const f = await committedHandoff();
      await saveHandoffDelivery(f, status);
      expect(await service.claim(f.actor, f.identity)).toBeNull();
      expect(
        await service.readAdmission(f.actor, f.identity.admissionId),
      ).toMatchObject({ status: "SUPPRESSED", reason: "HUMAN_TAKEOVER" });
      expect(
        (
          await admin.query(
            "SELECT status FROM loan.response_outbox WHERE workspace_id=$1 AND turn_id=$2",
            [f.actor.workspaceId, f.turnId],
          )
        ).rows,
      ).toEqual([{ status }]);
    },
  );
  it.each([
    "record_contact_opt_out",
    "close_lead",
    "rejected",
    "wrong-note",
    "wrong-execution",
  ])("does not grant the acknowledgment exception for %s", async (caseName) => {
    const f = await committedHandoff({ invalid: caseName });
    expect(await service.claim(f.actor, f.identity)).toBeNull();
    expect(
      await service.readAdmission(f.actor, f.identity.admissionId),
    ).toMatchObject({ status: "SUPPRESSED", reason: "HUMAN_TAKEOVER" });
  });
  it.each(["campaign", "agent", "lead", "consent"])(
    "preserves the %s eligibility fence when resuming an own handoff",
    async (changed) => {
      const f = await committedHandoff();
      const saved = await workspace.load(f.actor);
      if (changed === "campaign") saved.data.campaigns[0]!.status = "Paused";
      if (changed === "agent") saved.data.agents[0]!.active = false;
      if (changed === "lead") saved.data.applications[0]!.stage = "Closed";
      if (changed === "consent") saved.data.contacts[0]!.consent = "Opted out";
      await workspace.save(f.actor, {
        expectedRevision: saved.revision,
        data: saved.data,
      });
      expect(await service.claim(f.actor, f.identity)).toBeNull();
      expect(
        await service.readAdmission(f.actor, f.identity.admissionId),
      ).toMatchObject({
        status: "SUPPRESSED",
        reason: {
          campaign: "CAMPAIGN_INACTIVE",
          agent: "AGENT_INACTIVE",
          lead: "LEAD_CLOSED",
          consent: "CONSENT_REQUIRED",
        }[changed],
      });
    },
  );
  it("does not finish a handoff as completed before delivery or after a newer takeover", async () => {
    const pending = await committedHandoff();
    expect(
      await service.finish(
        pending.actor,
        pending.identity,
        pending.token,
        "COMPLETED",
        "RESPONSE_SENT",
      ),
    ).toBe(false);
    const newer = await committedHandoff();
    await saveHandoffDelivery(newer, "SENT");
    await workspace.appendMessage(newer.actor, {
      id: randomUUID(),
      contactId: "customer",
      direction: "note",
      sender: "Advisor",
      text: "Conversation assigned to advisor Another.",
      at: new Date().toISOString(),
    });
    expect(await service.claim(newer.actor, newer.identity)).toBeNull();
  });
  it("marks a quote of the old campaign without reactivating it", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const old = message();
    await service.admit(actor, old);
    await service.activate(actor, activation("campaign-b", "1"));
    const next = message();
    expect(
      await service.admit(actor, {
        ...next,
        quotedProviderMessageId: old.providerMessageId,
      }),
    ).toMatchObject({
      topicMismatch: true,
      identity: { campaignId: "campaign-b", bindingVersion: "2" },
    });
  });
  it("recovers an expired processing lease and fences the old claimant", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const admitted = await service.admit(actor, message());
    const first = await service.claim(actor, admitted.identity!);
    expect(first).not.toBeNull();
    expect(await service.claim(actor, admitted.identity!)).toBeNull();
    await admin.query(
      "UPDATE loan.whatsapp_admissions SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND admission_id=$2",
      [actor.workspaceId, admitted.admissionId],
    );
    const second = await service.claim(actor, admitted.identity!);
    expect(second).not.toBeNull();
    expect(
      await service.finish(actor, admitted.identity!, first!, "COMPLETED"),
    ).toBe(false);
    expect(
      await service.finish(
        actor,
        admitted.identity!,
        second!,
        "COMPLETED",
        "CONTEXT_BUILT",
      ),
    ).toBe(true);
  });
  it("does not acknowledge a busy processing lease and does not let forged identities suppress genuine admission", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const input = message();
    const admitted = await service.admit(actor, input);
    expect(
      await service.claim(actor, {
        ...admitted.identity!,
        inboundMessageId: "forged",
      }),
    ).toBeNull();
    expect(
      await service.readAdmission(actor, admitted.admissionId),
    ).toMatchObject({ status: "ADMITTED", reason: null });
    const token = await service.claim(actor, admitted.identity!);
    expect(token).not.toBeNull();
    expect(
      await service.finish(
        actor,
        { ...admitted.identity!, campaignId: "forged" },
        token!,
        "COMPLETED",
      ),
    ).toBe(false);
    expect(
      await service.readAdmission(actor, admitted.admissionId),
    ).toMatchObject({ status: "PROCESSING", reason: null });
    const build = vi.fn(async () => ({ disposition: "READY" }));
    const handler = new LoanWhatsappIncomingHandler(
      service,
      { build },
      async () => actor,
    );
    await expect(
      handler.receive(input, actor.requestId, actor.traceId),
    ).rejects.toMatchObject({
      code: "LOAN_WHATSAPP_PROCESSING_BUSY",
      retryable: true,
    });
    expect(build).not.toHaveBeenCalled();
  });
  it("never treats an unrecognized quote as current-campaign evidence", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    expect(
      await service.admit(actor, {
        ...message(),
        quotedProviderMessageId: "unknown-old-outbound",
      }),
    ).toMatchObject({ topicMismatch: true });
  });
  it("rechecks a closed lead at claim and preserves its original input attribution", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const admitted = await service.admit(actor, message());
    const saved = await workspace.load(actor);
    saved.data.applications[0]!.stage = "Closed";
    await workspace.save(actor, {
      expectedRevision: saved.revision,
      data: saved.data,
    });
    expect(await service.claim(actor, admitted.identity!)).toBeNull();
    expect(await service.verifyAdmission(actor, admitted.identity!)).toBe(
      false,
    );
    const rows = await admin.query(
      "SELECT status,reason,campaign_id FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND admission_id=$2",
      [actor.workspaceId, admitted.admissionId],
    );
    expect(rows.rows).toEqual([
      {
        status: "SUPPRESSED",
        reason: "LEAD_CLOSED",
        campaign_id: "campaign-a",
      },
    ]);
  });
  it("deactivates without reviving previous participation and retains original admission", async () => {
    const actor = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    const incoming = message();
    const old = await service.admit(actor, incoming);
    await service.deactivate(actor, {
      activationId: randomUUID(),
      contactId: "customer",
      expectedBindingVersion: "1",
    });
    expect(await service.admit(actor, incoming)).toMatchObject({
      admissionId: old.admissionId,
      duplicate: true,
      identity: { bindingVersion: "1" },
      status: "SUPPRESSED",
    });
    expect(await service.admit(actor, message())).toMatchObject({
      identity: null,
      reason: "NO_ACTIVE_BINDING",
    });
  });
  it("fails closed for ambiguous legacy audience and ambiguous sender phones", async () => {
    const actor = await fixture();
    const saved = await workspace.load(actor);
    delete saved.data.campaigns[0]!.leads[0]!.applicationId;
    await workspace.save(actor, {
      expectedRevision: saved.revision,
      data: saved.data,
    });
    await expect(
      service.activate(actor, activation("campaign-a", "0")),
    ).rejects.toMatchObject({ code: "LOAN_WHATSAPP_LEAD_AMBIGUOUS" });
    const snapshot = await workspace.load(actor);
    snapshot.data.contacts.push({
      ...snapshot.data.contacts[0]!,
      id: "duplicate",
    });
    await workspace.save(actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
    await expect(service.admit(actor, message())).rejects.toMatchObject({
      code: "LOAN_WHATSAPP_SENDER_UNRESOLVED",
    });
  });
  it("isolates identical sender/account/IDs across tenants and rejects forged admission scope", async () => {
    const actor = await fixture();
    const other = await fixture();
    await service.activate(actor, activation("campaign-a", "0"));
    await service.activate(other, activation("campaign-a", "0"));
    const incoming = message();
    const first = await service.admit(actor, incoming);
    const second = await service.admit(other, incoming);
    expect(first.admissionId).not.toBe(second.admissionId);
    expect(await service.verifyAdmission(other, first.identity!)).toBe(false);
    expect(
      await service.verifyAdmission(actor, {
        ...first.identity!,
        admittedThroughPosition: "999999",
      }),
    ).toBe(false);
    const rows = await sql`SELECT * FROM loan.whatsapp_admissions`.execute(
      database.database,
    );
    expect(rows.rows).toHaveLength(0);
    await expect(
      uow.withActor(other, (scope) =>
        sql`INSERT INTO loan.whatsapp_binding_history (workspace_id,activation_id,contact_id,campaign_id,lead_id,agent_id,binding_version,expected_binding_version,active,activated_by_principal_id)
      VALUES (${actor.workspaceId}::uuid,${randomUUID()}::uuid,'customer','campaign-a','lead-a','agent',2,1,true,${principal}::uuid)`.execute(
          tenantDatabase(scope),
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

/** Persist the durable boundaries left by a crash after tool commit, before the
 * response orchestrator copies the result. No model or provider is invoked. */
async function committedHandoff(
  options: { round?: 1 | 2; invalid?: string } = {},
) {
  const actor = await fixture();
  await service.activate(actor, activation("campaign-a", "0"));
  const admitted = await service.admit(
    actor,
    message(randomUUID(), "Please connect me to a human advisor"),
  );
  const identity = admitted.identity!;
  const token = (await service.claim(actor, identity))!;
  const context = await new PostgresLoanContextService(
    uow,
    {
      search: async () => ({
        status: "EMPTY",
        matches: [],
        sourceFingerprint: "handoff-test",
      }),
    },
    { now: () => new Date() },
    { next: () => randomUUID() },
  ).build(actor, identity);
  const turnId = randomUUID();
  const round = options.round ?? 1;
  const executionId =
    round === 2 || options.invalid === "wrong-execution"
      ? randomUUID()
      : turnId;
  const noteId = randomUUID();
  const result = {
    suppressReply: true,
    handoffMessageId: options.invalid === "wrong-note" ? randomUUID() : noteId,
    workspaceRevision: context.sources.workspaceRevision,
    summaryVersion: context.sources.summaryVersion,
    results: [
      {
        actionId: "handoff",
        tool: "handoff_to_advisor",
        status: options.invalid === "rejected" ? "REJECTED" : "APPLIED",
        code: "OK",
      },
    ],
  };
  if (["record_contact_opt_out", "close_lead"].includes(options.invalid ?? ""))
    result.results.push({
      actionId: "other",
      tool: options.invalid!,
      status: "APPLIED",
      code: "OK",
    });
  await admin.query(
    `INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status,context_json,model_output,continuation_context,continuation_output,continuation_execution_id)
     VALUES($1,$2,$3,'customer',$4,$5::jsonb,'{}'::jsonb,$6::jsonb,$7::jsonb,$8)`,
    [
      actor.workspaceId,
      turnId,
      identity.admissionId,
      round === 2 ? "ACTIONS_DONE" : "MODEL_READY",
      JSON.stringify(context),
      round === 2 ? JSON.stringify(context) : null,
      round === 2 ? "{}" : null,
      round === 2 ? executionId : null,
    ],
  );
  await workspace.appendMessage(actor, {
    id: noteId,
    contactId: "customer",
    direction: "note",
    sender: "System",
    text: "Conversation assigned to advisor Advisor. Customer requested a human advisor.",
    at: new Date().toISOString(),
  });
  await admin.query(
    `INSERT INTO loan.tool_executions(workspace_id,execution_id,admission_id,context_build_id,request_hash,result,executed_by_principal_id,round)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
    [
      actor.workspaceId,
      executionId,
      identity.admissionId,
      context.buildId,
      "a".repeat(64),
      JSON.stringify(result),
      principal,
      round,
    ],
  );
  return { actor, identity, token, turnId };
}

async function saveHandoffDelivery(
  f: Awaited<ReturnType<typeof committedHandoff>>,
  status: "SENT" | "SENDING" | "UNKNOWN",
) {
  await admin.query(
    `INSERT INTO loan.response_outbox(workspace_id,turn_id,outbound_message_id,account_id,recipient,reply_text,status,provider_message_id)
     VALUES($1,$2,$3,'whap-account','919999999999','Passed to an advisor.',$4,$5)`,
    [
      f.actor.workspaceId,
      f.turnId,
      randomUUID(),
      status,
      status === "SENT" ? "handoff-ack-provider-id" : null,
    ],
  );
  await admin.query(
    "UPDATE loan.response_turns SET status=$3 WHERE workspace_id=$1 AND turn_id=$2",
    [
      f.actor.workspaceId,
      f.turnId,
      status === "SENDING" ? "ACTIONS_DONE" : status,
    ],
  );
}

function activation(campaignId: string, expectedBindingVersion: string) {
  return {
    activationId: randomUUID(),
    contactId: "customer",
    campaignId,
    leadId: campaignId === "campaign-a" ? "lead-a" : "lead-b",
    expectedBindingVersion,
  };
}
function message(
  providerMessageId: string = randomUUID(),
  text = "Tell me about my loan",
): VerifiedWhatsappMessage {
  return {
    accountId: "whap-account",
    providerMessageId,
    sender: "919999999999",
    text,
    occurredAt: "2026-09-25T12:00:00.000Z",
    payloadHash: createHash("sha256")
      .update(JSON.stringify({ providerMessageId, text }))
      .digest("hex"),
  };
}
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
