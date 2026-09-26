import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { describe, it, expect, vi } from "vitest";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { requirePermission } from "../http/authenticate.js";
import { registerLoanOutboundRoutes } from "./routes.js";

describe("local outbound HTTP commands", () => {
  it("accepts a UUID campaign launch and passes only the authenticated actor scope", async () => {
    const id = randomUUID();
    const actor: ActorContext = {
      workspaceId: workspaceId(id),
      principalId: principalId(id),
      requestId: requestId(id),
      traceId: traceId(id),
      principalType: "HUMAN",
      authenticationMethod: "WEBHOOK",
      membershipRole: "OWNER",
      grantedPermissions: ["loan:read", "loan:write"],
      permissionsVersion: 1,
    };
    const app = Fastify();
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    const launch = vi.fn(async () => ({
      campaignId: "home-test",
      status: "COMPLETE" as const,
      results: [],
    }));
    registerLoanOutboundRoutes(app, {
      service: {
        launch,
        sendAdvisor: vi.fn(),
        get: vi.fn(),
        reconcile: vi.fn(),
      },
      authenticate: async (request) => {
        request.actor = actor;
      },
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
      followUps: true,
    });
    const payload = {
      commandId: randomUUID(),
      campaignId: "home-test",
      templateId: "simulator-template",
    };
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace/outbound/launch",
      headers: {
        authorization: "Bearer test",
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      payload: JSON.stringify(payload),
    });
    expect(result.statusCode).toBe(200);
    expect(launch).toHaveBeenCalledWith(actor, payload);
    expect(
      (await app.inject("/api/v1/loan-workspace/outbound/capabilities")).json(),
    ).toEqual({
      channel: "whap",
      campaignLaunch: true,
      advisorSend: true,
      followUps: true,
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace/outbound/launch",
          payload: { ...payload, workspaceId: randomUUID() },
        })
      ).statusCode,
    ).toBe(400);
    expect(launch).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
