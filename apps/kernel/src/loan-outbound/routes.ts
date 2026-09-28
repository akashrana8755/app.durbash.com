import { Type } from "@sinclair/typebox";
import { UuidSchema } from "@durbash/contracts";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import { CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS } from "../loan-whatsapp-cloud/timeouts.js";
import type {
  LaunchLoanCampaign,
  LoanOutboundHttpService,
  ReconcileLoanOutbound,
  SendAdvisorMessage,
} from "./contracts.js";

export function registerLoanOutboundRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanOutboundHttpService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
    followUps?: boolean;
    hostedSimulator?: boolean;
    channel?: "whap" | "whatsapp-cloud";
  },
): void {
  const closed = { additionalProperties: false } as const;
  const empty = Type.Object({}, closed);
  const id = Type.String({ minLength: 1, maxLength: 128 });
  const read = [dependencies.authenticate, dependencies.requireRead];
  const write = [dependencies.authenticate, dependencies.requireWrite];
  app.get(
    "/api/v1/loan-workspace/outbound/capabilities",
    { preHandler: read, schema: { querystring: empty } },
    async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return {
        channel: dependencies.channel ?? "whap",
        campaignLaunch: true,
        advisorSend: true,
        followUps: dependencies.followUps === true,
        ...(dependencies.hostedSimulator ? { hostedSimulator: true } : {}),
      };
    },
  );
  app.post<{ Body: LaunchLoanCampaign }>(
    "/api/v1/loan-workspace/outbound/launch",
    {
      preHandler: write,
      bodyLimit: 4096,
      schema: {
        querystring: empty,
        body: Type.Object(
          {
            commandId: UuidSchema,
            campaignId: id,
            templateId: Type.Optional(id),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      const launch = await dependencies.service.launch(
        requireActor(request),
        request.body,
      );
      reply.header("cache-control", "no-store");
      return reply
        .code(
          launch.status === "QUEUED" || launch.status === "PROCESSING"
            ? 202
            : 200,
        )
        .send(launch);
    },
  );
  app.get<{ Querystring: { campaignId: string } }>(
    "/api/v1/loan-workspace/outbound/launches",
    {
      preHandler: read,
      schema: { querystring: Type.Object({ campaignId: id }, closed) },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.latestLaunch(
        requireActor(request),
        request.query.campaignId,
      );
    },
  );
  app.get<{ Params: { commandId: string } }>(
    "/api/v1/loan-workspace/outbound/launches/:commandId",
    {
      preHandler: read,
      schema: {
        querystring: empty,
        params: Type.Object({ commandId: UuidSchema }, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.getLaunch(
        requireActor(request),
        request.params.commandId,
      );
    },
  );
  app.post<{ Body: SendAdvisorMessage }>(
    "/api/v1/loan-workspace/outbound/advisor",
    {
      preHandler: write,
      bodyLimit: 20_000,
      schema: {
        querystring: empty,
        body: Type.Object(
          {
            commandId: UuidSchema,
            contactId: id,
            leadId: id,
            text: Type.String({ maxLength: 4096 }),
            templateId: Type.Optional(id),
            libraryDocumentId: Type.Optional(UuidSchema),
          },
          closed,
        ),
      },
    },
    (request) => {
      request.raw.socket.setTimeout(CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS);
      return dependencies.service.sendAdvisor(
        requireActor(request),
        request.body,
      );
    },
  );
  app.get<{ Params: { commandId: string } }>(
    "/api/v1/loan-workspace/outbound/:commandId",
    {
      preHandler: read,
      schema: {
        querystring: empty,
        params: Type.Object({ commandId: UuidSchema }, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.get(
        requireActor(request),
        request.params.commandId,
      );
    },
  );
  app.post<{
    Params: { commandId: string };
    Body: Omit<ReconcileLoanOutbound, "commandId">;
  }>(
    "/api/v1/loan-workspace/outbound/:commandId/reconcile",
    {
      preHandler: write,
      bodyLimit: 4096,
      schema: {
        querystring: empty,
        params: Type.Object({ commandId: UuidSchema }, closed),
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
    (request) =>
      dependencies.service.reconcile(requireActor(request), {
        ...request.body,
        commandId: request.params.commandId,
      }),
  );
}
