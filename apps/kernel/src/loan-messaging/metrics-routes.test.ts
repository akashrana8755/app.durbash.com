import Fastify, { type FastifyInstance } from "fastify";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoanMessagingMetrics } from "@durbash/contracts";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { installErrorHandler } from "../http/error-handler.js";
import {
  registerLoanMessagingMetricsRoutes,
  type LoanMessagingMetricsReader,
} from "./metrics-routes.js";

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
const url = "/api/v1/loan-messaging/metrics";
const headers = { authorization: "Bearer advisor" };
const metrics: LoanMessagingMetrics = {
  period: "7d",
  campaignId: null,
  channel: "whatsapp-cloud",
  simulated: false,
  timeZone: "Asia/Kolkata",
  from: "2026-09-28T18:30:00.000Z",
  to: "2026-10-05T18:30:00.000Z",
  generatedAt: "2026-10-04T20:00:00.000Z",
  totals: {
    sent: 12,
    received: 8,
    leadsReached: 4,
    leadsReplied: 3,
    replyRate: 75,
    delivered: 10,
    deliveryRate: 83.33,
    failed: 1,
    receiptsObserved: 11,
  },
  breakdown: { opening: 4, followUp: 3, aiReply: 3, advisorReply: 2 },
  trend: [{ date: "2026-10-04", sent: 12, received: 8 }],
  queue: { waiting: 2, processing: 1, failed: 1, uncertain: 0 },
};

describe("loan messaging metrics HTTP boundary", () => {
  let app: FastifyInstance;
  let read: ReturnType<typeof vi.fn<LoanMessagingMetricsReader["read"]>>;

  beforeEach(async () => {
    read = vi.fn(async () => metrics);
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    registerLoanMessagingMetricsRoutes(app, {
      service: { read },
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
    });
    await app.ready();
  });

  afterEach(async () => app.close());

  it("requires authentication and loan read permission", async () => {
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const denied = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer crm" },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({
      error: {
        code: "PERMISSION_DENIED",
        message: "The operation is not permitted",
        retryable: false,
      },
    });
    expect(denied.headers["cache-control"]).toBe("no-store");
    expect(read).not.toHaveBeenCalled();
  });

  it("allows a read-only advisor and delegates defaults to the service", async () => {
    const response = await app.inject({ method: "GET", url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual(metrics);
    expect(read).toHaveBeenCalledExactlyOnceWith(actor, {});
  });

  it.each(["today", "7d", "30d"])(
    "delegates a valid %s query with the authenticated actor",
    async (period) => {
      const response = await app.inject({
        method: "GET",
        url: `${url}?period=${period}&campaignId=campaign-1&channel=whap`,
        headers,
      });
      expect(response.statusCode).toBe(200);
      expect(read).toHaveBeenCalledExactlyOnceWith(actor, {
        period,
        campaignId: "campaign-1",
        channel: "whap",
      });
    },
  );

  it.each([
    "period=all",
    "period=",
    "channel=whatsapp",
    "channel=",
    "campaignId=",
    `campaignId=${"a".repeat(129)}`,
    "period=7d&period=30d",
    "workspaceId=other",
    "principalId=other",
    "leadId=other",
    "messageBody=private",
  ])("rejects invalid or caller-supplied scope: %s", async (query) => {
    const response = await app.inject({
      method: "GET",
      url: `${url}?${query}`,
      headers,
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(read).not.toHaveBeenCalled();
  });

  it("accepts the longest campaign identifier and the cloud channel", async () => {
    const campaignId = "a".repeat(128);
    const response = await app.inject({
      method: "GET",
      url: `${url}?campaignId=${campaignId}&channel=whatsapp-cloud`,
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(read).toHaveBeenCalledExactlyOnceWith(actor, {
      campaignId,
      channel: "whatsapp-cloud",
    });
  });

  it("preserves unavailable rates and receipt counts as null", async () => {
    const unavailable: LoanMessagingMetrics = {
      ...metrics,
      channel: "whap",
      simulated: true,
      totals: {
        ...metrics.totals,
        replyRate: null,
        delivered: null,
        deliveryRate: null,
        failed: null,
      },
    };
    read.mockResolvedValueOnce(unavailable);
    const response = await app.inject({ method: "GET", url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(unavailable);
  });

  it("serializes only aggregates without message bodies or customer identities", async () => {
    const extraMetrics = {
      ...metrics,
      body: "private-message",
      phone: "+910000000000",
      leadId: "private-lead",
      principalId: "private-advisor",
      totals: { ...metrics.totals, contactId: "private-contact" },
      breakdown: { ...metrics.breakdown, body: "private-message" },
      trend: metrics.trend.map((point) => ({
        ...point,
        phone: "+910000000000",
      })),
      queue: { ...metrics.queue, providerMessageId: "private-message-id" },
    };
    read.mockResolvedValueOnce(extraMetrics);
    const response = await app.inject({ method: "GET", url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(metrics);
    expect(response.body).not.toContain("private");
    expect(response.body).not.toContain("+910000000000");
  });

  it("does not expose a write action", async () => {
    expect(
      (await app.inject({ method: "POST", url, headers, payload: {} }))
        .statusCode,
    ).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });
});
