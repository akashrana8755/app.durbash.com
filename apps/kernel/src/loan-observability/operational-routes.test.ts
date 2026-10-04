import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { RuntimeLifecycle } from "../runtime/index.js";
import { HttpMetricsCollector } from "../http/hardening/http-metrics.js";
import { registerLoanOperationalRoutes } from "./operational-routes.js";

describe("operational HTTP surfaces", () => {
  const setup = (ready = true, metrics = true) => {
    const app = Fastify();
    const lifecycle = new RuntimeLifecycle();
    lifecycle.markReady();
    registerLoanOperationalRoutes(app, {
      lifecycle,
      migrationCompatibility: { minimum: 67, maximum: 67 },
      httpMetrics: new HttpMetricsCollector(),
      database: {
        readiness: async () => ({
          database: ready ? "up" : "down",
          migrations: "current",
          runtimeRoleSafe: true,
          databaseRole: "durbash_app",
          migrationVersion: 67,
        }),
      },
      ...(metrics
        ? {
            metrics: {
              token: "s".repeat(48),
              snapshot: () => "durbash_ai_input_tokens_total 100\n",
            },
          }
        : {}),
    });
    return { app, lifecycle };
  };
  it("public probe reveals no database/schema/role details and respects drain", async () => {
    const { app, lifecycle } = setup();
    try {
      expect((await app.inject("/health/public")).json()).toEqual({
        status: "ready",
      });
      lifecycle.beginDrain();
      expect((await app.inject("/health/public")).statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });
  it("database failure cannot pass external readiness", async () => {
    const { app } = setup(false);
    try {
      expect((await app.inject("/health/public")).statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });
  it("metrics require their separate credential and are absent by default", async () => {
    const { app } = setup();
    try {
      expect((await app.inject("/internal/metrics")).statusCode).toBe(401);
      const result = await app.inject({
        url: "/internal/metrics",
        headers: { authorization: `Bearer ${"s".repeat(48)}` },
      });
      expect(result.statusCode).toBe(200);
      expect(result.body).toContain("durbash_ai_input_tokens_total 100");
    } finally {
      await app.close();
    }
    const disabled = setup(true, false).app;
    try {
      expect((await disabled.inject("/internal/metrics")).statusCode).toBe(404);
    } finally {
      await disabled.close();
    }
  });
});
