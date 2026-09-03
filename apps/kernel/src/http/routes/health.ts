import type { FastifyInstance } from "fastify";

import {
  LiveResponseSchema,
  ReadyResponseSchema,
  type LiveResponse,
  type ReadyResponse,
} from "@durbash/contracts";
import type {
  DatabaseReadinessProbe,
  MigrationCompatibility,
} from "@durbash/infra";
import type { Clock } from "@durbash/shared";

import type { RuntimeLifecycle } from "../../runtime/index.js";

export function registerHealthRoutes(
  app: FastifyInstance,
  dependencies: {
    readonly clock: Clock;
    readonly database: DatabaseReadinessProbe;
    readonly migrationCompatibility: MigrationCompatibility;
    readonly lifecycle: RuntimeLifecycle;
  },
): void {
  app.get<{ Reply: LiveResponse }>(
    "/health/live",
    { schema: { response: { 200: LiveResponseSchema } } },
    async () => ({
      status: "live",
      service: "durbash-kernel",
      lifecycle: dependencies.lifecycle.state,
      now: dependencies.clock.now().toISOString(),
    }),
  );

  app.get<{ Reply: ReadyResponse }>(
    "/health/ready",
    {
      schema: {
        response: { 200: ReadyResponseSchema, 503: ReadyResponseSchema },
      },
    },
    async (_request, reply) => {
      const state = await dependencies.database.readiness(
        dependencies.migrationCompatibility,
      );
      const lifecycle = dependencies.lifecycle.readiness();
      const ready =
        lifecycle.ready &&
        state.database === "up" &&
        state.migrations === "current" &&
        state.runtimeRoleSafe;
      const response: ReadyResponse = {
        status: ready ? "ready" : "not_ready",
        database: state.database,
        migrations: state.migrations,
        runtimeRoleSafe: state.runtimeRoleSafe,
        lifecycle: lifecycle.state,
        acceptingRequests: lifecycle.acceptingRequests,
        now: dependencies.clock.now().toISOString(),
      };
      return ready ? response : reply.status(503).send(response);
    },
  );
}
