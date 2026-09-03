import type {
  FastifyInstance,
  onRequestHookHandler,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { Type } from "@sinclair/typebox";

import {
  EmptyQuerySchema,
  ErrorEnvelopeSchema,
  IdempotencyHeaderSchema,
  KnowledgeIngestionStatusSchema,
  SubmitKnowledgeIngestionResponseSchema,
  SubmitKnowledgeSourceRequestSchema,
  SubmitKnowledgeVersionRequestSchema,
  type KnowledgeIngestionStatus,
  type SubmitKnowledgeIngestionResponse,
  type SubmitKnowledgeSourceRequest,
  type SubmitKnowledgeVersionRequest,
} from "@durbash/contracts";
import {
  applicationFailure,
  knowledgeIngestionId,
  knowledgeSourceId,
} from "@durbash/shared";

import type { KnowledgeHttpService } from "../../knowledge/index.js";
import { requireActor } from "../request-context.js";

const UuidParamSchema = Type.String({ format: "uuid" });
const ErrorResponseSchemas = Object.freeze({
  400: ErrorEnvelopeSchema,
  401: ErrorEnvelopeSchema,
  403: ErrorEnvelopeSchema,
  404: ErrorEnvelopeSchema,
  409: ErrorEnvelopeSchema,
  413: ErrorEnvelopeSchema,
  415: ErrorEnvelopeSchema,
  429: ErrorEnvelopeSchema,
  500: ErrorEnvelopeSchema,
  503: ErrorEnvelopeSchema,
});

/** Route dependencies deliberately have no workspace selector. */
export interface KnowledgeRouteDependencies {
  readonly authenticate: preHandlerAsyncHookHandler;
  readonly requireKnowledgeRead: preHandlerHookHandler;
  readonly requireKnowledgeWrite: preHandlerHookHandler;
  readonly service: KnowledgeHttpService;
}

/** Register the stable, tenant-derived Phase 10 knowledge ingestion API. */
export function registerKnowledgeV1Routes(
  app: FastifyInstance,
  dependencies: KnowledgeRouteDependencies,
): void {
  app.post<{
    Headers: { "idempotency-key": string };
    Body: SubmitKnowledgeSourceRequest;
    Reply: SubmitKnowledgeIngestionResponse;
  }>(
    "/api/v1/knowledge/sources",
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireKnowledgeWrite,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        headers: IdempotencyHeaderSchema,
        body: SubmitKnowledgeSourceRequestSchema,
        response: {
          202: SubmitKnowledgeIngestionResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    async (request, reply) => {
      const result = await dependencies.service.submitSource(
        requireActor(request),
        request.headers["idempotency-key"],
        request.body,
      );
      return reply.status(202).send(result);
    },
  );

  app.post<{
    Params: { sourceId: string };
    Headers: { "idempotency-key": string };
    Body: SubmitKnowledgeVersionRequest;
    Reply: SubmitKnowledgeIngestionResponse;
  }>(
    "/api/v1/knowledge/sources/:sourceId/versions",
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireKnowledgeWrite,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        headers: IdempotencyHeaderSchema,
        params: Type.Object(
          { sourceId: UuidParamSchema },
          { additionalProperties: false },
        ),
        body: SubmitKnowledgeVersionRequestSchema,
        response: {
          202: SubmitKnowledgeIngestionResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    async (request, reply) => {
      const result = await dependencies.service.submitVersion(
        requireActor(request),
        knowledgeSourceId(request.params.sourceId),
        request.headers["idempotency-key"],
        request.body,
      );
      return reply.status(202).send(result);
    },
  );

  app.get<{
    Params: { ingestionId: string };
    Reply: KnowledgeIngestionStatus;
  }>(
    "/api/v1/knowledge/ingestions/:ingestionId",
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireKnowledgeRead,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        params: Type.Object(
          { ingestionId: UuidParamSchema },
          { additionalProperties: false },
        ),
        response: {
          200: KnowledgeIngestionStatusSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.getIngestion(
        requireActor(request),
        knowledgeIngestionId(request.params.ingestionId),
      ),
  );
}

/** Reject every query key before Fastify/Ajv can remove undeclared input. */
const rejectUnexpectedQuery: onRequestHookHandler = (request, _reply, done) => {
  const rawUrl = request.raw.url;
  const queryStart = rawUrl?.indexOf("?") ?? -1;
  if (
    queryStart >= 0 &&
    new URLSearchParams(rawUrl?.slice(queryStart + 1)).size > 0
  ) {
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
