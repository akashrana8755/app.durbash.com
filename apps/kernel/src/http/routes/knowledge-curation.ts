import type {
  FastifyInstance,
  onRequestHookHandler,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { Type } from "@sinclair/typebox";
import {
  CuratedAgentCollectionsSchema,
  CuratedKnowledgeQaUpdateSchema,
  CuratedKnowledgeTestSchema,
  CuratedKnowledgeUploadSchema,
  EmptyQuerySchema,
  IdempotencyHeaderSchema,
  KnowledgeCollectionInputSchema,
  UuidSchema,
  type CuratedAgentCollections,
  type CuratedKnowledgeQaUpdate,
  type CuratedKnowledgeTest,
  type CuratedKnowledgeUpload,
  type KnowledgeCollectionInput,
} from "@durbash/contracts";
import { applicationFailure } from "@durbash/shared";
import type { KnowledgeCurationHttpService } from "../../knowledge/index.js";
import { requireActor } from "../request-context.js";

export interface KnowledgeCurationRouteDependencies {
  readonly authenticate: preHandlerAsyncHookHandler;
  readonly requireKnowledgeRead: preHandlerHookHandler;
  readonly requireKnowledgeWrite: preHandlerHookHandler;
  readonly service: KnowledgeCurationHttpService;
}

type KeyHeaders = { "idempotency-key": string };
type CollectionParams = { collectionId: string };
type DocumentParams = { documentId: string };
type VersionParams = DocumentParams & { versionId: string };
const collectionParams = Type.Object(
  { collectionId: UuidSchema },
  { additionalProperties: false },
);
const documentParams = Type.Object(
  { documentId: UuidSchema },
  { additionalProperties: false },
);
const versionParams = Type.Object(
  { documentId: UuidSchema, versionId: UuidSchema },
  { additionalProperties: false },
);
const emptyBody = Type.Object({}, { additionalProperties: false });
const prefix = "/api/v1/knowledge";

export function registerKnowledgeCurationRoutes(
  app: FastifyInstance,
  deps: KnowledgeCurationRouteDependencies,
): void {
  const read = {
    bodyLimit: 1024 * 1024,
    onRequest: rejectQuery,
    preHandler: [deps.authenticate, deps.requireKnowledgeRead],
  };
  const write = {
    bodyLimit: 1024 * 1024,
    onRequest: rejectQuery,
    preHandler: [deps.authenticate, deps.requireKnowledgeWrite],
  };
  const readSchema = { querystring: EmptyQuerySchema };
  const writeSchema = { ...readSchema, headers: IdempotencyHeaderSchema };

  app.get(
    `${prefix}/collections`,
    { ...read, schema: readSchema },
    async (request) => ({
      collections: await deps.service.listCollections(requireActor(request)),
    }),
  );
  app.post<{ Headers: KeyHeaders; Body: KnowledgeCollectionInput }>(
    `${prefix}/collections`,
    {
      ...write,
      schema: { ...writeSchema, body: KnowledgeCollectionInputSchema },
    },
    async (request, reply) =>
      reply.code(201).send({
        collection: await deps.service.createCollection(
          requireActor(request),
          request.headers["idempotency-key"],
          request.body,
        ),
      }),
  );
  app.get<{ Params: CollectionParams }>(
    `${prefix}/collections/:collectionId/documents`,
    {
      ...read,
      schema: { ...readSchema, params: collectionParams },
    },
    async (request) => ({
      documents: await deps.service.listDocuments(
        requireActor(request),
        request.params.collectionId,
      ),
    }),
  );
  app.post<{
    Params: CollectionParams;
    Headers: KeyHeaders;
    Body: CuratedKnowledgeUpload;
  }>(
    `${prefix}/collections/:collectionId/documents`,
    {
      ...write,
      schema: {
        ...writeSchema,
        params: collectionParams,
        body: CuratedKnowledgeUploadSchema,
      },
    },
    async (request, reply) =>
      reply.code(201).send({
        document: await deps.service.submitDocument(
          requireActor(request),
          request.headers["idempotency-key"],
          { ...request.body, collectionId: request.params.collectionId },
        ),
      }),
  );
  app.get<{ Params: DocumentParams }>(
    `${prefix}/documents/:documentId`,
    {
      ...read,
      schema: { ...readSchema, params: documentParams },
    },
    async (request) => ({
      document: await deps.service.getDocument(
        requireActor(request),
        request.params.documentId,
      ),
    }),
  );
  app.post<{
    Params: DocumentParams;
    Headers: KeyHeaders;
    Body: CuratedKnowledgeUpload;
  }>(
    `${prefix}/documents/:documentId/versions`,
    {
      ...write,
      schema: {
        ...writeSchema,
        params: documentParams,
        body: CuratedKnowledgeUploadSchema,
      },
    },
    async (request, reply) => {
      const actor = requireActor(request);
      const document = await deps.service.getDocument(
        actor,
        request.params.documentId,
      );
      return reply.code(201).send({
        document: await deps.service.submitDocument(
          actor,
          request.headers["idempotency-key"],
          { ...request.body, collectionId: document.collectionId },
          document.id,
        ),
      });
    },
  );
  app.patch<{
    Params: VersionParams & { qaId: string };
    Headers: KeyHeaders;
    Body: CuratedKnowledgeQaUpdate;
  }>(
    `${prefix}/documents/:documentId/versions/:versionId/qas/:qaId`,
    {
      ...write,
      schema: {
        ...writeSchema,
        params: Type.Object(
          { ...versionParams.properties, qaId: UuidSchema },
          { additionalProperties: false },
        ),
        body: CuratedKnowledgeQaUpdateSchema,
      },
    },
    async (request) => ({
      document: await deps.service.updateQa(
        requireActor(request),
        request.params.documentId,
        request.params.versionId,
        request.params.qaId,
        request.body,
      ),
    }),
  );
  app.post<{ Params: VersionParams; Headers: KeyHeaders }>(
    `${prefix}/documents/:documentId/versions/:versionId/publish`,
    {
      ...write,
      schema: { ...writeSchema, params: versionParams, body: emptyBody },
    },
    async (request, reply) =>
      reply.code(202).send({
        document: await deps.service.publish(
          requireActor(request),
          request.headers["idempotency-key"],
          request.params.documentId,
          request.params.versionId,
        ),
      }),
  );
  app.post<{ Params: VersionParams; Headers: KeyHeaders }>(
    `${prefix}/documents/:documentId/versions/:versionId/retry`,
    {
      ...write,
      schema: { ...writeSchema, params: versionParams, body: emptyBody },
    },
    async (request) => ({
      document: await deps.service.retryGeneration(
        requireActor(request),
        request.params.documentId,
        request.params.versionId,
      ),
    }),
  );
  app.post<{ Params: CollectionParams; Body: CuratedKnowledgeTest }>(
    `${prefix}/collections/:collectionId/test`,
    {
      ...read,
      schema: {
        ...readSchema,
        params: collectionParams,
        body: CuratedKnowledgeTestSchema,
      },
    },
    (request) =>
      deps.service.testKnowledge(
        requireActor(request),
        request.params.collectionId,
        request.body,
      ),
  );
  app.get(
    `${prefix}/agents`,
    { ...read, schema: readSchema },
    async (request) => ({
      agents: await deps.service.listAgents(requireActor(request)),
    }),
  );
  app.put<{
    Params: { agentId: string };
    Headers: KeyHeaders;
    Body: CuratedAgentCollections;
  }>(
    `${prefix}/agents/:agentId/collections`,
    {
      ...write,
      schema: {
        ...writeSchema,
        params: Type.Object(
          { agentId: UuidSchema },
          { additionalProperties: false },
        ),
        body: CuratedAgentCollectionsSchema,
      },
    },
    async (request) => ({
      agent: await deps.service.setAgentCollections(
        requireActor(request),
        request.params.agentId,
        request.body,
      ),
    }),
  );
}

const rejectQuery: onRequestHookHandler = (request, _reply, done) => {
  const query = request.raw.url?.split("?", 2)[1];
  if (query !== undefined && new URLSearchParams(query).size > 0) {
    done(
      applicationFailure({
        code: "QUERY_PARAMETERS_NOT_ALLOWED",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "Query parameters are not allowed for this endpoint",
      }),
    );
    return;
  }
  done();
};
