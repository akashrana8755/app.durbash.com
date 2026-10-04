import type { FastifyInstance } from "fastify";
import type {
  DatabaseReadinessProbe,
  MigrationCompatibility,
} from "@durbash/infra";
import type { RuntimeLifecycle } from "../runtime/index.js";
import {
  PROMETHEUS_CONTENT_TYPE,
  type HttpMetricsCollector,
} from "../http/hardening/http-metrics.js";
import { metricsAuthorized } from "./metrics.js";

export function registerLoanOperationalRoutes(
  app: FastifyInstance,
  dependencies: {
    database: DatabaseReadinessProbe;
    migrationCompatibility: MigrationCompatibility;
    lifecycle: RuntimeLifecycle;
    httpMetrics: HttpMetricsCollector;
    metrics?: { token: string; snapshot: () => Promise<string> | string };
  },
): void {
  let cached: { until: number; ready: boolean } | undefined;
  let checking: Promise<boolean> | undefined;
  const probe = async () => {
    if (!dependencies.lifecycle.readiness().ready) return false;
    if (cached && cached.until > Date.now()) return cached.ready;
    checking ??= dependencies.database
      .readiness(dependencies.migrationCompatibility)
      .then(
        (state) =>
          state.database === "up" &&
          state.migrations === "current" &&
          state.runtimeRoleSafe,
      )
      .catch(() => false)
      .then((ready) => {
        cached = { until: Date.now() + (ready ? 5000 : 1000), ready };
        return ready;
      })
      .finally(() => {
        checking = undefined;
      });
    return checking;
  };
  app.get("/health/public", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const ready = await probe();
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? "ready" : "not_ready" });
  });
  if (dependencies.metrics) {
    const metrics = dependencies.metrics;
    app.get("/internal/metrics", async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!metricsAuthorized(request.headers.authorization, metrics.token))
        return reply
          .code(401)
          .send({ error: "Metrics authorization required" });
      return reply
        .type(PROMETHEUS_CONTENT_TYPE)
        .send(
          dependencies.httpMetrics.prometheusSnapshot() +
            (await metrics.snapshot()),
        );
    });
  }
}
