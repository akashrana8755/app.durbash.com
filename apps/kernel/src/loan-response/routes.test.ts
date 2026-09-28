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
import { requirePermission } from "../http/authenticate.js";
import { installErrorHandler } from "../http/error-handler.js";
import { registerLoanResponseRoutes } from "./routes.js";
const id = "00000000-0000-7000-8000-000000000010";
const actor: ActorContext = {
  workspaceId: workspaceId(id),
  principalId: principalId(id),
  requestId: requestId(id),
  traceId: traceId(id),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: ["loan:read", "loan:write"],
  permissionsVersion: 1,
};
describe("response status and reconciliation HTTP boundary", () => {
  let app: FastifyInstance;
  const getTurn = vi.fn(async () => ({ turnId: id, status: "UNKNOWN" }));
  const reconcile = vi.fn(async () => ({ turnId: id, status: "SENT" }));
  beforeEach(async () => {
    vi.clearAllMocks();
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    registerLoanResponseRoutes(app, {
      service: { getTurn, reconcile },
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw applicationFailure({
            code: "AUTHENTICATION_REQUIRED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Authentication required",
          });
        request.actor =
          request.headers.authorization === "Bearer operator"
            ? { ...actor, membershipRole: "OPERATOR" }
            : actor;
      },
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });
  it("requires authentication and prevents invalid identifiers", async () => {
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/loan-responses/${id}` }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-responses/bad",
          headers: { authorization: "Bearer owner" },
        })
      ).statusCode,
    ).toBe(400);
    expect(getTurn).not.toHaveBeenCalled();
  });
  it("serves uncached response status for the authenticated workspace", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/loan-responses/${id}`,
      headers: { authorization: "Bearer owner" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(getTurn).toHaveBeenCalledWith(actor, id);
  });
  it("requires owner role to reconcile delivery", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/loan-responses/${id}/reconcile`,
      headers: { authorization: "Bearer operator" },
      payload: {
        reconciliationId: id,
        outcome: "CANCELLED",
        reason: "Observed no delivery",
      },
    });
    expect(response.statusCode).toBe(403);
    expect(reconcile).not.toHaveBeenCalled();
  });
  it("does not accept a workspace or replacement message from the request", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/loan-responses/${id}/reconcile`,
      headers: { authorization: "Bearer owner" },
      payload: {
        reconciliationId: id,
        outcome: "CANCELLED",
        reason: "Observed no delivery",
        workspaceId: id,
        reply: "Send a new message",
      },
    });
    expect(response.statusCode).toBe(400);
    expect(reconcile).not.toHaveBeenCalled();
  });
  it("passes an owner attestation without exposing resend controls", async () => {
    const payload = {
      reconciliationId: id,
      outcome: "CONFIRMED_SENT",
      providerMessageId: "verified-id",
      reason: "Matching reply observed in simulator",
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/loan-responses/${id}/reconcile`,
      headers: { authorization: "Bearer owner" },
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(reconcile).toHaveBeenCalledWith(actor, { ...payload, turnId: id });
  });
});
