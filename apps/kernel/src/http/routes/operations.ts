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
  OperationalStatusResponseSchema,
  type OperationalStatusResponse,
} from "@durbash/contracts";
import type { ReadFoundationStatus } from "@durbash/infra";
import { applicationFailure } from "@durbash/shared";

import type { KernelConfig } from "../../config/index.js";
import {
  PROMETHEUS_CONTENT_TYPE,
  type HttpMetricsCollector,
} from "../hardening/index.js";
import { requireActor } from "../request-context.js";
import type { RuntimeLifecycle } from "../../runtime/index.js";

const ErrorResponses = {
  400: ErrorEnvelopeSchema,
  401: ErrorEnvelopeSchema,
  403: ErrorEnvelopeSchema,
  429: ErrorEnvelopeSchema,
  500: ErrorEnvelopeSchema,
  503: ErrorEnvelopeSchema,
};

export function registerOperationalRoutes(
  app: FastifyInstance,
  dependencies: {
    readonly config: KernelConfig;
    readonly lifecycle: RuntimeLifecycle;
    readonly metrics: HttpMetricsCollector;
    readonly authenticate: preHandlerAsyncHookHandler;
    readonly requireFoundationRead: preHandlerHookHandler;
    readonly readFoundationStatus: ReadFoundationStatus;
  },
): void {
  app.get<{ Reply: OperationalStatusResponse }>(
    "/api/v1/operations/status",
    {
      onRequest: rejectUnexpectedQuery,
      preHandler: [
        dependencies.authenticate,
        dependencies.requireFoundationRead,
      ],
      schema: {
        querystring: EmptyQuerySchema,
        response: {
          200: OperationalStatusResponseSchema,
          ...ErrorResponses,
        },
      },
    },
    async (request) => {
      const status = await dependencies.readFoundationStatus.execute(
        requireActor(request),
      );
      return {
        lifecycle: dependencies.lifecycle.state,
        workerConfigured:
          dependencies.config.processMode !== "api" &&
          dependencies.config.worker.enabled,
        outboxDispatcherConfigured:
          dependencies.config.processMode !== "api" &&
          dependencies.config.outbox.enabled,
        queuedJobs: status.queuedJobs,
        runningJobs: status.runningJobs,
        deadLetterJobs: status.deadLetterJobs,
        pendingOutboxEvents: status.pendingOutboxEvents,
        processingOutboxEvents: status.processingOutboxEvents,
        deadLetterOutboxEvents: status.deadLetterOutboxEvents,
        oldestQueuedJobAt: status.oldestQueuedJobAt,
        oldestPendingOutboxEventAt: status.oldestPendingOutboxEventAt,
        migrationVersion: status.migrationVersion,
      };
    },
  );

  if (dependencies.config.observability.metricsEnabled) {
    app.get(
      "/metrics",
      {
        onRequest: rejectUnexpectedQuery,
        preHandler: [
          dependencies.authenticate,
          dependencies.requireFoundationRead,
        ],
        schema: {
          querystring: EmptyQuerySchema,
          response: { 200: Type.String(), ...ErrorResponses },
        },
      },
      (_request, reply) =>
        reply
          .type(PROMETHEUS_CONTENT_TYPE)
          .send(dependencies.metrics.prometheusSnapshot()),
    );
  }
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
