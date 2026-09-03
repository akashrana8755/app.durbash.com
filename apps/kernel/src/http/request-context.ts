import type { FastifyRequest } from "fastify";

import {
  applicationFailure,
  requestId,
  traceId,
  type ActorContext,
  type RequestId,
  type TraceId,
} from "@durbash/shared";

declare module "fastify" {
  interface FastifyRequest {
    actor: ActorContext | null;
    durbashRequestId: RequestId;
    durbashTraceId: TraceId;
  }
}

export function requireActor(request: FastifyRequest): ActorContext {
  if (request.actor === null) {
    throw applicationFailure({
      code: "AUTHENTICATION_REQUIRED",
      category: "AUTHENTICATION",
      retryable: false,
      safeMessage: "Authentication is required",
    });
  }
  return request.actor;
}

export function attachRequestContext(request: FastifyRequest): void {
  request.actor = null;
  request.durbashRequestId = requestId(request.id);
  request.durbashTraceId = traceId(request.id);
}
