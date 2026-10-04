import { Type } from "@sinclair/typebox";
import { applicationFailure } from "@durbash/shared";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { requireActor } from "../http/request-context.js";
import type { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import type { LoanWorkerConfig } from "../loan-server/worker-config.js";

export function registerLoanMessagingQueueRoutes(
  app: FastifyInstance,
  dependencies: {
    service: PostgresLoanCloudInbox;
    authenticate: preHandlerAsyncHookHandler;
    limits: LoanWorkerConfig;
  },
): void {
  const options = {
    preHandler: [
      dependencies.authenticate,
      async (request: Parameters<typeof requireActor>[0]) => {
        if (requireActor(request).membershipRole !== "OWNER")
          throw applicationFailure({
            code: "LOAN_MESSAGING_OWNER_REQUIRED",
            category: "AUTHORIZATION",
            retryable: false,
            safeMessage: "An Owner must review message processing.",
          });
      },
    ],
  };
  app.get(
    "/api/v1/loan-messaging/health",
    {
      ...options,
      schema: { querystring: Type.Object({}, { additionalProperties: false }) },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const {
        responseConcurrency,
        aiRequestsPerMinute,
        aiTokensPerMinute,
        sendsPerSecond,
      } = dependencies.limits;
      return {
        queue: await dependencies.service.readMetrics(requireActor(request)),
        limits: {
          responseConcurrency,
          aiRequestsPerMinute,
          aiTokensPerMinute,
          sendsPerSecond,
        },
      };
    },
  );
  app.get<{ Querystring: { after?: string; limit?: string } }>(
    "/api/v1/loan-messaging/failures",
    {
      ...options,
      schema: {
        querystring: Type.Object(
          {
            after: Type.Optional(Type.String({ pattern: "^[0-9]{1,19}$" })),
            limit: Type.Optional(
              Type.String({ pattern: "^(?:[1-9]|[1-9][0-9]|100)$" }),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const result = await dependencies.service.listFailures(
        requireActor(request),
        {
          ...(request.query.after ? { after: request.query.after } : {}),
          ...(request.query.limit
            ? { limit: Number(request.query.limit) }
            : {}),
        },
      );
      return { items: result.failures, nextCursor: result.nextCursor };
    },
  );
  app.post<{
    Body: { accountId: string; providerMessageId: string; reason: string };
  }>(
    "/api/v1/loan-messaging/retry",
    {
      ...options,
      bodyLimit: 4096,
      schema: {
        body: Type.Object(
          {
            accountId: Type.String({ minLength: 1, maxLength: 128 }),
            providerMessageId: Type.String({ minLength: 1, maxLength: 255 }),
            reason: Type.String({ minLength: 1, maxLength: 1000 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      await dependencies.service.retry(requireActor(request), request.body);
      return { retried: true };
    },
  );
}
