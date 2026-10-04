import { Type } from "@sinclair/typebox";
import { applicationFailure } from "@durbash/shared";
import type {
  LoanActivityQuery,
  LoanObservabilityPeriod,
} from "@durbash/contracts";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { requireActor } from "../http/request-context.js";
import type { PostgresLoanObservabilityService } from "../composition/postgres-loan-observability-service.js";

export function registerLoanObservabilityRoutes(
  app: FastifyInstance,
  dependencies: {
    service: Pick<
      PostgresLoanObservabilityService,
      "activity" | "detail" | "summary"
    >;
    authenticate: preHandlerAsyncHookHandler;
  },
): void {
  const preHandler = [
    dependencies.authenticate,
    async (request: Parameters<typeof requireActor>[0]) => {
      const actor = requireActor(request);
      if (actor.principalType !== "HUMAN" || actor.membershipRole !== "OWNER")
        throw applicationFailure({
          code: "LOAN_OBSERVABILITY_OWNER_REQUIRED",
          category: "AUTHORIZATION",
          retryable: false,
          safeMessage: "An Owner must review diagnostics.",
        });
    },
  ];
  const period = Type.Union([
    Type.Literal("today"),
    Type.Literal("7d"),
    Type.Literal("30d"),
  ]);
  app.get<{
    Querystring: Omit<LoanActivityQuery, "limit"> & { limit?: string };
  }>(
    "/api/v1/loan-observability/activity",
    {
      preHandler,
      schema: {
        querystring: Type.Object(
          {
            after: Type.Optional(Type.String({ pattern: "^[0-9]{1,19}$" })),
            limit: Type.Optional(
              Type.String({ pattern: "^(?:[1-9]|[1-9][0-9]|100)$" }),
            ),
            period: Type.Optional(period),
            channel: Type.Optional(
              Type.Union([
                Type.Literal("all"),
                Type.Literal("whap"),
                Type.Literal("whatsapp-cloud"),
              ]),
            ),
            status: Type.Optional(
              Type.Union(
                [
                  "queued",
                  "processing",
                  "sent",
                  "completed",
                  "paused",
                  "suppressed",
                  "failed",
                  "unknown",
                ].map((value) => Type.Literal(value)),
              ),
            ),
            campaignId: Type.Optional(
              Type.String({ minLength: 1, maxLength: 128 }),
            ),
            contactId: Type.Optional(
              Type.String({ minLength: 1, maxLength: 128 }),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { limit, ...query } = request.query;
      return dependencies.service.activity(requireActor(request), {
        ...query,
        ...(limit ? { limit: Number(limit) } : {}),
      });
    },
  );
  app.get<{ Params: { inboxId: string } }>(
    "/api/v1/loan-observability/activity/:inboxId",
    {
      preHandler,
      schema: {
        params: Type.Object(
          { inboxId: Type.String({ pattern: "^[0-9]{1,19}$" }) },
          { additionalProperties: false },
        ),
        querystring: Type.Object({}, { additionalProperties: false }),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.detail(
        requireActor(request),
        request.params.inboxId,
      );
    },
  );
  app.get<{ Querystring: { period?: LoanObservabilityPeriod } }>(
    "/api/v1/loan-observability/summary",
    {
      preHandler,
      schema: {
        querystring: Type.Object(
          { period: Type.Optional(period) },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.summary(
        requireActor(request),
        request.query.period,
      );
    },
  );
}
