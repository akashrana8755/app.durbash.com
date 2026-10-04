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
import type { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import { loadLoanWorkerConfig } from "../loan-server/worker-config.js";
import { registerLoanMessagingQueueRoutes } from "./queue-routes.js";

const actor: ActorContext = {
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000001"),
  principalId: principalId("00000000-0000-7000-8000-000000000002"),
  requestId: requestId("00000000-0000-7000-8000-000000000003"),
  traceId: traceId("00000000-0000-7000-8000-000000000004"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  permissionsVersion: 1,
  grantedPermissions: ["loan:read", "loan:write"],
};
async function app(role: ActorContext["membershipRole"] = "OWNER") {
  const server = Fastify();
  server.decorateRequest("actor", null);
  server.decorateRequest("durbashRequestId", actor.requestId);
  server.setValidatorCompiler(TypeBoxValidatorCompiler);
  installErrorHandler(server);
  const readMetrics = vi.fn().mockResolvedValue({
    pending: 0,
    processing: 0,
    deadLetter: 0,
    unknown: 0,
    oldestPendingAgeSeconds: 0,
    activePartitions: 0,
  });
  const listFailures = vi
    .fn()
    .mockResolvedValue({ failures: [], nextCursor: null });
  const retry = vi.fn().mockResolvedValue(undefined);
  registerLoanMessagingQueueRoutes(server, {
    service: {
      readMetrics,
      listFailures,
      retry,
    } as unknown as PostgresLoanCloudInbox,
    limits: loadLoanWorkerConfig({}),
    authenticate: async (request) => {
      request.actor = { ...actor, membershipRole: role };
    },
  });
  await server.ready();
  return { server, readMetrics, listFailures, retry };
}
describe("owner message queue routes", () => {
  it("restricts queue metadata and recovery to owners", async () => {
    const r = await app("OPERATOR");
    try {
      expect(
        (
          await r.server.inject({
            method: "GET",
            url: "/api/v1/loan-messaging/health",
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await r.server.inject({
            method: "POST",
            url: "/api/v1/loan-messaging/retry",
            payload: {
              accountId: "account",
              providerMessageId: "message",
              reason: "Reviewed",
            },
          })
        ).statusCode,
      ).toBe(403);
      expect(r.readMetrics).not.toHaveBeenCalled();
      expect(r.retry).not.toHaveBeenCalled();
    } finally {
      await r.server.close();
    }
  });
  it("returns private aggregate metrics and bounded failure pages", async () => {
    const r = await app();
    try {
      const health = await r.server.inject({
        method: "GET",
        url: "/api/v1/loan-messaging/health",
      });
      expect(health.statusCode).toBe(200);
      expect(health.headers["cache-control"]).toBe("no-store");
      const failures = await r.server.inject({
        method: "GET",
        url: "/api/v1/loan-messaging/failures?after=12&limit=25",
      });
      expect(failures.json()).toEqual({ items: [], nextCursor: null });
      expect(r.listFailures).toHaveBeenCalledWith(actor, {
        after: "12",
        limit: 25,
      });
      expect(
        (
          await r.server.inject({
            method: "GET",
            url: "/api/v1/loan-messaging/failures?limit=1000",
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await r.server.close();
    }
  });
  it("validates retry input and requires explicit reason", async () => {
    const r = await app();
    try {
      expect(
        (
          await r.server.inject({
            method: "POST",
            url: "/api/v1/loan-messaging/retry",
            payload: { accountId: "account", providerMessageId: "message" },
          })
        ).statusCode,
      ).toBe(400);
      expect(r.retry).not.toHaveBeenCalled();
      expect(
        (
          await r.server.inject({
            method: "POST",
            url: "/api/v1/loan-messaging/retry",
            payload: {
              accountId: "account",
              providerMessageId: "message",
              reason: "Dependency repaired",
            },
          })
        ).statusCode,
      ).toBe(200);
      expect(r.retry).toHaveBeenCalledWith(actor, {
        accountId: "account",
        providerMessageId: "message",
        reason: "Dependency repaired",
      });
    } finally {
      await r.server.close();
    }
  });
});
