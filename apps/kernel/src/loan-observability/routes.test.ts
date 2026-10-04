import Fastify from "fastify";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { describe, expect, it, vi } from "vitest";
import {
  principalId,
  workspaceId,
  requestId,
  traceId,
  type ActorContext,
} from "@durbash/shared";
import { installErrorHandler } from "../http/error-handler.js";
import { registerLoanObservabilityRoutes } from "./routes.js";

const actor: ActorContext = {
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000001"),
  principalId: principalId("00000000-0000-7000-8000-000000000002"),
  requestId: requestId("00000000-0000-7000-8000-000000000003"),
  traceId: traceId("00000000-0000-7000-8000-000000000004"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  permissionsVersion: 1,
  grantedPermissions: ["loan:read"],
};
async function fixture(role: ActorContext["membershipRole"] = "OWNER") {
  const app = Fastify();
  app.decorateRequest("actor", null);
  app.decorateRequest("durbashRequestId", actor.requestId);
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
  installErrorHandler(app);
  const service = {
    activity: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    detail: vi.fn().mockResolvedValue({ events: [], calls: [] }),
    summary: vi.fn().mockResolvedValue({}),
  };
  registerLoanObservabilityRoutes(app, {
    service,
    authenticate: async (request) => {
      request.actor = { ...actor, membershipRole: role };
    },
  });
  await app.ready();
  return { app, service };
}
describe("Owner diagnostics routes", () => {
  it("denies staff and does not call the diagnostics reader", async () => {
    const f = await fixture("OPERATOR");
    try {
      for (const url of [
        "/api/v1/loan-observability/activity",
        "/api/v1/loan-observability/activity/1",
        "/api/v1/loan-observability/summary",
      ])
        expect((await f.app.inject({ method: "GET", url })).statusCode).toBe(
          403,
        );
      expect(f.service.activity).not.toHaveBeenCalled();
      expect(f.service.detail).not.toHaveBeenCalled();
      expect(f.service.summary).not.toHaveBeenCalled();
    } finally {
      await f.app.close();
    }
  });
  it("validates filters and limits, preserves exact pagination IDs and disables caching", async () => {
    const f = await fixture();
    try {
      const result = await f.app.inject({
        method: "GET",
        url: "/api/v1/loan-observability/activity?after=9007199254740993&limit=25&period=7d&channel=whap&status=paused&campaignId=campaign",
      });
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(f.service.activity).toHaveBeenCalledWith(actor, {
        after: "9007199254740993",
        limit: 25,
        period: "7d",
        channel: "whap",
        status: "paused",
        campaignId: "campaign",
      });
      for (const query of [
        "limit=200",
        "status=arbitrary",
        "period=year",
        "channel=sms",
        "phone=private",
      ])
        expect(
          (
            await f.app.inject({
              method: "GET",
              url: `/api/v1/loan-observability/activity?${query}`,
            })
          ).statusCode,
        ).toBe(400);
      expect(
        (
          await f.app.inject({
            method: "GET",
            url: "/api/v1/loan-observability/activity/1",
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await f.app.inject({
            method: "GET",
            url: "/api/v1/loan-observability/summary?period=today",
          })
        ).statusCode,
      ).toBe(200);
      expect(f.service.summary).toHaveBeenCalledWith(actor, "today");
    } finally {
      await f.app.close();
    }
  });
});
