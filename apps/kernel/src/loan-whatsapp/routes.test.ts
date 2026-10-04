import { createHmac } from "node:crypto";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import type { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { requirePermission } from "../http/authenticate.js";
import { installErrorHandler } from "../http/error-handler.js";
import type { LoanWhatsappIncomingHandler } from "./incoming-handler.js";
import {
  LOAN_WHATSAPP_WEBHOOK_PATH,
  registerLoanWhatsappBindingRoutes,
  registerLoanWhatsappWebhookRoutes,
} from "./routes.js";

const secret = "local-whap-test-secret-at-least-32-bytes";
const actor: ActorContext = {
  requestId: requestId("00000000-0000-7000-8000-000000000011"),
  traceId: traceId("00000000-0000-7000-8000-000000000012"),
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000013"),
  principalId: principalId("00000000-0000-7000-8000-000000000014"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: ["loan:read", "loan:write"],
  permissionsVersion: 1,
};
const command = {
  activationId: "00000000-0000-7000-8000-000000000099",
  contactId: "contact-1",
  campaignId: "campaign-1",
  leadId: "application-1",
  expectedBindingVersion: "0",
};
const value = {
  messaging_product: "whatsapp",
  metadata: { phone_number_id: "whap-account" },
  messages: [
    {
      id: "wamid.route-1",
      from: "919999999999",
      type: "text",
      timestamp: "1790337600",
      text: { body: "Hello 💬" },
    },
  ],
};
const payload = JSON.stringify(
  {
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value }] }],
  },
  null,
  2,
).replace("💬", "\\ud83d\\udcac");

function signedHeaders(body: string) {
  return {
    "content-type": "application/json",
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  };
}

describe("queued Whap acknowledgment", () => {
  it("acknowledges only committed storage without waiting for a model turn", async () => {
    const server = Fastify();
    server.decorateRequest("durbashRequestId", actor.requestId);
    server.decorateRequest("durbashTraceId", actor.traceId);
    let commit!: () => void;
    const stored = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const enqueue = vi.fn(async () => {
      await stored;
    });
    const receive = vi.fn();
    registerLoanWhatsappWebhookRoutes(server, {
      handler: { receive } as unknown as LoanWhatsappIncomingHandler,
      webhookSecret: secret,
      enqueue,
    });
    await server.ready();
    try {
      let acknowledged = false;
      const pending = server
        .inject({
          method: "POST",
          url: LOAN_WHATSAPP_WEBHOOK_PATH,
          payload,
          headers: signedHeaders(payload),
        })
        .then((response) => {
          acknowledged = true;
          return response;
        });
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      expect(acknowledged).toBe(false);
      expect(receive).not.toHaveBeenCalled();
      commit();
      const response = await pending;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ received: 1, queued: true });
    } finally {
      commit();
      await server.close();
    }
  });
  it("does not acknowledge a failed durable write or enqueue invalid signatures", async () => {
    const server = Fastify();
    server.decorateRequest("durbashRequestId", actor.requestId);
    server.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(server);
    const enqueue = vi.fn(async () => {
      throw applicationFailure({
        code: "QUEUE_STORAGE_UNAVAILABLE",
        category: "DEPENDENCY",
        retryable: true,
        safeMessage: "Storage will retry",
      });
    });
    registerLoanWhatsappWebhookRoutes(server, {
      handler: { receive: vi.fn() } as unknown as LoanWhatsappIncomingHandler,
      webhookSecret: secret,
      enqueue,
    });
    await server.ready();
    try {
      const unsigned = await server.inject({
        method: "POST",
        url: LOAN_WHATSAPP_WEBHOOK_PATH,
        payload,
        headers: { "content-type": "application/json" },
      });
      expect(unsigned.statusCode).toBe(401);
      expect(enqueue).not.toHaveBeenCalled();
      const failed = await server.inject({
        method: "POST",
        url: LOAN_WHATSAPP_WEBHOOK_PATH,
        payload,
        headers: signedHeaders(payload),
      });
      expect(failed.statusCode).toBe(503);
    } finally {
      await server.close();
    }
  });
});

describe("Whap HTTP routes", () => {
  let app: FastifyInstance;
  let receive: ReturnType<typeof vi.fn<LoanWhatsappIncomingHandler["receive"]>>;
  let activate: ReturnType<
    typeof vi.fn<PostgresLoanWhatsappService["activate"]>
  >;
  let deactivate: ReturnType<
    typeof vi.fn<PostgresLoanWhatsappService["deactivate"]>
  >;

  beforeEach(async () => {
    app = Fastify({ logger: false, trustProxy: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    receive = vi
      .fn<LoanWhatsappIncomingHandler["receive"]>()
      .mockResolvedValue({
        admissionId: "admission-1",
        status: "COMPLETED",
        reason: "CONTEXT_BUILT",
        duplicate: false,
      });
    activate = vi
      .fn<PostgresLoanWhatsappService["activate"]>()
      .mockResolvedValue({
        ...command,
        agentId: "agent-1",
        bindingVersion: "1",
        active: true,
      });
    deactivate = vi
      .fn<PostgresLoanWhatsappService["deactivate"]>()
      .mockResolvedValue({
        ...command,
        agentId: "agent-1",
        bindingVersion: "2",
        active: false,
      });
    registerLoanWhatsappWebhookRoutes(app, {
      handler: { receive } as unknown as LoanWhatsappIncomingHandler,
      webhookSecret: secret,
    });
    registerLoanWhatsappBindingRoutes(app, {
      service: {
        activate,
        deactivate,
      } as unknown as PostgresLoanWhatsappService,
      authenticate: async (request) => {
        if (
          !["Bearer owner", "Bearer reader"].includes(
            request.headers.authorization ?? "",
          )
        ) {
          throw applicationFailure({
            code: "AUTHENTICATION_REQUIRED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Authentication required",
          });
        }
        request.actor =
          request.headers.authorization === "Bearer reader"
            ? { ...actor, grantedPermissions: ["loan:read"] }
            : actor;
      },
      requireLoanWorkspaceWrite: requirePermission("loan:write"),
    });
    // A normal JSON route must keep using parsed objects outside webhook encapsulation.
    app.post("/normal-json", async (request) => ({
      isBuffer: Buffer.isBuffer(request.body),
      body: request.body,
    }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("verifies exact signed raw bytes and forwards only verified identity", async () => {
    const response = await app.inject({
      method: "POST",
      url: LOAN_WHATSAPP_WEBHOOK_PATH,
      payload,
      headers: signedHeaders(payload),
    });
    expect(response.statusCode).toBe(200);
    expect(receive).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "whap-account",
        providerMessageId: "wamid.route-1",
        sender: "919999999999",
        text: "Hello 💬",
      }),
      actor.requestId,
      actor.traceId,
    );
    const normal = await app.inject({
      method: "POST",
      url: "/normal-json",
      payload: { hello: "world" },
    });
    expect(normal.json()).toEqual({
      isBuffer: false,
      body: { hello: "world" },
    });
  });

  it("rejects invalid signatures and oversized or malformed bodies before dispatch", async () => {
    const unsigned = await app.inject({
      method: "POST",
      url: LOAN_WHATSAPP_WEBHOOK_PATH,
      payload,
      headers: { "content-type": "application/json" },
    });
    expect(unsigned.statusCode).toBe(401);
    const tampered = await app.inject({
      method: "POST",
      url: LOAN_WHATSAPP_WEBHOOK_PATH,
      payload: payload + " ",
      headers: signedHeaders(payload),
    });
    expect(tampered.statusCode).toBe(401);
    const malformed = await app.inject({
      method: "POST",
      url: LOAN_WHATSAPP_WEBHOOK_PATH,
      payload: "bad-json",
      headers: signedHeaders("bad-json"),
    });
    expect(malformed.statusCode).toBe(400);
    const huge = "a".repeat(65_537);
    const oversized = await app.inject({
      method: "POST",
      url: LOAN_WHATSAPP_WEBHOOK_PATH,
      payload: huge,
      headers: signedHeaders(huge),
    });
    expect(oversized.statusCode).toBe(413);
    expect(receive).not.toHaveBeenCalled();
  });

  it("denies non-loopback requests, forwarded spoofing, and caller scope query parameters", async () => {
    for (const remoteAddress of ["192.0.2.10", "10.0.0.2"]) {
      const remote = await app.inject({
        method: "POST",
        url: LOAN_WHATSAPP_WEBHOOK_PATH,
        remoteAddress,
        payload,
        headers: { ...signedHeaders(payload), "x-forwarded-for": "127.0.0.1" },
      });
      expect(remote.statusCode).toBe(403);
    }
    const scoped = await app.inject({
      method: "POST",
      url: `${LOAN_WHATSAPP_WEBHOOK_PATH}?workspaceId=other`,
      payload,
      headers: signedHeaders(payload),
    });
    expect(scoped.statusCode).toBe(400);
    expect(receive).not.toHaveBeenCalled();
  });

  it("requires authentication and write permission for explicit activation", async () => {
    for (const [authorization, status] of [
      ["", 401],
      ["Bearer reader", 403],
    ] as const) {
      const denied = await app.inject({
        method: "POST",
        url: "/api/v1/loan-workspace/whatsapp/activate",
        payload: command,
        headers: { authorization },
      });
      expect(denied.statusCode).toBe(status);
    }
    expect(activate).not.toHaveBeenCalled();
    const allowed = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace/whatsapp/activate",
      payload: command,
      headers: { authorization: "Bearer owner" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(activate).toHaveBeenCalledWith(actor, command);
  });

  it("rejects invented workspace/agent scope and invalid binding epochs", async () => {
    for (const extra of [
      { workspaceId: "other" },
      { agentId: "agent-2" },
      { expectedBindingVersion: 1 },
      { expectedBindingVersion: "-1" },
      { expectedBindingVersion: "01" },
      { activationId: "bad-id" },
    ]) {
      const rejected = await app.inject({
        method: "POST",
        url: "/api/v1/loan-workspace/whatsapp/activate",
        payload: { ...command, ...extra },
        headers: { authorization: "Bearer owner" },
      });
      expect(rejected.statusCode).toBe(400);
    }
    expect(activate).not.toHaveBeenCalled();
  });

  it("requires an explicit version to deactivate the current binding", async () => {
    const input = {
      activationId: command.activationId,
      contactId: command.contactId,
      expectedBindingVersion: "1",
    };
    const allowed = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace/whatsapp/deactivate",
      payload: input,
      headers: { authorization: "Bearer owner" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(deactivate).toHaveBeenCalledWith(actor, input);
  });
});
