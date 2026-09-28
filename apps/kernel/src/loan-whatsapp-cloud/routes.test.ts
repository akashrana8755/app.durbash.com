import Fastify, { type FastifyInstance } from "fastify";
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
    validate = vi.fn(),
    sendTest = vi.fn(),
    activate = vi.fn(),
    deactivate = vi.fn(),
    revealVerifyToken = vi.fn(),
    templates = vi.fn();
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
    app = Fastify();
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    registerLoanWhatsappCloudRoutes(app, {
      service: {
        get,
        save,
        validate,
        sendTest,
        activate,
        deactivate,
        revealVerifyToken,
        templates,
        importTemplate: vi.fn(),
        resolveForRuntime: vi.fn(),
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
      ["PUT", "", candidate],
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
});
