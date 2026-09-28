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
import { requirePermission } from "../http/authenticate.js";
import { installErrorHandler } from "../http/error-handler.js";
import { registerAdvisorQueueRoutes } from "./advisor-queue-routes.js";
import type { AdvisorQueueService } from "./advisor-queue.js";

const id = "00000000-0000-7000-8000-000000000010";
const actor: ActorContext = {
  workspaceId: workspaceId(id),
  principalId: principalId(id),
  requestId: requestId(id),
  traceId: traceId(id),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OPERATOR",
  grantedPermissions: ["loan:read"],
  permissionsVersion: 1,
};
const url = "/api/v1/loan-workspace/advisor-queue";
const headers = { authorization: "Bearer reader" };

describe("advisor queue HTTP boundary", () => {
  let app: FastifyInstance;
  let list: ReturnType<typeof vi.fn<AdvisorQueueService["list"]>>;

  beforeEach(async () => {
    list = vi.fn(async (_actor, query) => ({
      items: [],
      total: 0,
      limit: query?.limit ?? 50,
      offset: query?.offset ?? 0,
      hasMore: false,
      asOf: "2026-09-26T12:00:00.000Z",
    }));
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    registerAdvisorQueueRoutes(app, {
      service: { list },
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw applicationFailure({
            code: "AUTHENTICATION_REQUIRED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Authentication required",
          });
        request.actor =
          request.headers.authorization === "Bearer crm"
            ? { ...actor, grantedPermissions: ["crm:read"] }
            : actor;
      },
      requireRead: requirePermission("loan:read"),
    });
    await app.ready();
  });
  afterEach(async () => app.close());

  it("requires authentication and loan read permission before reading customer data", async () => {
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url,
          headers: { authorization: "Bearer crm" },
        })
      ).statusCode,
    ).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });

  it("serves an uncached queue using the authenticated actor and bounded pagination", async () => {
    const response = await app.inject({
      method: "GET",
      url: `${url}?limit=20&offset=40&sort=intent&sentiment=NEGATIVE`,
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({ items: [], limit: 20, offset: 40 });
    expect(list).toHaveBeenCalledWith(actor, {
      limit: 20,
      offset: 40,
      sort: "intent",
      sentiment: "NEGATIVE",
    });
  });

  it("allows a read-only operator to use the default page", async () => {
    const response = await app.inject({ method: "GET", url, headers });
    expect(response.statusCode).toBe(200);
    expect(list).toHaveBeenCalledWith(actor, {});
    expect(response.json()).toMatchObject({ limit: 50, offset: 0 });
  });

  it.each([
    "limit=0",
    "limit=101",
    "limit=-1",
    "limit=1.5",
    "offset=-1",
    "offset=1.5",
    "offset=1000000",
    "workspaceId=other",
    "contactId=other",
    "resolve=true",
    "sort=score",
    "sentiment=positive",
    "sentiment=all&sentiment=NEGATIVE",
  ])("rejects invalid or caller-supplied scope: %s", async (query) => {
    const response = await app.inject({
      method: "GET",
      url: `${url}?${query}`,
      headers,
    });
    expect(response.statusCode).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });

  it("does not expose a write or clear action", async () => {
    const response = await app.inject({ method: "POST", url, headers });
    expect(response.statusCode).toBe(404);
    expect(list).not.toHaveBeenCalled();
  });
});
