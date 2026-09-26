import { Type } from "@sinclair/typebox";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import type { HumanReplyQueueService } from "./human-reply-queue.js";

export function registerHumanReplyQueueRoutes(
  app: FastifyInstance,
  dependencies: {
    service: HumanReplyQueueService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
  },
): void {
  app.get<{ Querystring: { limit?: string; offset?: string } }>(
    "/api/v1/loan-workspace/human-reply-queue",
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
      });
    },
  );
}
