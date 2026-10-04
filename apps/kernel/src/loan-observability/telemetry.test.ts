import { describe, expect, it, vi } from "vitest";
import {
  InMemorySpanExporter,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-node";
import type {
  LoanProviderCallObservation,
  LoanTelemetryEvent,
  LoanTelemetryWriter,
} from "./contracts.js";
import {
  createLoanTelemetry,
  loanTraceId,
  observeLoanResponsesRequest,
} from "./telemetry.js";
import { providerThrottled } from "../composition/postgres-loan-provider-budget.js";
import { createBudgetedOpenAiFetch } from "../loan-server/provider-limits.js";
import { loadLoanWorkerConfig } from "../loan-server/worker-config.js";

const scope = {
  workspaceId: "workspace-a",
  traceId: "11111111111141118111111111111111",
  contactId: "customer-a",
};
function sink() {
  const events: LoanTelemetryEvent[] = [],
    calls: LoanProviderCallObservation[] = [];
  const writer: LoanTelemetryWriter = {
    record(event) {
      events.push(event);
    },
    observeProviderCall(value) {
      calls.push(value);
    },
    async flush() {},
  };
  return { events, calls, writer };
}
const body = {
  status: "completed",
  output: [{ content: [{ text: "PRIVATE MESSAGE NEVER LOGGED" }] }],
  usage: {
    input_tokens: 100,
    output_tokens: 20,
    input_tokens_details: { cached_tokens: 25 },
  },
};
function observation(
  overrides: Partial<LoanProviderCallObservation> = {},
): LoanProviderCallObservation {
  return {
    purpose: "reply",
    provider: "openai",
    model: "test-model",
    physicalCallId: "call-1",
    status: "succeeded",
    startedAt: "2026-10-04T00:00:00Z",
    finishedAt: "2026-10-04T00:00:01Z",
    durationMs: 1000,
    usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 25 },
    estimatedCostUsd: null,
    attempted: true,
    ...overrides,
  };
}
describe("privacy-bounded loan telemetry", () => {
  it("keeps concurrent customers isolated and carries a durable trace across nested request IDs", async () => {
    const saved = sink();
    const telemetry = createLoanTelemetry({
      sink: saved.writer,
      serviceRole: "messaging-worker",
    });
    await Promise.all(
      [
        scope,
        {
          ...scope,
          traceId: "22222222222242228222222222222222",
          contactId: "customer-b",
        },
      ].map((correlation) =>
        telemetry.withCorrelation({ ...correlation, attempt: 2 }, async () => {
          await Promise.resolve();
          await telemetry.run(
            {
              workspaceId: correlation.workspaceId,
              traceId: "33333333-3333-4333-8333-333333333333",
              turnId: `turn-${correlation.contactId}`,
            },
            "llm",
            async () => {
              telemetry.observeProviderCall(observation());
            },
          );
        }),
      ),
    );
    expect(saved.calls.map((call) => call.correlation)).toEqual(
      expect.arrayContaining([
        { ...scope, attempt: 2, turnId: "turn-customer-a" },
        {
          ...scope,
          traceId: "22222222222242228222222222222222",
          contactId: "customer-b",
          attempt: 2,
          turnId: "turn-customer-b",
        },
      ]),
    );
    expect(telemetry.snapshot().events).toEqual({
      "llm:started": 2,
      "llm:succeeded": 2,
    });
  });

  it("exports only manual safe spans under the stable message trace and prices cached input once", async () => {
    const saved = sink(),
      exporter = new InMemorySpanExporter();
    const telemetry = createLoanTelemetry({
      sink: saved.writer,
      serviceRole: "messaging-worker",
      exporter,
      pricing: {
        "test-model": {
          inputPerMillionUsd: 2,
          outputPerMillionUsd: 8,
          cachedInputPerMillionUsd: 0.5,
        },
      },
    });
    await telemetry.run(scope, "llm", async () => {
      await observeLoanResponsesRequest(
        telemetry,
        {
          model: "test-model",
          purpose: "reply",
          businessRound: 1,
          repairAttempt: 0,
        },
        async () => Response.json(body),
        (response) => response.json(),
      );
      telemetry.record({
        correlation: { ...scope, prompt: "PRIVATE PROMPT" } as typeof scope,
        stage: "tools",
        outcome: "failed",
        errorCode: "my-secret-password",
        occurredAt: new Date().toISOString(),
        crm: "PRIVATE CRM",
      } as LoanTelemetryEvent);
    });
    await telemetry.flush();
    const spans = exporter.getFinishedSpans();
    expect(spans.length).toBeGreaterThanOrEqual(3);
    expect(
      spans.every((span) => span.spanContext().traceId === scope.traceId),
    ).toBe(true);
    expect(
      JSON.stringify([
        saved.events,
        saved.calls,
        spans.map((span) => span.attributes),
      ]),
    ).not.toMatch(/PRIVATE|my-secret-password/u);
    expect(saved.calls[0]?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 25,
    });
    expect(saved.calls[0]?.estimatedCostUsd).toBeCloseTo(
      (75 * 2 + 25 * 0.5 + 20 * 8) / 1000000,
    );
    expect(telemetry.snapshot()).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 25,
      pricedCalls: 1,
      unpricedCalls: 0,
    });
    await telemetry.shutdown();
  });

  it("preserves results and original exceptions when persistence/export fail, with bounded shutdown", async () => {
    const writer: LoanTelemetryWriter = {
      record() {
        throw new Error("database password");
      },
      observeProviderCall() {
        throw new Error("private provider output");
      },
      flush: () => new Promise(() => {}),
    };
    const exporter: SpanExporter = {
      export() {},
      shutdown: () => new Promise(() => {}),
    };
    const telemetry = createLoanTelemetry({
      sink: writer,
      serviceRole: "api",
      exporter,
      shutdownTimeoutMs: 20,
    });
    await expect(telemetry.run(scope, "context", async () => 42)).resolves.toBe(
      42,
    );
    const error = new Error("PRIVATE ERROR STACK");
    await expect(
      telemetry.run(scope, "llm", async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await telemetry.withCorrelation(scope, async () =>
      telemetry.observeProviderCall(observation()),
    );
    const before = Date.now();
    await telemetry.shutdown();
    expect(Date.now() - before).toBeLessThan(250);
  });

  it("reports physical429 separately from a quota refusal without inventing usage or paid calls", async () => {
    const saved = sink();
    const telemetry = createLoanTelemetry({
      sink: saved.writer,
      serviceRole: "messaging-worker",
    });
    const reserve = vi
      .fn()
      .mockRejectedValueOnce(providerThrottled(250))
      .mockResolvedValue(undefined);
    const block = vi.fn(async () => {});
    const network = vi.fn(
      async () =>
        new Response(null, { status: 429, headers: { "retry-after": "2" } }),
    );
    const request = createBudgetedOpenAiFetch(
      { reserve, block },
      loadLoanWorkerConfig({}),
      network,
    );
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(
        telemetry.withCorrelation(scope, () =>
          observeLoanResponsesRequest(
            telemetry,
            { model: "test-model", purpose: "reply" },
            () =>
              request("https://api.openai.com/v1/responses", { body: "{}" }),
            (response) => response.json(),
          ),
        ),
      ).rejects.toMatchObject({ code: "LOAN_PROVIDER_THROTTLED" });
    expect(network).toHaveBeenCalledTimes(1);
    expect(saved.calls).toMatchObject([
      { attempted: false, status: "throttled", usage: null },
      { attempted: true, httpStatus: 429, status: "throttled", usage: null },
    ]);
    expect(telemetry.snapshot()).toMatchObject({
      providerCalls: { "reply:throttled": 1 },
      quotaDeniedCalls: 1,
      usageMissingCalls: 1,
      unpricedCalls: 1,
      inputTokens: 0,
    });
  });

  it.each([
    null,
    { inputTokens: 10, outputTokens: 5, cachedInputTokens: 11 },
    { inputTokens: -1, outputTokens: 5, cachedInputTokens: 0 },
  ])("leaves invalid or absent usage unknown", async (usage) => {
    const saved = sink();
    const telemetry = createLoanTelemetry({
      sink: saved.writer,
      serviceRole: "worker",
    });
    await telemetry.withCorrelation(scope, async () =>
      telemetry.observeProviderCall(observation({ usage })),
    );
    expect(saved.calls[0]).toMatchObject({
      usage: null,
      estimatedCostUsd: null,
    });
    expect(telemetry.snapshot()).toMatchObject({
      usageMissingCalls: 1,
      inputTokens: 0,
      unpricedCalls: 1,
    });
  });

  it("normalizes UUID trace IDs and returns detached metric snapshots", () => {
    expect(loanTraceId("11111111-1111-4111-8111-111111111111")).toBe(
      scope.traceId,
    );
    const telemetry = createLoanTelemetry({
      sink: sink().writer,
      serviceRole: "api",
    });
    const snapshot = telemetry.snapshot();
    snapshot.events["llm:succeeded"] = 100;
    expect(telemetry.snapshot().events).toEqual({});
  });

  it("keeps queue wait on the started event without mixing it into processing latency", () => {
    const saved = sink();
    const telemetry = createLoanTelemetry({
      sink: saved.writer,
      serviceRole: "messaging-worker",
    });
    telemetry.record({
      correlation: scope,
      stage: "queue",
      outcome: "started",
      occurredAt: new Date().toISOString(),
      durationMs: 3000,
    });
    telemetry.record({
      correlation: scope,
      stage: "queue",
      outcome: "succeeded",
      occurredAt: new Date().toISOString(),
      durationMs: 50,
    });
    expect(saved.events[0]?.durationMs).toBe(3000);
    expect(telemetry.snapshot().stageDurations["queue"]).toMatchObject({
      count: 1,
      sumMs: 50,
      buckets: [0, 1, 1, 1, 1, 1, 1, 1, 1],
    });
  });
});
