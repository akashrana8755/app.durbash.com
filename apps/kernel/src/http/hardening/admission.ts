import type {
  FastifyRequest,
  onRequestAbortHookHandler,
  onRequestHookHandler,
  onResponseHookHandler,
  onTimeoutHookHandler,
} from "fastify";

export const REQUEST_CAPACITY_ERROR_CODE = "REQUEST_CAPACITY_EXCEEDED";

export interface AdmissionLease {
  /** Returns true only for the call that actually released the capacity slot. */
  release(): boolean;
}

export interface AdmissionAccepted {
  readonly accepted: true;
  readonly lease: AdmissionLease;
}

export interface AdmissionRejected {
  readonly accepted: false;
  readonly statusCode: 429;
  readonly retryAfterSeconds: number;
  readonly error: {
    readonly code: typeof REQUEST_CAPACITY_ERROR_CODE;
    readonly message: "Server request capacity is temporarily exhausted";
    readonly retryable: true;
  };
}

export type AdmissionDecision = AdmissionAccepted | AdmissionRejected;

export interface AdmissionSnapshot {
  readonly active: number;
  readonly available: number;
  readonly limit: number;
  readonly rejectedTotal: number;
}

export interface AdmissionHooks {
  readonly onRequest: onRequestHookHandler;
  readonly onResponse: onResponseHookHandler;
  readonly onTimeout: onTimeoutHookHandler;
  readonly onRequestAbort: onRequestAbortHookHandler;
}

export type AdmissionPredicate = (request: FastifyRequest) => boolean;

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }

  return value;
}

function incrementSaturated(value: number): number {
  return value < Number.MAX_SAFE_INTEGER ? value + 1 : value;
}

/** A process-local, constant-memory concurrency bulkhead. */
export class ConcurrentRequestAdmission {
  readonly #limit: number;
  readonly #retryAfterSeconds: number;
  #active = 0;
  #rejectedTotal = 0;

  constructor(maxConcurrent: number, retryAfterSeconds = 1) {
    this.#limit = positiveSafeInteger(maxConcurrent, "maxConcurrent");
    this.#retryAfterSeconds = positiveSafeInteger(
      retryAfterSeconds,
      "retryAfterSeconds",
    );
  }

  tryAcquire(): AdmissionDecision {
    if (this.#active >= this.#limit) {
      this.#rejectedTotal = incrementSaturated(this.#rejectedTotal);
      return {
        accepted: false,
        statusCode: 429,
        retryAfterSeconds: this.#retryAfterSeconds,
        error: {
          code: REQUEST_CAPACITY_ERROR_CODE,
          message: "Server request capacity is temporarily exhausted",
          retryable: true,
        },
      };
    }

    this.#active += 1;
    let released = false;

    return {
      accepted: true,
      lease: {
        release: () => {
          if (released) {
            return false;
          }

          released = true;
          this.#active -= 1;
          return true;
        },
      },
    };
  }

  snapshot(): AdmissionSnapshot {
    return {
      active: this.#active,
      available: this.#limit - this.#active,
      limit: this.#limit,
      rejectedTotal: this.#rejectedTotal,
    };
  }
}

/**
 * Fastify hooks that acquire before routing and release exactly once after a
 * response, timeout, or client abort. Register all four hooks together.
 */
export function createAdmissionHooks(
  admission: ConcurrentRequestAdmission,
  shouldAdmit: AdmissionPredicate = () => true,
): AdmissionHooks {
  const leases = new WeakMap<object, AdmissionLease>();
  const release = (request: object): void => {
    const lease = leases.get(request);
    if (lease === undefined) {
      return;
    }

    leases.delete(request);
    lease.release();
  };

  return {
    onRequest(request, reply, done) {
      if (!shouldAdmit(request)) {
        done();
        return;
      }
      const decision = admission.tryAcquire();
      if (decision.accepted) {
        leases.set(request, decision.lease);
        done();
        return;
      }

      void reply
        .status(decision.statusCode)
        .header("retry-after", String(decision.retryAfterSeconds))
        .send({
          error: {
            ...decision.error,
            requestId: request.id,
          },
        });
    },
    onResponse(request, _reply, done) {
      release(request);
      done();
    },
    onTimeout(request, _reply, done) {
      release(request);
      done();
    },
    onRequestAbort(request, done) {
      release(request);
      done();
    },
  };
}
