import {
  LlmAdmissionFailure,
  type LlmAdmissionFailureCode,
  type LlmGateway,
} from "./contracts.js";

const trustedAdmissionFailures = new WeakSet<LlmAdmissionFailure>();
const transportAttemptAwareGateways = new WeakSet<LlmGateway>();

/** Package-internal constructor for boundary-attested pre-provider failures. */
export function trustedAdmissionFailure(
  code: LlmAdmissionFailureCode,
  safeMessage: string,
  retryable = false,
): LlmAdmissionFailure {
  const failure = new LlmAdmissionFailure(code, safeMessage, retryable);
  trustedAdmissionFailures.add(failure);
  return failure;
}

/**
 * Distinguishes boundary-attested provenance from an adapter-created instance.
 * This read-only predicate is public; the attestation factory remains internal.
 */
export function isTrustedLlmAdmissionFailure(
  error: unknown,
): error is LlmAdmissionFailure {
  return (
    error instanceof LlmAdmissionFailure && trustedAdmissionFailures.has(error)
  );
}

/** Package-internal registration for gateways that attest actual transport I/O. */
export function registerTransportAttemptAwareGateway(
  gateway: LlmGateway,
): void {
  transportAttemptAwareGateways.add(gateway);
}

/** Package-internal query used to preserve exact abort-attempt provenance. */
export function isTransportAttemptAwareGateway(gateway: LlmGateway): boolean {
  return transportAttemptAwareGateways.has(gateway);
}
