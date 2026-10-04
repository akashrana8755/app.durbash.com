import { createHash, timingSafeEqual } from "node:crypto";
import type { LoanTelemetrySnapshot } from "./telemetry.js";

export function metricsAuthorized(
  header: string | undefined,
  token: string,
): boolean {
  const supplied = header?.startsWith("Bearer ") ? header.slice(7) : "";
  return timingSafeEqual(
    createHash("sha256").update(supplied).digest(),
    createHash("sha256").update(token).digest(),
  );
}

const stages = new Set([
  "receipt",
  "queue",
  "context",
  "rag",
  "llm",
  "tools",
  "send",
  "delivery",
  "document",
]);
const outcomes = new Set([
  "started",
  "succeeded",
  "failed",
  "paused",
  "suppressed",
  "unknown",
  "retry",
]);
const purposes = new Set([
  "reply",
  "continuation",
  "repair",
  "document-classification",
  "document-extraction",
  "document-structure",
]);
const statuses = new Set(["succeeded", "failed", "unknown", "throttled"]);
const number = (value: number) =>
  Number.isFinite(value) && value >= 0 ? value : 0;

/** Fixed dimensions only: no trace, workspace, contact, message or model labels. */
export function telemetryPrometheus(snapshot: LoanTelemetrySnapshot): string {
  const lines = [
    "# HELP durbash_pipeline_events_total Observed message processing stages.",
    "# TYPE durbash_pipeline_events_total counter",
  ];
  for (const [key, count] of Object.entries(snapshot.events)) {
    const [stage, outcome] = key.split(":");
    if (stage && outcome && stages.has(stage) && outcomes.has(outcome))
      lines.push(
        `durbash_pipeline_events_total{stage="${stage}",outcome="${outcome}"} ${number(count)}`,
      );
  }
  lines.push(
    "# HELP durbash_ai_calls_total Physical AI provider calls and denied requests.",
    "# TYPE durbash_ai_calls_total counter",
  );
  for (const [key, count] of Object.entries(snapshot.providerCalls)) {
    const [purpose, status] = key.split(":");
    if (purpose && status && purposes.has(purpose) && statuses.has(status))
      lines.push(
        `durbash_ai_calls_total{purpose="${purpose}",status="${status}"} ${number(count)}`,
      );
  }
  lines.push(
    "# HELP durbash_pipeline_duration_seconds Observed stage duration.",
    "# TYPE durbash_pipeline_duration_seconds histogram",
  );
  for (const [stage, duration] of Object.entries(snapshot.stageDurations)) {
    if (!stages.has(stage)) continue;
    snapshot.durationBoundsMs.forEach((bound, index) => {
      lines.push(
        `durbash_pipeline_duration_seconds_bucket{stage="${stage}",le="${bound / 1000}"} ${number(duration.buckets[index] ?? 0)}`,
      );
    });
    lines.push(
      `durbash_pipeline_duration_seconds_bucket{stage="${stage}",le="+Inf"} ${number(duration.count)}`,
      `durbash_pipeline_duration_seconds_sum{stage="${stage}"} ${number(duration.sumMs) / 1000}`,
      `durbash_pipeline_duration_seconds_count{stage="${stage}"} ${number(duration.count)}`,
    );
  }
  for (const [name, value, help] of [
    ["input_tokens", snapshot.inputTokens, "Actual provider input tokens."],
    [
      "output_tokens",
      snapshot.outputTokens,
      "Actual provider output tokens including reasoning when applicable.",
    ],
    [
      "cached_input_tokens",
      snapshot.cachedInputTokens,
      "Cached subset of actual input tokens.",
    ],
    [
      "usage_missing_calls",
      snapshot.usageMissingCalls,
      "Calls with unavailable provider usage.",
    ],
    [
      "quota_denied_calls",
      snapshot.quotaDeniedCalls,
      "Requests denied before provider dispatch.",
    ],
    [
      "estimated_cost_usd",
      snapshot.estimatedCostUsd,
      "Estimated USD cost only for calls with configured rates and known usage.",
    ],
    ["priced_calls", snapshot.pricedCalls, "Calls included in estimated cost."],
    [
      "unpriced_calls",
      snapshot.unpricedCalls,
      "Calls excluded from estimated cost.",
    ],
  ] as const)
    lines.push(
      `# HELP durbash_ai_${name}_total ${help}`,
      `# TYPE durbash_ai_${name}_total counter`,
      `durbash_ai_${name}_total ${number(value)}`,
    );
  return `${lines.join("\n")}\n`;
}
