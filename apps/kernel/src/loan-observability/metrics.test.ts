import { describe, expect, it } from "vitest";
import { metricsAuthorized, telemetryPrometheus } from "./metrics.js";

describe("private operational metrics", () => {
  it("requires the separate metrics credential", () => {
    const token = "x".repeat(40);
    expect(metricsAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(metricsAuthorized(undefined, token)).toBe(false);
    expect(metricsAuthorized("Bearer owner-session", token)).toBe(false);
  });
  it("exports fixed labels and distinguishes missing usage from zero tokens", () => {
    const output = telemetryPrometheus({
      events: { "queue:succeeded": 1, "secret-phone:failed": 1 },
      providerCalls: { "reply:succeeded": 1 },
      stageDurations: {},
      durationBoundsMs: [10],
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 10,
      usageMissingCalls: 1,
      quotaDeniedCalls: 1,
      estimatedCostUsd: 0,
      pricedCalls: 0,
      unpricedCalls: 2,
    });
    expect(output).toContain('stage="queue",outcome="succeeded"');
    expect(output).toContain("durbash_ai_usage_missing_calls_total 1");
    expect(output).toContain("durbash_ai_unpriced_calls_total 2");
    expect(output).not.toContain("secret-phone");
  });
});
