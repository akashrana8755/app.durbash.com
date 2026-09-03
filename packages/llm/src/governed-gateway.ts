import { performance } from "node:perf_hooks";

import {
  LlmProviderFailure,
  type LlmFailureCode,
  type LlmGateway,
  type LlmInvocationOptions,
  type LlmRequest,
  type LlmResponse,
} from "./contracts.js";
import {
  isTransportAttemptAwareGateway,
  isTrustedLlmAdmissionFailure,
  registerTransportAttemptAwareGateway,
  trustedAdmissionFailure,
} from "./admission-failure-provenance.js";
import type { LlmAdmissionFailure } from "./contracts.js";

export type GovernedLlmDecision =
  | "SUCCEEDED"
  | "FAILED"
  | "REJECTED_PREFLIGHT"
  | "REJECTED_CONCURRENCY"
  | "REJECTED_RATE"
  | "REJECTED_CIRCUIT";

/** Content-free operational evidence emitted by the live-provider guard. */
export interface GovernedLlmObservation {
  readonly decision: GovernedLlmDecision;
  readonly durationMs: number;
  readonly failureCode?: LlmFailureCode;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface GovernedLlmGatewayOptions {
  readonly maxConcurrentInvocations: number;
  readonly rateLimitWindowMs: number;
  readonly maxRequestsPerWindow: number;
  /** Conservatively reserves each admitted request's maximum output tokens. */
  readonly maxOutputTokensPerWindow: number;
  readonly circuitBreakerFailureThreshold: number;
  readonly circuitBreakerCooldownMs: number;
  readonly observe?: (observation: GovernedLlmObservation) => void;
  readonly now?: () => number;
}

interface Admission {
  readonly admittedAt: number;
  readonly reservedOutputTokens: number;
}

const CIRCUIT_FAILURE_CODES: ReadonlySet<LlmFailureCode> = new Set([
  "AUTHENTICATION",
  "RATE_LIMITED",
  "TIMEOUT",
  "UNAVAILABLE",
  "INVALID_RESPONSE",
  "INTERNAL",
]);

/**
 * Process-local containment for an explicitly enabled live provider.
 *
 * It deliberately rejects instead of queueing: waiting here would consume an
 * AgentRun/job lease without durable ownership of a provider admission slot.
 * Fleet-wide limits remain a production concern.
 */
export class GovernedLlmGateway implements LlmGateway {
  readonly #adapter: LlmGateway;
  readonly #options: GovernedLlmGatewayOptions;
  readonly #now: () => number;
  readonly #admissions: Admission[] = [];
  #inFlight = 0;
  #consecutiveFailures = 0;
  #circuitOpenedAt: number | null = null;

  constructor(adapter: LlmGateway, options: GovernedLlmGatewayOptions) {
    requirePositiveInteger(
      options.maxConcurrentInvocations,
      "maxConcurrentInvocations",
    );
    requirePositiveInteger(options.rateLimitWindowMs, "rateLimitWindowMs");
    requirePositiveInteger(
      options.maxRequestsPerWindow,
      "maxRequestsPerWindow",
    );
    requirePositiveInteger(
      options.maxOutputTokensPerWindow,
      "maxOutputTokensPerWindow",
    );
    requirePositiveInteger(
      options.circuitBreakerFailureThreshold,
      "circuitBreakerFailureThreshold",
    );
    requirePositiveInteger(
      options.circuitBreakerCooldownMs,
      "circuitBreakerCooldownMs",
    );
    this.#adapter = adapter;
    this.#options = Object.freeze({ ...options });
    this.#now = options.now ?? performance.now.bind(performance);
    if (isTransportAttemptAwareGateway(adapter)) {
      registerTransportAttemptAwareGateway(this);
    }
  }

  async invoke(
    request: LlmRequest,
    options: LlmInvocationOptions = {},
  ): Promise<LlmResponse> {
    const admittedAt = this.#safeNow();
    this.#expireAdmissions(admittedAt);
    if (this.#circuitOpen(admittedAt)) {
      this.#emit({
        decision: "REJECTED_CIRCUIT",
        durationMs: 0,
        failureCode: "CIRCUIT_OPEN",
      });
      throw admissionFailure(
        "CIRCUIT_OPEN",
        "The model provider circuit is temporarily open",
      );
    }
    if (this.#inFlight >= this.#options.maxConcurrentInvocations) {
      this.#emit({
        decision: "REJECTED_CONCURRENCY",
        durationMs: 0,
        failureCode: "QUOTA_EXCEEDED",
      });
      throw admissionFailure(
        "QUOTA_EXCEEDED",
        "The local model concurrency limit was reached",
      );
    }
    const reservedOutputTokens = this.#admissions.reduce(
      (sum, admission) => sum + admission.reservedOutputTokens,
      0,
    );
    if (
      this.#admissions.length >= this.#options.maxRequestsPerWindow ||
      reservedOutputTokens + request.maxOutputTokens >
        this.#options.maxOutputTokensPerWindow
    ) {
      this.#emit({
        decision: "REJECTED_RATE",
        durationMs: 0,
        failureCode: "QUOTA_EXCEEDED",
      });
      throw admissionFailure(
        "QUOTA_EXCEEDED",
        "The local model request budget was reached",
      );
    }

    this.#admissions.push({
      admittedAt,
      reservedOutputTokens: request.maxOutputTokens,
    });
    this.#inFlight += 1;
    const startedAt = admittedAt;
    try {
      const response = await this.#adapter.invoke(request, options);
      this.#consecutiveFailures = 0;
      this.#circuitOpenedAt = null;
      this.#emit({
        decision: "SUCCEEDED",
        durationMs: elapsed(startedAt, this.#safeNow()),
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      });
      return response;
    } catch (error) {
      const code =
        error instanceof LlmProviderFailure ? error.code : "INTERNAL";
      if (isTrustedLlmAdmissionFailure(error)) {
        this.#emit({
          decision: "REJECTED_PREFLIGHT",
          durationMs: elapsed(startedAt, this.#safeNow()),
          failureCode: code,
        });
        throw error;
      }
      if (CIRCUIT_FAILURE_CODES.has(code)) {
        this.#consecutiveFailures += 1;
        if (
          this.#consecutiveFailures >=
          this.#options.circuitBreakerFailureThreshold
        ) {
          this.#circuitOpenedAt = this.#safeNow();
        }
      } else {
        this.#consecutiveFailures = 0;
        this.#circuitOpenedAt = null;
      }
      this.#emit({
        decision: "FAILED",
        durationMs: elapsed(startedAt, this.#safeNow()),
        failureCode: code,
      });
      throw error;
    } finally {
      this.#inFlight -= 1;
    }
  }

  #safeNow(): number {
    const value = this.#now();
    return Number.isFinite(value) ? value : 0;
  }

  #expireAdmissions(now: number): void {
    const earliest = now - this.#options.rateLimitWindowMs;
    while (
      this.#admissions[0] !== undefined &&
      this.#admissions[0].admittedAt <= earliest
    ) {
      this.#admissions.shift();
    }
  }

  #circuitOpen(now: number): boolean {
    if (this.#circuitOpenedAt === null) return false;
    if (now - this.#circuitOpenedAt < this.#options.circuitBreakerCooldownMs) {
      return true;
    }
    this.#circuitOpenedAt = null;
    this.#consecutiveFailures = 0;
    return false;
  }

  #emit(observation: GovernedLlmObservation): void {
    try {
      this.#options.observe?.(Object.freeze({ ...observation }));
    } catch {
      // Telemetry must never alter provider execution or its durable outcome.
    }
  }
}

function requirePositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function elapsed(startedAt: number, completedAt: number): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return 0;
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(0, Math.round(completedAt - startedAt)),
  );
}

function admissionFailure(
  code: "QUOTA_EXCEEDED" | "CIRCUIT_OPEN",
  safeMessage: string,
): LlmAdmissionFailure {
  return trustedAdmissionFailure(code, safeMessage);
}
