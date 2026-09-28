import { Type } from "@sinclair/typebox";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import type {
  AdvisorQueueService,
  AdvisorQueueSort,
  AdvisorQueueSentimentFilter,
} from "./advisor-queue.js";

export function registerAdvisorQueueRoutes(
  app: FastifyInstance,
  dependencies: {
    service: AdvisorQueueService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
  },
): void {
  app.get<{
    Querystring: {
      limit?: string;
      offset?: string;
      sort?: AdvisorQueueSort;
      sentiment?: AdvisorQueueSentimentFilter;
    };
  }>(
    "/api/v1/loan-workspace/advisor-queue",
    {
      preHandler: [dependencies.authenticate, dependencies.requireRead],
      schema: {
        querystring: Type.Object(
          {
            limit: Type.Optional(
              Type.String({ pattern: "^(?:[1-9]|[1-9][0-9]|100)$" }),
            ),
            offset: Type.Optional(
              Type.String({ pattern: "^(?:0|[1-9][0-9]{0,5})$" }),
            ),
            sort: Type.Optional(
              Type.Union([
                Type.Literal("oldest"),
                Type.Literal("newest"),
                Type.Literal("intent"),
              ]),
            ),
            sentiment: Type.Optional(
              Type.Union([
                Type.Literal("all"),
                Type.Literal("POSITIVE"),
                Type.Literal("NEUTRAL"),
                Type.Literal("NEGATIVE"),
                Type.Literal("UNCERTAIN"),
                Type.Literal("UNASSESSED"),
              ]),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.list(requireActor(request), {
        ...(request.query.limit === undefined
          ? {}
          : { limit: Number(request.query.limit) }),
        ...(request.query.offset === undefined
          ? {}
          : { offset: Number(request.query.offset) }),
        ...(request.query.sort === undefined
          ? {}
          : { sort: request.query.sort }),
        ...(request.query.sentiment === undefined
          ? {}
          : { sentiment: request.query.sentiment }),
      });
    },
  );
}
