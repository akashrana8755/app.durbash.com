import { Type } from "@sinclair/typebox";
import type {
  LoanMessagingMetrics,
  LoanMessagingMetricsQuery,
} from "@durbash/contracts";
import type { ActorContext } from "@durbash/shared";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { requirePermission } from "../http/authenticate.js";
import { requireActor } from "../http/request-context.js";

export interface LoanMessagingMetricsReader {
  read(
    actor: ActorContext,
    query: LoanMessagingMetricsQuery,
  ): Promise<LoanMessagingMetrics>;
}

const PeriodSchema = Type.Union([
  Type.Literal("today"),
  Type.Literal("7d"),
  Type.Literal("30d"),
]);
const ChannelSchema = Type.Union([
  Type.Literal("whatsapp-cloud"),
  Type.Literal("whap"),
]);
const CountSchema = Type.Integer({ minimum: 0 });
const NullableCountSchema = Type.Union([CountSchema, Type.Null()]);
const NullableRateSchema = Type.Union([
  Type.Number({ minimum: 0, maximum: 100 }),
  Type.Null(),
]);

const MetricsSchema = Type.Object(
  {
    period: PeriodSchema,
    campaignId: Type.Union([
      Type.String({ minLength: 1, maxLength: 128 }),
      Type.Null(),
    ]),
    channel: ChannelSchema,
    simulated: Type.Boolean(),
    timeZone: Type.Literal("Asia/Kolkata"),
    from: Type.String({ format: "date-time" }),
    to: Type.String({ format: "date-time" }),
    generatedAt: Type.String({ format: "date-time" }),
    totals: Type.Object(
      {
        sent: CountSchema,
        received: CountSchema,
        leadsReached: CountSchema,
        leadsReplied: CountSchema,
        replyRate: NullableRateSchema,
        delivered: NullableCountSchema,
        deliveryRate: NullableRateSchema,
        failed: NullableCountSchema,
        receiptsObserved: CountSchema,
      },
      { additionalProperties: false },
    ),
    breakdown: Type.Object(
      {
        opening: CountSchema,
        followUp: CountSchema,
        aiReply: CountSchema,
        advisorReply: CountSchema,
      },
      { additionalProperties: false },
    ),
    trend: Type.Array(
      Type.Object(
        {
          date: Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }),
          sent: CountSchema,
          received: CountSchema,
        },
        { additionalProperties: false },
      ),
    ),
    queue: Type.Object(
      {
        waiting: CountSchema,
        processing: CountSchema,
        failed: CountSchema,
        uncertain: CountSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export function registerLoanMessagingMetricsRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanMessagingMetricsReader;
    authenticate: preHandlerAsyncHookHandler;
  },
): void {
  app.get<{ Querystring: LoanMessagingMetricsQuery }>(
    "/api/v1/loan-messaging/metrics",
    {
      onRequest: async (_request, reply) => {
        reply.header("cache-control", "no-store");
      },
      preHandler: [dependencies.authenticate, requirePermission("loan:read")],
      schema: {
        querystring: Type.Object(
          {
            period: Type.Optional(PeriodSchema),
            campaignId: Type.Optional(
              Type.String({ minLength: 1, maxLength: 128 }),
            ),
            channel: Type.Optional(ChannelSchema),
          },
          { additionalProperties: false },
        ),
        response: { 200: MetricsSchema },
      },
    },
    async (request) =>
      dependencies.service.read(requireActor(request), request.query),
  );
}
