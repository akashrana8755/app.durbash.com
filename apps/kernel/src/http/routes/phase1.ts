import type {
  FastifyInstance,
  onRequestHookHandler,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { Type } from "@sinclair/typebox";

import {
  AcceptMessageRequestSchema,
  AcceptMessageResponseSchema,
  AgentRunResponseSchema,
  AgentRunTraceResponseSchema,
  CONTACT_LIST_DEFAULT_LIMIT,
  ContactListResponseSchema,
  ContactListQuerySchema,
  ContactSummarySchema,
  CONVERSATION_LIST_DEFAULT_LIMIT,
  ConversationListResponseSchema,
  ConversationListQuerySchema,
  CONVERSATION_MESSAGES_DEFAULT_LIMIT,
  ConversationMessagesResponseSchema,
  ConversationMessagesQuerySchema,
  ConversationSummarySchema,
  CreateConversationRequestSchema,
  CreateConversationResponseSchema,
  EmptyQuerySchema,
  ErrorEnvelopeSchema,
  IdempotencyHeaderSchema,
  type AcceptMessageRequest,
  type AcceptMessageResponse,
  type AgentRunResponse,
  type AgentRunTraceResponse,
  type ContactListQuery,
  type ContactListResponse,
  type ContactSummary,
  type ConversationListQuery,
  type ConversationListResponse,
  type ConversationMessagesQuery,
  type ConversationMessagesResponse,
  type ConversationSummary,
  type CreateConversationRequest,
  type CreateConversationResponse,
} from "@durbash/contracts";
import {
  agentRunId,
  applicationFailure,
  contactId,
  conversationId,
} from "@durbash/shared";

import type {
  Phase1HttpService,
  ProductListPageRequest,
} from "../../phase1/index.js";
import { requireActor } from "../request-context.js";

const UuidParam = Type.String({ format: "uuid" });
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

/**
 * Business-route dependencies intentionally omit a workspace selector. The
 * authenticated actor is the sole source of tenant scope.
 */
export interface Phase1BusinessRouteDependencies {
  readonly authenticate: preHandlerAsyncHookHandler;
  readonly requireConversationRead: preHandlerHookHandler;
  readonly requireConversationWrite: preHandlerHookHandler;
  readonly requireCrmRead: preHandlerHookHandler;
  readonly requireAgentExecute: preHandlerHookHandler;
  readonly service: Phase1HttpService;
}

export interface Phase1RouteDependencies extends Phase1BusinessRouteDependencies {
  readonly requireAgentTrace: preHandlerHookHandler;
}

/** Register the harness/operator surface, including privileged raw traces. */
export function registerPhase1Routes(
  app: FastifyInstance,
  dependencies: Phase1RouteDependencies,
): void {
  registerBusinessRoutes(app, dependencies, "/internal");
  registerTraceRoute(app, dependencies);
}

/**
 * Register the stable product dependency boundary. Raw agent traces are
 * deliberately excluded because they contain operational provenance.
 */
export function registerProductV1Routes(
  app: FastifyInstance,
  dependencies: Phase1BusinessRouteDependencies,
): void {
  registerBusinessRoutes(app, dependencies, "/api/v1");
}

function registerBusinessRoutes(
  app: FastifyInstance,
  dependencies: Phase1BusinessRouteDependencies,
  prefix: "/internal" | "/api/v1",
): void {
  const productSurface = prefix === "/api/v1";
  const listQueryHook = productSurface
    ? rejectUnexpectedPaginationQuery
    : rejectUnexpectedQuery;

  app.get<{ Querystring: ContactListQuery; Reply: ContactListResponse }>(
    `${prefix}/contacts`,
    {
      onRequest: listQueryHook,
      preHandler: [dependencies.authenticate, dependencies.requireCrmRead],
      schema: {
        querystring: productSurface ? ContactListQuerySchema : EmptyQuerySchema,
        response: {
          200: ContactListResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.listContacts(
        requireActor(request),
        productSurface
          ? productPage(request.query, CONTACT_LIST_DEFAULT_LIMIT)
          : undefined,
      ),
  );

  app.get<{ Params: { contactId: string }; Reply: ContactSummary }>(
    `${prefix}/contacts/:contactId`,
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [dependencies.authenticate, dependencies.requireCrmRead],
      schema: {
        querystring: EmptyQuerySchema,
        params: Type.Object(
          { contactId: UuidParam },
          { additionalProperties: false },
        ),
        response: {
          200: ContactSummarySchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.getContact(
        requireActor(request),
        contactId(request.params.contactId),
      ),
  );

  app.get<{
    Querystring: ConversationListQuery;
    Reply: ConversationListResponse;
  }>(
    `${prefix}/conversations`,
    {
      onRequest: listQueryHook,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireConversationRead,
      ],
      schema: {
        querystring: productSurface
          ? ConversationListQuerySchema
          : EmptyQuerySchema,
        response: {
          200: ConversationListResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.listConversations(
        requireActor(request),
        productSurface
          ? productPage(request.query, CONVERSATION_LIST_DEFAULT_LIMIT)
          : undefined,
      ),
  );

  app.get<{
    Params: { conversationId: string };
    Reply: ConversationSummary;
  }>(
    `${prefix}/conversations/:conversationId`,
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireConversationRead,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        params: Type.Object(
          { conversationId: UuidParam },
          { additionalProperties: false },
        ),
        response: {
          200: ConversationSummarySchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.getConversation(
        requireActor(request),
        conversationId(request.params.conversationId),
      ),
  );

  app.post<{
    Body: CreateConversationRequest;
    Headers: { "idempotency-key": string };
    Reply: CreateConversationResponse;
  }>(
    `${prefix}/conversations`,
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireConversationWrite,
        dependencies.requireAgentExecute,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        headers: IdempotencyHeaderSchema,
        body: CreateConversationRequestSchema,
        response: {
          201: CreateConversationResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    async (request, reply) => {
      const result = await dependencies.service.createConversation(
        requireActor(request),
        request.headers["idempotency-key"],
        request.body,
      );
      return reply.status(201).send(result);
    },
  );

  app.get<{
    Params: { conversationId: string };
    Querystring: ConversationMessagesQuery;
    Reply: ConversationMessagesResponse;
  }>(
    `${prefix}/conversations/:conversationId/messages`,
    {
      onRequest: listQueryHook,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireConversationRead,
      ],
      schema: {
        querystring: productSurface
          ? ConversationMessagesQuerySchema
          : EmptyQuerySchema,
        params: Type.Object(
          { conversationId: UuidParam },
          { additionalProperties: false },
        ),
        response: {
          200: ConversationMessagesResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.listMessages(
        requireActor(request),
        conversationId(request.params.conversationId),
        productSurface
          ? productPage(request.query, CONVERSATION_MESSAGES_DEFAULT_LIMIT)
          : undefined,
      ),
  );

  app.post<{
    Params: { conversationId: string };
    Headers: { "idempotency-key": string };
    Body: AcceptMessageRequest;
    Reply: AcceptMessageResponse;
  }>(
    `${prefix}/conversations/:conversationId/messages`,
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireConversationWrite,
        dependencies.requireAgentExecute,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        headers: IdempotencyHeaderSchema,
        params: Type.Object(
          { conversationId: UuidParam },
          { additionalProperties: false },
        ),
        body: AcceptMessageRequestSchema,
        response: {
          202: AcceptMessageResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    async (request, reply) => {
      const result = await dependencies.service.acceptMessage(
        requireActor(request),
        conversationId(request.params.conversationId),
        request.headers["idempotency-key"],
        request.body,
      );
      return reply.status(202).send(result);
    },
  );

  app.get<{ Params: { agentRunId: string }; Reply: AgentRunResponse }>(
    `${prefix}/agent-runs/:agentRunId`,
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireConversationRead,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        params: Type.Object(
          { agentRunId: UuidParam },
          { additionalProperties: false },
        ),
        response: {
          200: AgentRunResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.getAgentRun(
        requireActor(request),
        agentRunId(request.params.agentRunId),
      ),
  );
}

function registerTraceRoute(
  app: FastifyInstance,
  dependencies: Phase1RouteDependencies,
): void {
  app.get<{ Params: { agentRunId: string }; Reply: AgentRunTraceResponse }>(
    "/internal/agent-runs/:agentRunId/trace",
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [dependencies.authenticate, dependencies.requireAgentTrace],
      schema: {
        querystring: EmptyQuerySchema,
        params: Type.Object(
          { agentRunId: UuidParam },
          { additionalProperties: false },
        ),
        response: {
          200: AgentRunTraceResponseSchema,
          ...ErrorResponseSchemas,
        },
      },
    },
    (request) =>
      dependencies.service.getAgentRunTrace(
        requireActor(request),
        agentRunId(request.params.agentRunId),
      ),
  );
}

/**
 * Fastify's default Ajv configuration may remove additional query properties.
 * Reject them before validation so a caller can never believe a tenant
 * selector (or any other undeclared input) affected the operation.
 */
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

/**
 * Fastify may remove undeclared query properties before handler validation.
 * Inspect the raw URL first so pagination never makes a tenant selector look
 * accepted. Duplicate declared parameters are rejected as ambiguous input.
 */
const rejectUnexpectedPaginationQuery: onRequestHookHandler = (
  request,
  _reply,
  done,
) => {
  const rawUrl = request.raw.url;
  const queryStart = rawUrl?.indexOf("?") ?? -1;
  if (queryStart < 0) {
    done();
    return;
  }

  const seen = new Set<string>();
  for (const [key] of new URLSearchParams(rawUrl?.slice(queryStart + 1))) {
    if ((key !== "limit" && key !== "cursor") || seen.has(key)) {
      done(
        applicationFailure({
          code: "QUERY_PARAMETERS_NOT_ALLOWED",
          category: "VALIDATION",
          retryable: false,
          safeMessage: "The query parameters are not allowed for this endpoint",
        }),
      );
      return;
    }
    seen.add(key);
  }
  done();
};

function productPage(
  query: ContactListQuery,
  defaultLimit: number,
): ProductListPageRequest {
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  return query.cursor === undefined
    ? { limit }
    : { limit, cursor: query.cursor };
}
