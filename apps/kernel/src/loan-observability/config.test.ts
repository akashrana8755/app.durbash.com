import { describe, expect, it } from "vitest";
import { loadLoanObservabilityConfig } from "./config.js";

describe("observability configuration", () => {
  it("keeps costs unavailable until explicit rates are supplied", () => {
    expect(loadLoanObservabilityConfig({})).toEqual({
      enabled: true,
      pricing: {},
    });
  });
  it("accepts a private collector, protected metrics token and explicit rate snapshot", () => {
    const rates = {
      "gpt-4.1-mini-2025-04-14": {
        inputPerMillionUsd: 0.4,
        outputPerMillionUsd: 1.6,
        cachedInputPerMillionUsd: 0.1,
      },
    };
    expect(
      loadLoanObservabilityConfig({
        LOAN_OTLP_TRACES_ENDPOINT: "http://otel-collector:4318/v1/traces",
        LOAN_METRICS_TOKEN: "a".repeat(48),
        LOAN_AI_PRICING_JSON: JSON.stringify(rates),
      }).pricing,
    ).toEqual(rates);
  });
  it.each([
    { LOAN_OTLP_TRACES_ENDPOINT: "https://secret@example.com/v1/traces" },
    { LOAN_OTLP_TRACES_ENDPOINT: "https://example.com/v1/traces?token=secret" },
    { LOAN_OTLP_TRACES_ENDPOINT: "file:///v1/traces" },
    { LOAN_OBSERVABILITY_ENABLED: "yes" },
    { LOAN_METRICS_TOKEN: "short" },
    { LOAN_AI_PRICING_JSON: '{"model":{"inputPerMillionUsd":-1}}' },
  ])("rejects invalid configuration without echoing secrets", (env) => {
    expect(() => loadLoanObservabilityConfig(env)).toThrow();
  });
});
