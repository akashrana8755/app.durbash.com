import type { FastifyError, FastifyInstance } from "fastify";

import {
  applicationFailure,
  isApplicationFailure,
  type ApplicationFailure,
} from "@durbash/shared";

function statusFor(error: ApplicationFailure): number {
  switch (error.category) {
    case "VALIDATION":
      return 400;
    case "AUTHENTICATION":
      return 401;
    case "AUTHORIZATION":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "RATE_LIMIT":
      return 429;
    case "DEPENDENCY":
      return 503;
    case "INTERNAL":
      return 500;
  }
}

export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const clientStatus =
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
        ? error.statusCode
        : null;
    const failure = isApplicationFailure(error)
      ? error
      : error.validation !== undefined
        ? {
            code: "VALIDATION_FAILED",
            category: "VALIDATION" as const,
            retryable: false,
            safeMessage: "The request is invalid",
          }
        : clientStatus !== null
          ? {
              code:
                clientStatus === 413
                  ? "PAYLOAD_TOO_LARGE"
                  : clientStatus === 415
                    ? "UNSUPPORTED_MEDIA_TYPE"
                    : clientStatus === 404
                      ? "ROUTE_NOT_FOUND"
                      : "BAD_REQUEST",
              category:
                clientStatus === 404
                  ? ("NOT_FOUND" as const)
                  : ("VALIDATION" as const),
              retryable: false,
              safeMessage:
                clientStatus === 413
                  ? "The request payload is too large"
                  : clientStatus === 415
                    ? "The request content type is not supported"
                    : clientStatus === 404
                      ? "The requested route was not found"
                      : "The request is invalid",
            }
          : {
              code: "INTERNAL_ERROR",
              category: "INTERNAL" as const,
              retryable: false,
              safeMessage: "The request could not be completed",
            };
    const status = isApplicationFailure(error)
      ? statusFor(error)
      : error.validation
        ? 400
        : (clientStatus ?? 500);

    if (status === 401) {
      reply.header("www-authenticate", 'Bearer realm="durbash-kernel"');
    }
    if (status === 429 && isApplicationFailure(error)) {
      const retryAfter = error.details?.["retryAfterSeconds"];
      if (typeof retryAfter === "number" && Number.isSafeInteger(retryAfter)) {
        reply.header("retry-after", String(retryAfter));
      }
    }

    request.log.error(
      {
        event_name: "http.request_failed",
        request_id: request.durbashRequestId,
        trace_id: request.durbashTraceId,
        workspace_id: request.actor?.workspaceId,
        principal_id: request.actor?.principalId,
        error_code: failure.code,
        retryable: failure.retryable,
      },
      "request failed",
    );

    void reply.status(status).send({
      error: {
        code: failure.code,
        message: failure.safeMessage,
        retryable: failure.retryable,
        requestId: request.durbashRequestId,
      },
    });
  });

  app.setNotFoundHandler(async () => {
    throw applicationFailure({
      code: "ROUTE_NOT_FOUND",
      category: "NOT_FOUND",
      retryable: false,
      safeMessage: "The requested route was not found",
    });
  });
}
