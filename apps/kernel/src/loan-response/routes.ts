import { Type } from "@sinclair/typebox";
import { UuidSchema } from "@durbash/contracts";
import { applicationFailure } from "@durbash/shared";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import type {
  LoanResponseHttpService,
  ReconcileLoanResponse,
} from "./http-service.js";

const closed = { additionalProperties: false } as const;
const empty = Type.Object({}, closed);
export function registerLoanResponseRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanResponseHttpService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
  },
): void {
  app.get<{ Params: { turnId: string } }>(
    "/api/v1/loan-responses/:turnId",
    {
      preHandler: [dependencies.authenticate, dependencies.requireRead],
      schema: {
        querystring: empty,
        params: Type.Object({ turnId: UuidSchema }, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.getTurn(
        requireActor(request),
        request.params.turnId,
      );
    },
  );
  app.post<{
    Params: { turnId: string };
    Body: Omit<ReconcileLoanResponse, "turnId">;
  }>(
    "/api/v1/loan-responses/:turnId/reconcile",
    {
      preHandler: [dependencies.authenticate, dependencies.requireWrite],
      bodyLimit: 4096,
      schema: {
        querystring: empty,
        params: Type.Object({ turnId: UuidSchema }, closed),
        body: Type.Object(
          {
            reconciliationId: UuidSchema,
            outcome: Type.Union([
              Type.Literal("CONFIRMED_SENT"),
              Type.Literal("CANCELLED"),
            ]),
            providerMessageId: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 256,
                pattern: "^[^\\s]+$",
              }),
            ),
            reason: Type.String({ minLength: 1, maxLength: 1000 }),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      const actor = requireActor(request);
      if (actor.membershipRole !== "OWNER")
        throw applicationFailure({
          code: "LOAN_RESPONSE_OWNER_REQUIRED",
          category: "AUTHORIZATION",
          retryable: false,
          safeMessage: "Only a workspace owner may reconcile delivery.",
        });
      reply.header("cache-control", "no-store");
      return dependencies.service.reconcile(actor, {
        ...request.body,
        turnId: request.params.turnId,
      });
    },
  );
}
