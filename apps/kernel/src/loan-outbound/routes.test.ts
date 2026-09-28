import { randomUUID } from "node:crypto";
import { Agent, request as httpRequest } from "node:http";
import Fastify from "fastify";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { describe, it, expect, vi } from "vitest";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { installErrorHandler } from "../http/error-handler.js";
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
      commandId: id,
      campaignId: "home-test",
      status: "QUEUED" as const,
      total: 1,
      completed: 0,
      results: [],
    }));
    registerLoanOutboundRoutes(app, {
      service: {
        launch,
        getLaunch: vi.fn(),
        latestLaunch: vi.fn(),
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
    expect(result.statusCode).toBe(202);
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

describe("durable launch authorization and advisor timeout", () => {
  function setup() {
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
    const queued = {
      commandId: id,
      campaignId: "campaign",
      status: "QUEUED" as const,
      total: 1,
      completed: 0,
      results: [],
    };
    const service = {
      launch: vi.fn(async () => queued),
      getLaunch: vi.fn(async () => queued),
      latestLaunch: vi.fn(async () => ({ launch: queued })),
      sendAdvisor: vi.fn(async () => ({
        commandId: id,
        contactId: "contact",
        status: "SENT" as const,
      })),
      get: vi.fn(),
      reconcile: vi.fn(),
    };
    const app = Fastify({ connectionTimeout: 50, keepAliveTimeout: 5000 });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    registerLoanOutboundRoutes(app, {
      service,
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw applicationFailure({
            code: "UNAUTHENTICATED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Sign in",
          });
        request.actor =
          request.headers.authorization === "reader"
            ? { ...actor, grantedPermissions: ["loan:read"] }
            : actor;
      },
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
    return { app, service, actor, queued };
  }
  it("authenticates queue and status requests, returns 202, and rejects a reader's launch with 403", async () => {
    const { app, service, actor, queued } = setup();
    const base = "/api/v1/loan-workspace/outbound";
    const payload = { commandId: queued.commandId, campaignId: "campaign" };
    try {
      expect(
        (await app.inject({ method: "POST", url: `${base}/launch`, payload }))
          .statusCode,
      ).toBe(401);
      expect(
        (await app.inject(`${base}/launches/${queued.commandId}`)).statusCode,
      ).toBe(401);
      expect(
        (await app.inject(`${base}/launches?campaignId=campaign`)).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${base}/launch`,
            payload,
            headers: { authorization: "reader" },
          })
        ).statusCode,
      ).toBe(403);
      expect(service.launch).not.toHaveBeenCalled();
      const result = await app.inject({
        method: "POST",
        url: `${base}/launch`,
        payload,
        headers: { authorization: "owner" },
      });
      expect(result.statusCode).toBe(202);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json()).toEqual(queued);
      for (const path of [
        `/launches/${queued.commandId}`,
        "/launches?campaignId=campaign",
      ]) {
        const status = await app.inject({
          url: `${base}${path}`,
          headers: { authorization: "reader" },
        });
        expect(status.statusCode).toBe(200);
        expect(status.headers["cache-control"]).toBe("no-store");
      }
      expect(service.launch).toHaveBeenCalledWith(actor, payload);
      expect(service.getLaunch).toHaveBeenCalledOnce();
      expect(service.latestLaunch).toHaveBeenCalledOnce();
      service.getLaunch.mockRejectedValueOnce(
        applicationFailure({
          code: "LOAN_OUTBOUND_LAUNCH_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage: "Launch not found",
        }),
      );
      expect(
        (
          await app.inject({
            url: `${base}/launches/${randomUUID()}`,
            headers: { authorization: "owner" },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });
  it("permits a slow authenticated advisor send for 45 seconds and restores the short timeout on its keepalive socket", async () => {
    const { app, service, queued } = setup();
    const observed: (number | undefined)[] = [];
    const completed: (number | undefined)[] = [];
    app.addHook("preHandler", async (request) => {
      observed.push(request.raw.socket.timeout);
    });
    app.addHook("onSend", async (request, _reply, payload) => {
      completed.push(request.raw.socket.timeout);
      return payload;
    });
    service.sendAdvisor.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return {
        commandId: queued.commandId,
        contactId: "contact",
        status: "SENT",
      };
    });
    service.getLaunch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return queued;
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const sockets: unknown[] = [];
    const request = (path: string, payload?: object) =>
      new Promise<number>((resolve, reject) => {
        const body = payload ? JSON.stringify(payload) : undefined;
        const req = httpRequest(
          `${origin}/api/v1/loan-workspace/outbound${path}`,
          {
            agent,
            method: body ? "POST" : "GET",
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
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode!));
          },
        );
        req.on("socket", (socket) => sockets.push(socket));
        req.on("error", reject);
        req.end(body);
      });
    try {
      expect(
        await request("/advisor", {
          commandId: queued.commandId,
          contactId: "contact",
          leadId: "lead",
          text: "Hello",
        }),
      ).toBe(200);
      expect(service.sendAdvisor).toHaveBeenCalledOnce();
      await expect(
        request(`/launches/${queued.commandId}`),
      ).rejects.toMatchObject({ code: "ECONNRESET" });
      expect(sockets[1]).toBe(sockets[0]);
      expect(observed).toEqual([50, 50]);
      expect(completed[0]).toBe(45_000);
    } finally {
      agent.destroy();
      await app.close();
    }
  });
});
