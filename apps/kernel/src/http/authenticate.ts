import type {
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";

import { applicationFailure } from "@durbash/shared";
import type { ResolveActor } from "@durbash/iam";

import type { IdentityAuthenticator } from "../auth/index.js";
import { requireActor } from "./request-context.js";
import type { PrincipalRateLimiter } from "./principal-rate-limiter.js";

export function authenticateRequest(
  authenticator: IdentityAuthenticator,
  resolveActor: ResolveActor,
  rateLimiter?: PrincipalRateLimiter,
): preHandlerAsyncHookHandler {
  return async (request) => {
    const identity = await authenticator.authenticate(
      request.headers.authorization,
      request.durbashRequestId,
      request.durbashTraceId,
    );
    request.actor = await resolveActor.execute(identity);
    rateLimiter?.consume(request.actor, request.method);
  };
}

export function requirePermission(permission: string): preHandlerHookHandler {
  return (request, _reply, done) => {
    const actor = requireActor(request);
    if (!actor.grantedPermissions.includes(permission)) {
      done(
        applicationFailure({
          code: "PERMISSION_DENIED",
          category: "AUTHORIZATION",
          retryable: false,
          safeMessage: "The operation is not permitted",
        }),
      );
      return;
    }
    done();
  };
}
