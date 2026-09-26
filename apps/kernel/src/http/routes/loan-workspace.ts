import type {
  FastifyInstance,
  onRequestHookHandler,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";

import {
  EmptyQuerySchema,
  AppendLoanMessageResponseSchema,
  LoanMessageSchema,
  LoanMessagesPageSchema,
  LoanMessagesQuerySchema,
  ErrorEnvelopeSchema,
  LOAN_WORKSPACE_MAX_BYTES,
  LoanWorkspaceSnapshotSchema,
  SaveLoanWorkspaceRequestSchema,
  validateLoanWorkspaceReferences,
  type LoanWorkspaceSnapshot,
  type AppendLoanMessageResponse,
  type LoanMessage,
  type LoanMessagesPage,
  type LoanMessagesQuery,
  type SaveLoanWorkspaceRequest,
} from "@durbash/contracts";
import { applicationFailure } from "@durbash/shared";

import type { LoanWorkspaceHttpService } from "../../loan-workspace/http-service.js";
import { requireActor } from "../request-context.js";

export interface LoanWorkspaceRouteDependencies {
  readonly authenticate: preHandlerAsyncHookHandler;
  readonly requireLoanWorkspaceRead: preHandlerHookHandler;
  readonly requireLoanWorkspaceWrite: preHandlerHookHandler;
  readonly service: LoanWorkspaceHttpService;
}

const errors = {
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
};

/** Workspace scope is exclusively derived from the authenticated actor. */
export function registerLoanWorkspaceRoutes(
  app: FastifyInstance,
  dependencies: LoanWorkspaceRouteDependencies,
): void {
  app.get<{ Querystring: LoanMessagesQuery; Reply: LoanMessagesPage }>(
    "/api/v1/loan-workspace/messages",
    {
      preHandler: [
        dependencies.authenticate,
        dependencies.requireLoanWorkspaceRead,
      ],
      schema: {
        querystring: LoanMessagesQuerySchema,
        response: { 200: LoanMessagesPageSchema, ...errors },
      },
    },
    (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.listMessages(
        requireActor(request),
        request.query,
      );
    },
  );
  app.post<{ Body: LoanMessage; Reply: AppendLoanMessageResponse }>(
    "/api/v1/loan-workspace/messages",
    {
      bodyLimit: 256 * 1024,
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireLoanWorkspaceWrite,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        body: LoanMessageSchema,
        response: { 200: AppendLoanMessageResponseSchema, ...errors },
      },
    },
    (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.appendMessage(
        requireActor(request),
        request.body,
      );
    },
  );
  app.post<{ Body: SaveLoanWorkspaceRequest; Reply: LoanWorkspaceSnapshot }>(
    "/api/v1/loan-workspace/import",
    {
      bodyLimit: LOAN_WORKSPACE_MAX_BYTES,
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireLoanWorkspaceWrite,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        body: SaveLoanWorkspaceRequestSchema,
        response: { 200: LoanWorkspaceSnapshotSchema, ...errors },
      },
    },
    (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.importWorkspace(
        requireActor(request),
        request.body,
      );
    },
  );
  app.get<{ Reply: LoanWorkspaceSnapshot }>(
    "/api/v1/loan-workspace",
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireLoanWorkspaceRead,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        response: { 200: LoanWorkspaceSnapshotSchema, ...errors },
      },
    },
    (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.load(requireActor(request));
    },
  );
  app.post<{ Body: SaveLoanWorkspaceRequest; Reply: LoanWorkspaceSnapshot }>(
    "/api/v1/loan-workspace",
    {
      bodyLimit: LOAN_WORKSPACE_MAX_BYTES,
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireLoanWorkspaceWrite,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        body: SaveLoanWorkspaceRequestSchema,
        response: { 200: LoanWorkspaceSnapshotSchema, ...errors },
      },
    },
    (request, reply) => {
      if (request.body.data.messages.length) {
        throw applicationFailure({
          code: "LOAN_MESSAGE_SNAPSHOT_REJECTED",
          category: "VALIDATION",
          retryable: false,
          safeMessage:
            "Message history cannot be replaced. Reload the updated application before saving.",
        });
      }
      const issue = validateLoanWorkspaceReferences(request.body.data);
      if (issue) {
        throw applicationFailure({
          code: "INVALID_LOAN_WORKSPACE",
          category: "VALIDATION",
          retryable: false,
          safeMessage: issue,
        });
      }
      reply.header("cache-control", "no-store");
      return dependencies.service.save(requireActor(request), request.body);
    },
  );
}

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
