import { Type } from "@sinclair/typebox";
import { UuidSchema } from "@durbash/contracts";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import { requirePermission } from "../http/authenticate.js";
import type {
  LoanContextHttpService,
  SaveLoanContextSummary,
} from "./http-service.js";

const closed = { additionalProperties: false } as const;
const id = Type.String({ minLength: 1, maxLength: 256 });
const uuid = UuidSchema;
const segment = Type.Object(
  {
    scope: Type.Union([Type.Literal("CONTACT"), Type.Literal("LEAD")]),
    campaignId: Type.Union([id, Type.Null()]),
    leadId: Type.Union([id, Type.Null()]),
    text: Type.String({ minLength: 1, maxLength: 8000 }),
    evidenceMessageIds: Type.Array(id, {
      minItems: 1,
      maxItems: 200,
      uniqueItems: true,
    }),
  },
  closed,
);

export function registerLoanContextRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanContextHttpService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
  },
): void {
  const read = [dependencies.authenticate, dependencies.requireRead];
  const write = [dependencies.authenticate, dependencies.requireWrite];
  const empty = Type.Object({}, closed);
  app.get<{ Params: { campaignId: string } }>(
    "/api/v1/loan-context/campaigns/:campaignId/knowledge-links",
    {
      preHandler: [...read, requirePermission("knowledge:read")],
      schema: {
        querystring: empty,
        params: Type.Object(
          { campaignId: Type.String({ minLength: 1, maxLength: 128 }) },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.getCampaignKnowledgeLinks(
        requireActor(request),
        request.params.campaignId,
      );
    },
  );
  app.post<{ Body: { admissionId: string } }>(
    "/api/v1/loan-context/builds",
    {
      preHandler: read,
      bodyLimit: 1024,
      schema: {
        querystring: empty,
        body: Type.Object({ admissionId: uuid }, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.buildAdmission(
        requireActor(request),
        request.body.admissionId,
      );
    },
  );
  app.get<{ Params: { buildId: string } }>(
    "/api/v1/loan-context/builds/:buildId",
    {
      preHandler: read,
      schema: {
        querystring: empty,
        params: Type.Object({ buildId: uuid }, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.getTrace(
        requireActor(request),
        request.params.buildId,
      );
    },
  );
  app.post<{ Body: SaveLoanContextSummary }>(
    "/api/v1/loan-context/summaries",
    {
      preHandler: write,
      bodyLimit: 65536,
      schema: {
        querystring: empty,
        body: Type.Object(
          {
            contactId: id,
            expectedVersion: Type.Integer({ minimum: 0, maximum: 2147483646 }),
            throughPosition: Type.String({ pattern: "^(0|[1-9][0-9]{0,18})$" }),
            segments: Type.Array(segment, { minItems: 1, maxItems: 32 }),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.saveSummary(
        requireActor(request),
        request.body,
      );
    },
  );
  app.put<{
    Params: { loanDocumentId: string };
    Body: { knowledgeDocumentId: string };
  }>(
    "/api/v1/loan-context/document-links/:loanDocumentId",
    {
      preHandler: write,
      bodyLimit: 2048,
      schema: {
        querystring: empty,
        params: Type.Object({ loanDocumentId: id }, closed),
        body: Type.Object({ knowledgeDocumentId: uuid }, closed),
      },
    },
    async (request, reply) => {
      await dependencies.service.linkDocument(requireActor(request), {
        ...request.params,
        ...request.body,
      });
      return reply.status(204).send();
    },
  );
  app.put<{ Params: { agentId: string }; Body: { collectionIds: string[] } }>(
    "/api/v1/loan-context/agents/:agentId/collections",
    {
      preHandler: write,
      bodyLimit: 8192,
      schema: {
        querystring: empty,
        params: Type.Object({ agentId: id }, closed),
        body: Type.Object(
          {
            collectionIds: Type.Array(uuid, {
              maxItems: 100,
              uniqueItems: true,
            }),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      await dependencies.service.assignAgentCollections(requireActor(request), {
        ...request.params,
        ...request.body,
      });
      return reply.status(204).send();
    },
  );
}
