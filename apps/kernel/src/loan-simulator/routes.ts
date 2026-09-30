import { Type } from "@sinclair/typebox";
import { UuidSchema } from "@durbash/contracts";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import type {
  LoanSimulatorHttpService,
  SimulatorMessageInput,
  SimulatorMessagesQuery,
} from "./contracts.js";

export function registerLoanSimulatorRoutes(
  app: FastifyInstance,
  deps: {
    service: LoanSimulatorHttpService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
  },
): void {
  const closed = { additionalProperties: false } as const;
  const id = Type.String({ minLength: 1, maxLength: 128 });
  const options = { preHandler: [deps.authenticate, deps.requireRead] };
  app.get("/api/v1/loan-whap/state", options, async (request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.service.state(requireActor(request));
  });
  app.post<{
    Params: { campaignId: string };
    Body: { fictionalTestData: true };
  }>(
    "/api/v1/loan-whap/campaigns/:campaignId/enable",
    {
      preHandler: [deps.authenticate, deps.requireWrite],
      bodyLimit: 4096,
      schema: {
        params: Type.Object({ campaignId: id }, closed),
        querystring: Type.Object({}, closed),
        body: Type.Object({ fictionalTestData: Type.Literal(true) }, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.enableCampaign(
        requireActor(request),
        request.params.campaignId,
      );
    },
  );
  app.post<{ Body: SimulatorMessageInput }>(
    "/api/v1/loan-whap/messages",
    {
      preHandler: [deps.authenticate, deps.requireWrite],
      bodyLimit: 15 * 1024 * 1024,
      schema: {
        querystring: Type.Object({}, closed),
        body: Type.Object(
          {
            commandId: UuidSchema,
            leadId: id,
            text: Type.String({ maxLength: 4096 }),
            attachment: Type.Optional(
              Type.Object(
                {
                  fileName: Type.String({ minLength: 1, maxLength: 180 }),
                  mimeType: Type.Union([
                    Type.Literal("application/pdf"),
                    Type.Literal("image/png"),
                    Type.Literal("image/jpeg"),
                  ]),
                  dataBase64: Type.String({
                    minLength: 4,
                    maxLength: 13981016,
                  }),
                },
                closed,
              ),
            ),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const result = await deps.service.enqueue(
        requireActor(request),
        request.body,
      );
      reply.code(202);
      return result;
    },
  );
  app.get<{ Querystring: SimulatorMessagesQuery }>(
    "/api/v1/loan-whap/messages",
    {
      ...options,
      schema: {
        querystring: Type.Object(
          {
            leadId: id,
            before: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 1024,
                pattern: "^[A-Za-z0-9_-]+$",
              }),
            ),
            limit: Type.Optional(
              Type.String({ pattern: "^(?:[1-9]|[1-9][0-9]|100)$" }),
            ),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.listMessages(requireActor(request), request.query);
    },
  );
  app.get<{ Params: { commandId: string } }>(
    "/api/v1/loan-whap/commands/:commandId",
    {
      ...options,
      schema: {
        params: Type.Object({ commandId: UuidSchema }, closed),
        querystring: Type.Object({}, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.command(
        requireActor(request),
        request.params.commandId,
      );
    },
  );
}
