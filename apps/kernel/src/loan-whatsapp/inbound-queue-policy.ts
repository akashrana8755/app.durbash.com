import { canonicalWhatsappPhone } from "./webhook.js";
import { isApplicationFailure } from "@durbash/shared";

export type LoanInboundQueueState =
  "PENDING" | "PROCESSING" | "DONE" | "IGNORED" | "DEAD_LETTER" | "UNKNOWN";

/** Account changes must not create a second simultaneous conversation worker.
 * The loan workspace also accepts ten-digit Indian CRM numbers. */
export function canonicalInboundPartition(sender: string): string {
  const digits = canonicalWhatsappPhone(sender);
  return digits.length === 10 ? `91${digits}` : digits;
}

export function inboundRetryDelayMs(
  attempt: number,
  baseMs: number,
  maximumMs: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(
    maximumMs,
    baseMs * 2 ** Math.min(20, Math.max(0, attempt - 1)),
  );
  // Equal jitter avoids synchronized retries while retaining a minimum delay.
  const sample = Math.min(1, Math.max(0, random()));
  return Math.floor(ceiling / 2 + (sample * ceiling) / 2);
}

export function inboundFailureDisposition(error: unknown): {
  code: string;
  state: "PENDING" | "IGNORED" | "DEAD_LETTER" | "UNKNOWN";
  throttle: boolean;
  retryAfterMs?: number;
} {
  const raw =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "PROCESSING_FAILED";
  const code = /^[A-Z0-9_]{1,100}$/.test(raw) ? raw : "PROCESSING_FAILED";
  if (
    [
      "RESPONSE_DELIVERY_UNKNOWN",
      "LOAN_RESPONSE_DELIVERY_UNKNOWN",
      "LOAN_OUTBOUND_DELIVERY_UNKNOWN",
    ].includes(code)
  )
    return { code, state: "UNKNOWN", throttle: false };
  if (code === "LOAN_PROVIDER_THROTTLED") {
    const delay = isApplicationFailure(error)
      ? error.details?.["retryAfterMs"]
      : undefined;
    return {
      code,
      state: "PENDING",
      throttle: true,
      ...(typeof delay === "number" && Number.isFinite(delay) && delay > 0
        ? { retryAfterMs: Math.max(1, Math.min(300_000, Math.ceil(delay))) }
        : {}),
    };
  }
  if (code === "LOAN_WHATSAPP_SENDER_UNRESOLVED")
    return { code, state: "DEAD_LETTER", throttle: false };
  if (
    [
      "WHATSAPP_CONNECTION_MISMATCH",
      "WHATSAPP_CAMPAIGN_NOT_CONNECTED",
      "WHATSAPP_CLOUD_DISABLED",
      "WHATSAPP_CLOUD_RETIRED",
      "WHAP_ACCOUNT_UNKNOWN",
    ].includes(code)
  )
    return { code, state: "IGNORED", throttle: false };
  const permanent =
    error &&
    typeof error === "object" &&
    "retryable" in error &&
    error.retryable === false;
  return {
    code,
    state: permanent ? "DEAD_LETTER" : "PENDING",
    throttle: false,
  };
}
