import Fastify, { type FastifyInstance } from "fastify";
import { Agent, request as httpRequest } from "node:http";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { installErrorHandler } from "../http/error-handler.js";
import { registerLoanWhatsappCloudRoutes } from "./routes.js";
import type { LoanWhatsappCloudService } from "./contracts.js";
import { CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS } from "./timeouts.js";
const actor: ActorContext = {
  requestId: requestId("00000000-0000-7000-8000-000000000011"),
  traceId: traceId("00000000-0000-7000-8000-000000000012"),
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000013"),
  principalId: principalId("00000000-0000-7000-8000-000000000014"),
  principalType: "HUMAN",
  authenticationMethod: "OIDC",
  membershipRole: "OWNER",
  grantedPermissions: ["loan:read", "staff:owner"],
  permissionsVersion: 1,
};
const candidate = {
  revision: 0,
  phoneNumberId: "123456",
  wabaId: "234567",
  appId: "345678",
  accessToken: "private-test-token-123456",
  appSecret: "private-test-app-secret-123456",
};
describe("WhatsApp Cloud owner control-plane routes", () => {
  let app: FastifyInstance;
  const get = vi.fn(),
    save = vi.fn(),
    replace = vi.fn(),
    validate = vi.fn(),
    sendTest = vi.fn(),
    activate = vi.fn(),
    deactivate = vi.fn(),
    revealVerifyToken = vi.fn(),
    templates = vi.fn(),
    submitTemplate = vi.fn(),
    refreshTemplates = vi.fn(),
    uploadTemplateSample = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    get.mockResolvedValue({ revision: 0, tokenLast4: null });
    save.mockResolvedValue({ revision: 1, tokenLast4: "3456" });
    validate.mockResolvedValue({ success: true });
    sendTest.mockResolvedValue({ success: true });
    activate.mockResolvedValue({ enabled: true });
    deactivate.mockResolvedValue({ enabled: false });
    revealVerifyToken.mockResolvedValue({
      verifyToken: "owner-only",
      revision: 1,
    });
    templates.mockResolvedValue({ templates: [] });
    submitTemplate.mockResolvedValue({ templateId: "draft-1", updated: 1 });
    refreshTemplates.mockResolvedValue({ updated: 2 });
    uploadTemplateSample.mockResolvedValue({ handle: "sample-handle" });
    app = Fastify({ connectionTimeout: 50, keepAliveTimeout: 5000 });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    registerLoanWhatsappCloudRoutes(app, {
      service: {
        get,
        save,
        replace,
        validate,
        sendTest,
        activate,
        deactivate,
        revealVerifyToken,
        templates,
        submitTemplate,
        refreshTemplates,
        uploadTemplateSample,
        importTemplate: vi.fn(),
        resolveForRuntime: vi.fn(),
        resolveForWebhook: vi.fn(),
        markWebhookVerified: vi.fn(),
      } satisfies LoanWhatsappCloudService,
      authenticate: async (request) => {
        if (request.headers["authorization"] !== "owner")
          throw applicationFailure({
            code: "UNAUTHENTICATED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Sign in.",
          });
        request.actor = actor;
      },
    });
  });
  afterEach(async () => app.close());
  it("authenticates every control-plane route", async () => {
    for (const [method, path, payload] of [
      ["GET", "", undefined],
      ["GET", "/templates", undefined],
      ["POST", "/templates/import", { revision: 1, templateId: "12345" }],
      ["POST", "/templates/submit", { templateId: "draft-1" }],
      ["POST", "/templates/refresh", {}],
      [
        "POST",
        "/templates/sample",
        { fileName: "sample.pdf", mimeType: "application/pdf", base64: "cGRm" },
      ],
      ["PUT", "", candidate],
      [
        "POST",
        "/replace",
        { ...candidate, connectionId: "00000000-0000-4000-8000-000000000001" },
      ],
      ["POST", "/validate", { revision: 1 }],
      [
        "POST",
        "/test-message",
        {
          revision: 1,
          recipient: "919999999999",
          templateName: "hello_world",
          language: "en_US",
        },
      ],
      ["POST", "/activate", { revision: 1, campaignIds: ["campaign"] }],
      ["POST", "/deactivate", { revision: 1 }],
      ["POST", "/verify-token", undefined],
    ] as const) {
      const response = await app.inject({
        method,
        url: `/api/v1/loan-whatsapp-cloud${path}`,
        ...(payload ? { payload } : {}),
      });
      expect(response.statusCode).toBe(401);
    }
    expect(get).not.toHaveBeenCalled();
    expect(revealVerifyToken).not.toHaveBeenCalled();
    expect(sendTest).not.toHaveBeenCalled();
  });
  it("forwards lifecycle operations through the authenticated Owner context", async () => {
    const headers = { authorization: "owner" };
    for (const [path, payload, expected] of [
      [
        "submit",
        { templateId: "draft-1" },
        { templateId: "draft-1", updated: 1 },
      ],
      ["refresh", {}, { updated: 2 }],
      [
        "sample",
        { fileName: "sample.pdf", mimeType: "application/pdf", base64: "cGRm" },
        { handle: "sample-handle" },
      ],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/loan-whatsapp-cloud/templates/${path}`,
        headers,
        payload,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual(expected);
    }
    expect(submitTemplate).toHaveBeenCalledWith(actor, {
      templateId: "draft-1",
    });
    expect(refreshTemplates).toHaveBeenCalledWith(actor, {});
    expect(uploadTemplateSample).toHaveBeenCalledWith(actor, {
      fileName: "sample.pdf",
      mimeType: "application/pdf",
      base64: "cGRm",
    });
    for (const payload of [
      {
        fileName: "../private.pdf",
        mimeType: "application/pdf",
        base64: "cGRm",
      },
      { fileName: "sample.html", mimeType: "text/html", base64: "cGRm" },
    ]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/loan-whatsapp-cloud/templates/sample",
            headers,
            payload,
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(uploadTemplateSample).toHaveBeenCalledTimes(1);
  });
  it("uses actor context and never caches settings or the explicit token reveal", async () => {
    const headers = { authorization: "owner" };
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/loan-whatsapp-cloud",
      headers,
      payload: candidate,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.headers["cache-control"]).toBe("no-store");
    expect(save).toHaveBeenCalledWith(actor, candidate);
    expect(saved.body).not.toContain(candidate.accessToken);
    const revealed = await app.inject({
      method: "POST",
      url: "/api/v1/loan-whatsapp-cloud/verify-token",
      headers,
    });
    expect(revealed.json()).toEqual({ verifyToken: "owner-only", revision: 1 });
    expect(revealed.headers["cache-control"]).toBe("no-store");
  });
  it("requires an exact predecessor and explicit token for replacement", async () => {
    const headers = { authorization: "owner" };
    const replacement = {
      ...candidate,
      connectionId: "00000000-0000-4000-8000-000000000001",
    };
    replace.mockResolvedValue({ revision: 2, enabled: false, campaignIds: [] });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-whatsapp-cloud/replace",
      headers,
      payload: replacement,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(replace).toHaveBeenCalledWith(actor, replacement);
    for (const payload of [
      { ...replacement, accessToken: undefined },
      { ...replacement, connectionId: "wrong" },
      { ...replacement, enabled: true },
      { ...replacement, campaignIds: ["old"] },
    ]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/loan-whatsapp-cloud/replace",
            headers,
            payload,
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(replace).toHaveBeenCalledTimes(1);
  });
  it("rejects client-controlled routing, Graph version, verification state and invalid destinations", async () => {
    const headers = { authorization: "owner" };
    for (const invalid of [
      { ...candidate, workspaceId: "different" },
      { ...candidate, graphVersion: "v99.0" },
      { ...candidate, enabled: true },
      { ...candidate, webhookVerifiedAt: "now" },
      { ...candidate, accessToken: "short" },
    ])
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/v1/loan-whatsapp-cloud",
            headers,
            payload: invalid,
          })
        ).statusCode,
      ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-whatsapp-cloud/test-message",
          headers,
          payload: {
            revision: 1,
            recipient: "localhost",
            templateName: "hello_world",
            language: "en_US",
          },
        })
      ).statusCode,
    ).toBe(400);
    for (const campaignIds of [[], ["same", "same"]])
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/loan-whatsapp-cloud/activate",
            headers,
            payload: { revision: 1, campaignIds },
          })
        ).statusCode,
      ).toBe(400);
    expect(save).not.toHaveBeenCalled();
    expect(sendTest).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("keeps an authenticated slow test send open and restores the ordinary timeout on the same socket", async () => {
    const observed: { route: string; timeout: number | undefined }[] = [];
    const completedTimeouts: (number | undefined)[] = [];
    app.addHook("preHandler", async (request) => {
      observed.push({
        route: request.routeOptions.url!,
        timeout: request.raw.socket.timeout,
      });
    });
    app.addHook("onSend", async (request, _reply, payload) => {
      completedTimeouts.push(request.raw.socket.timeout);
      return payload;
    });
    sendTest.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { success: true };
    });
    get.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { revision: 0 };
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const sockets: unknown[] = [];
    const request = (path: string, payload?: object) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const body = payload ? JSON.stringify(payload) : undefined;
        const outgoing = httpRequest(
          `${origin}/api/v1/loan-whatsapp-cloud${path}`,
          {
            agent,
            method: payload ? "POST" : "GET",
            headers: {
              authorization: "owner",
              ...(body
                ? {
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(body),
                  }
                : {}),
            },
          },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              text += chunk;
            });
            response.on("end", () =>
              resolve({ status: response.statusCode!, body: text }),
            );
          },
        );
        outgoing.on("socket", (socket) => sockets.push(socket));
        outgoing.on("error", reject);
        outgoing.end(body);
      });
    try {
      expect(
        await request("/test-message", {
          revision: 1,
          recipient: "919999999999",
          templateName: "hello_world",
          language: "en_US",
        }),
      ).toEqual({ status: 200, body: '{"success":true}' });
      expect(sendTest).toHaveBeenCalledOnce();
      await expect(request("")).rejects.toMatchObject({ code: "ECONNRESET" });
      expect(sockets[1]).toBe(sockets[0]);
      expect(observed).toEqual([
        { route: "/api/v1/loan-whatsapp-cloud/test-message", timeout: 50 },
        { route: "/api/v1/loan-whatsapp-cloud", timeout: 50 },
      ]);
      expect(completedTimeouts[0]).toBe(CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS);
    } finally {
      agent.destroy();
    }
  });
});
