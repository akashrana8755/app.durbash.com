import { describe, expect, it } from "vitest";
import { applicationFailure } from "@durbash/shared";
import {
  canonicalInboundPartition,
  inboundFailureDisposition,
  inboundRetryDelayMs,
} from "./inbound-queue-policy.js";

describe("durable inbound retry and partition policy", () => {
  it("shares Indian local/international phone partitions across provider accounts", () => {
    expect(canonicalInboundPartition("9876543210")).toBe("919876543210");
    expect(canonicalInboundPartition("919876543210")).toBe("919876543210");
    expect(canonicalInboundPartition("15551234567")).toBe("15551234567");
    expect(() => canonicalInboundPartition("+919876543210")).toThrow();
  });
  it("backs off exponentially with bounded equal jitter", () => {
    expect(inboundRetryDelayMs(1, 10_000, 300_000, () => 0)).toBe(5000);
    expect(inboundRetryDelayMs(4, 10_000, 300_000, () => 1)).toBe(80_000);
    expect(inboundRetryDelayMs(100, 10_000, 300_000, () => 1)).toBe(300_000);
    expect(inboundRetryDelayMs(100, 10_000, 300_000, () => -1)).toBe(150_000);
  });
  it("does not retry ambiguous sends or poison nonretryable errors", () => {
    expect(
      inboundFailureDisposition({
        code: "RESPONSE_DELIVERY_UNKNOWN",
        retryable: true,
      }).state,
    ).toBe("UNKNOWN");
    expect(
      inboundFailureDisposition({
        code: "INVALID_CONFIGURATION",
        retryable: false,
      }).state,
    ).toBe("DEAD_LETTER");
    expect(
      inboundFailureDisposition({
        code: "LOAN_WHATSAPP_PROCESSING_BUSY",
        retryable: true,
      }).state,
    ).toBe("PENDING");
    expect(
      inboundFailureDisposition({ code: "WHATSAPP_CLOUD_RETIRED" }).state,
    ).toBe("IGNORED");
  });
  it("redacts diagnostics and distinguishes temporary shared quota backoff", () => {
    expect(
      inboundFailureDisposition(new Error("private provider body")),
    ).toEqual({ code: "PROCESSING_FAILED", state: "PENDING", throttle: false });
    expect(inboundFailureDisposition({ code: "unsafe secret" }).code).toBe(
      "PROCESSING_FAILED",
    );
    expect(
      inboundFailureDisposition({
        code: "LOAN_PROVIDER_THROTTLED",
        retryable: true,
      }),
    ).toEqual({
      code: "LOAN_PROVIDER_THROTTLED",
      state: "PENDING",
      throttle: true,
    });
  });
  it("reserves unknown delivery barriers for explicit ambiguous-send codes", () => {
    expect(
      inboundFailureDisposition({ code: "LOAN_WHATSAPP_SENDER_UNRESOLVED" })
        .state,
    ).toBe("DEAD_LETTER");
    expect(
      inboundFailureDisposition({ code: "WHAP_ACCOUNT_UNKNOWN" }).state,
    ).toBe("IGNORED");
    expect(
      inboundFailureDisposition({
        code: "UNKNOWN_CONFIGURATION",
        retryable: false,
      }).state,
    ).toBe("DEAD_LETTER");
    expect(
      inboundFailureDisposition({ code: "LOAN_RESPONSE_DELIVERY_UNKNOWN" })
        .state,
    ).toBe("UNKNOWN");
    expect(
      inboundFailureDisposition({ code: "LOAN_OUTBOUND_DELIVERY_UNKNOWN" })
        .state,
    ).toBe("UNKNOWN");
  });
  it("preserves trusted quota-window delays with a bounded retry interval", () => {
    const throttled = (retryAfterMs: unknown) =>
      applicationFailure({
        code: "LOAN_PROVIDER_THROTTLED",
        category: "RATE_LIMIT",
        retryable: true,
        safeMessage: "Synthetic quota refusal",
        details: { retryAfterMs },
      });
    expect(inboundFailureDisposition(throttled(1000)).retryAfterMs).toBe(1000);
    expect(inboundFailureDisposition(throttled(0.2)).retryAfterMs).toBe(1);
    expect(inboundFailureDisposition(throttled(600_000)).retryAfterMs).toBe(
      300_000,
    );
    expect(
      inboundFailureDisposition(throttled(Infinity)).retryAfterMs,
    ).toBeUndefined();
    expect(
      inboundFailureDisposition(throttled(-1)).retryAfterMs,
    ).toBeUndefined();
    expect(
      inboundFailureDisposition({
        code: "LOAN_PROVIDER_THROTTLED",
        details: { retryAfterMs: 1000 },
      }).retryAfterMs,
    ).toBeUndefined();
  });
});
