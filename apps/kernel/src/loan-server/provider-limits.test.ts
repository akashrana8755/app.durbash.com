import {
  createLoanTelemetry,
  observeLoanResponsesRequest,
} from "../loan-observability/telemetry.js";
import type { LoanProviderCallObservation } from "../loan-observability/contracts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PostgresLoanProviderBudget } from "../composition/postgres-loan-provider-budget.js";
import { providerThrottled } from "../composition/postgres-loan-provider-budget.js";
import type { LoanContextPackage } from "../loan-context/types.js";
import type {
  LoanResponseContinuation,
  LoanResponseSender,
} from "../loan-response/contracts.js";
import { OpenAiLoanResponseModel } from "../loan-response/model.js";
import { TOOL_DEFINITIONS } from "../loan-tools/registry.js";
import {
  createBudgetedOpenAiFetch,
  estimateLoanProviderTokens,
  withLoanSendBudget,
} from "./provider-limits.js";
import { loadLoanWorkerConfig } from "./worker-config.js";

const config = loadLoanWorkerConfig({});
const endpoint = "https://api.openai.com/v1/responses";
const context = {
  disposition: "READY",
  identity: { inboundMessageId: "message-1" },
  llmRequest: { messages: [{ role: "user", content: "Loan enquiry" }] },
  trace: { inputTokenLimit: 32000 },
} as unknown as LoanContextPackage;
const proposal = {
  intent: {
    primary: "enquiry",
    secondary: [],
    confidence: 1,
    evidenceMessageIds: ["message-1"],
  },
  sentiment: {
    label: "NEUTRAL" as const,
    confidence: 1,
    evidenceMessageIds: ["message-1"],
  },
  replyDraft: {
    text: "How can I help?",
    language: "en",
    evidenceRefs: ["message-1"],
  },
  proposedActions: Object.fromEntries(
    TOOL_DEFINITIONS.map(({ name }) => [name, null]),
  ),
};
function completed(value: unknown) {
  return Response.json({
    status: "completed",
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      input_tokens_details: { cached_tokens: 25 },
    },
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: JSON.stringify(value) }],
      },
    ],
  });
}
function budget() {
  return {
    reserve: vi
      .fn<PostgresLoanProviderBudget["reserve"]>()
      .mockResolvedValue(undefined),
    block: vi
      .fn<PostgresLoanProviderBudget["block"]>()
      .mockResolvedValue(undefined),
  };
}
function observeRequest(request: typeof fetch, url = endpoint) {
  const calls: LoanProviderCallObservation[] = [];
  const telemetry = createLoanTelemetry({
    serviceRole: "messaging-worker",
    sink: {
      record() {},
      observeProviderCall(call) {
        calls.push(call);
      },
      async flush() {},
    },
  });
  return {
    calls,
    telemetry,
    invoke: () =>
      telemetry.withCorrelation(
        {
          workspaceId: "workspace",
          traceId: "11111111111141118111111111111111",
        },
        () =>
          observeLoanResponsesRequest(
            telemetry,
            { model: "test-model", purpose: "reply" },
            () => request(url, { body: "{}" }),
            (response) => response.json(),
          ),
      ),
  };
}
afterEach(() => vi.useRealTimers());

describe("shared provider reservations", () => {
  it.each([
    ["mutable", new Error("private database outage")],
    ["frozen", Object.freeze(new Error("private database outage"))],
  ] as const)(
    "preserves the original %s reservation error and records no physical request",
    async (_kind, error) => {
      const allowance = budget();
      allowance.reserve.mockRejectedValueOnce(error);
      const ownProperties = Object.getOwnPropertyNames(error);
      const network = vi.fn<typeof fetch>();
      const observed = observeRequest(
        createBudgetedOpenAiFetch(allowance, config, network),
      );
      await expect(observed.invoke()).rejects.toBe(error);
      expect(Object.getOwnPropertyNames(error)).toEqual(ownProperties);
      expect(network).not.toHaveBeenCalled();
      expect(observed.calls).toHaveLength(1);
      expect(observed.calls[0]).toMatchObject({
        attempted: false,
        status: "failed",
        usage: null,
        estimatedCostUsd: null,
      });
      expect(observed.calls[0]?.httpStatus).toBeUndefined();
      expect(observed.telemetry.snapshot()).toMatchObject({
        providerCalls: {},
        quotaDeniedCalls: 1,
        usageMissingCalls: 0,
        unpricedCalls: 0,
      });
      expect(JSON.stringify(observed.calls)).not.toContain(
        "private database outage",
      );
    },
  );

  it.each([
    [
      "frozen database error",
      Object.freeze(new Error("private block failure")),
    ],
    ["frozen legacy preflight flag", Object.freeze(providerThrottled(200))],
  ] as const)(
    "retains physical429 evidence when writing shared backoff fails with a %s",
    async (_kind, error) => {
      const allowance = budget();
      allowance.block.mockRejectedValueOnce(error);
      const ownProperties = Object.getOwnPropertyNames(error);
      const response = new Response("private provider rate-limit response", {
        status: 429,
        headers: { "retry-after": "2" },
      });
      const network = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
      const observed = observeRequest(
        createBudgetedOpenAiFetch(allowance, config, network),
      );
      await expect(observed.invoke()).rejects.toBe(error);
      expect(Object.getOwnPropertyNames(error)).toEqual(ownProperties);
      expect(network).toHaveBeenCalledTimes(1);
      expect(allowance.block).toHaveBeenCalledWith("openai", 2000);
      expect(response.bodyUsed).toBe(true);
      expect(observed.calls).toHaveLength(1);
      expect(observed.calls[0]).toMatchObject({
        attempted: true,
        httpStatus: 429,
        status: "throttled",
        usage: null,
        estimatedCostUsd: null,
      });
      expect(observed.telemetry.snapshot()).toMatchObject({
        providerCalls: { "reply:throttled": 1 },
        quotaDeniedCalls: 0,
        usageMissingCalls: 1,
        unpricedCalls: 1,
      });
      expect(JSON.stringify(observed.calls)).not.toMatch(
        /private block failure|private provider rate-limit response/u,
      );
    },
  );

  it("rejects unsupported provider inputs without recording a physical attempt", async () => {
    const allowance = budget();
    const network = vi.fn<typeof fetch>();
    const observed = observeRequest(
      createBudgetedOpenAiFetch(allowance, config, network),
      "https://example.com",
    );
    await expect(observed.invoke()).rejects.toThrow(
      "Unsupported budgeted provider request",
    );
    expect(network).not.toHaveBeenCalled();
    expect(allowance.reserve).not.toHaveBeenCalled();
    expect(observed.calls[0]).toMatchObject({
      attempted: false,
      status: "failed",
      usage: null,
    });
  });

  it("replaces stale preflight evidence when a later physical request rejects with the same frozen error", async () => {
    const error = Object.freeze(new Error("shared failure instance"));
    const allowance = budget();
    allowance.reserve.mockRejectedValueOnce(error);
    const network = vi.fn<typeof fetch>().mockRejectedValue(error);
    const observed = observeRequest(
      createBudgetedOpenAiFetch(allowance, config, network),
    );
    await expect(observed.invoke()).rejects.toBe(error);
    await expect(observed.invoke()).rejects.toBe(error);
    expect(network).toHaveBeenCalledTimes(1);
    expect(observed.calls).toMatchObject([
      { attempted: false, status: "failed" },
      { attempted: true, status: "unknown" },
    ]);
    expect(observed.telemetry.snapshot()).toMatchObject({
      quotaDeniedCalls: 1,
      providerCalls: { "reply:unknown": 1 },
    });
  });

  it("retains a physical429 when body cleanup fails after successful shared backoff", async () => {
    const error: Error = Object.freeze(
      new Error("private response cleanup failure"),
    );
    const allowance = budget();
    const response = new Response(
      new ReadableStream({
        cancel() {
          throw error;
        },
      }),
      { status: 429 },
    );
    const network = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    const observed = observeRequest(
      createBudgetedOpenAiFetch(allowance, config, network),
    );
    await expect(observed.invoke()).rejects.toBe(error);
    expect(network).toHaveBeenCalledTimes(1);
    expect(allowance.block).toHaveBeenCalledTimes(1);
    expect(observed.calls[0]).toMatchObject({
      attempted: true,
      httpStatus: 429,
      status: "throttled",
      usage: null,
    });
  });

  it("keeps the original backoff write error when response cleanup also fails", async () => {
    const error = Object.freeze(new Error("private database failure"));
    const allowance = budget();
    allowance.block.mockRejectedValueOnce(error);
    const response = new Response(
      new ReadableStream({
        cancel() {
          throw new Error("cleanup failure");
        },
      }),
      { status: 429 },
    );
    const observed = observeRequest(
      createBudgetedOpenAiFetch(allowance, config, async () => response),
    );
    await expect(observed.invoke()).rejects.toBe(error);
    expect(observed.calls[0]).toMatchObject({
      attempted: true,
      httpStatus: 429,
      status: "throttled",
    });
  });

  it("reserves every physical model request including repair and post-tool continuation", async () => {
    const allowance = budget();
    const calls: LoanProviderCallObservation[] = [];
    const telemetry = createLoanTelemetry({
      serviceRole: "test",
      sink: {
        record() {},
        observeProviderCall(call) {
          calls.push(call);
        },
        async flush() {},
      },
    });
    const scope = {
      workspaceId: "workspace",
      traceId: "11111111111141118111111111111111",
    };
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        completed({
          ...proposal,
          replyDraft: { ...proposal.replyDraft, text: "" },
        }),
      )
      .mockImplementation(async () => completed(proposal));
    const adapter = new OpenAiLoanResponseModel({
      apiKey: "test-provider-key-that-is-not-real",
      model: "gpt-4.1-mini-2025-04-14",
      timeoutMs: 1000,
      fetch: createBudgetedOpenAiFetch(allowance, config, network),
      telemetry,
    });
    await telemetry.withCorrelation(scope, () => adapter.generate(context));
    const continuation: LoanResponseContinuation = {
      round: 2,
      previousOutput: {
        ...proposal,
        proposedActions: [
          {
            id: "update",
            tool: "update_contact_details",
            arguments: { fields: { city: "Mumbai" } },
            evidenceMessageIds: ["message-1"],
            evidenceAttachmentIds: [],
          },
        ],
      },
      toolResult: {
        results: [
          {
            actionId: "update",
            tool: "update_contact_details",
            status: "APPLIED",
            code: "OK",
            changedFields: ["contact.city"],
          },
        ],
        workspaceRevision: "2",
        summaryVersion: null,
        suppressReply: false,
      },
    };
    await telemetry.withCorrelation(scope, () =>
      adapter.generate(context, continuation),
    );
    expect(
      calls.map(({ purpose, businessRound, repairAttempt, usage }) => ({
        purpose,
        businessRound,
        repairAttempt,
        usage,
      })),
    ).toEqual([
      {
        purpose: "reply",
        businessRound: 1,
        repairAttempt: 0,
        usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 25 },
      },
      {
        purpose: "repair",
        businessRound: 1,
        repairAttempt: 1,
        usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 25 },
      },
      {
        purpose: "continuation",
        businessRound: 2,
        repairAttempt: 0,
        usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 25 },
      },
    ]);
    expect(new Set(calls.map((call) => call.physicalCallId)).size).toBe(3);
    expect(telemetry.snapshot().inputTokens).toBe(300);
    expect(network).toHaveBeenCalledTimes(3);
    expect(allowance.reserve).toHaveBeenCalledTimes(3);
    for (const [index, call] of network.mock.calls.entries()) {
      expect(allowance.reserve.mock.calls[index]).toEqual([
        "openai",
        {
          requests: 1,
          tokens: estimateLoanProviderTokens(call[1]!.body as string),
        },
        {
          windowMs: 60000,
          requests: config.aiRequestsPerMinute,
          tokens: config.aiTokensPerMinute,
        },
      ]);
    }
  });

  it("does not emit a repair request when that physical attempt cannot reserve capacity", async () => {
    const allowance = budget();
    allowance.reserve
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(providerThrottled(725));
    const network = vi.fn<typeof fetch>().mockImplementation(async () =>
      completed({
        ...proposal,
        replyDraft: { ...proposal.replyDraft, text: "" },
      }),
    );
    const adapter = new OpenAiLoanResponseModel({
      apiKey: "test-provider-key-that-is-not-real",
      model: "gpt-4.1-mini-2025-04-14",
      timeoutMs: 1000,
      fetch: createBudgetedOpenAiFetch(allowance, config, network),
    });
    await expect(adapter.generate(context)).rejects.toMatchObject({
      code: "LOAN_PROVIDER_THROTTLED",
      details: { retryAfterMs: 725 },
    });
    expect(allowance.reserve).toHaveBeenCalledTimes(2);
    expect(network).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["2.5", 2500],
    ["0.1", 1000],
    ["900", 300000],
    ["invalid", 60000],
    [null, 60000],
  ] as const)(
    "shares provider 429 backoff from Retry-After %s",
    async (retryAfter, expected) => {
      const allowance = budget();
      const response = new Response("rate limited", {
        status: 429,
        headers: retryAfter ? { "retry-after": retryAfter } : {},
      });
      const network = vi.fn<typeof fetch>().mockResolvedValue(response);
      const request = createBudgetedOpenAiFetch(allowance, config, network);
      await expect(
        request(endpoint, {
          body: JSON.stringify({ input: "hello", max_output_tokens: 100 }),
        }),
      ).rejects.toMatchObject({
        code: "LOAN_PROVIDER_THROTTLED",
        retryable: true,
        details: { retryAfterMs: expected },
      });
      expect(allowance.block).toHaveBeenCalledWith("openai", expected);
      expect(response.bodyUsed).toBe(true);
    },
  );

  it("supports HTTP-date retry-after without trusting malformed dates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T12:00:00Z"));
    const allowance = budget();
    const request = createBudgetedOpenAiFetch(
      allowance,
      config,
      async () =>
        new Response(null, {
          status: 429,
          headers: { "retry-after": "Sat, 03 Oct 2026 12:00:30 GMT" },
        }),
    );
    await expect(request(endpoint, { body: "{}" })).rejects.toMatchObject({
      code: "LOAN_PROVIDER_THROTTLED",
      details: { retryAfterMs: 30000 },
    });
    expect(allowance.block).toHaveBeenCalledWith("openai", 30000);
  });

  it("bounds sender keys and preserves private-field methods and getters on a shared media transport", async () => {
    const allowance = budget();
    class Transport {
      #value = "private-transport";
      get label() {
        return this.#value;
      }
      async beforeDispatch() {
        expect(this.#value).toBe("private-transport");
      }
      async sendText() {
        return { providerMessageId: this.#value };
      }
      async fetchMedia() {
        return this.#value;
      }
    }
    const original = new Transport();
    const sender: Transport & LoanResponseSender = withLoanSendBudget(
      original,
      allowance,
      { ...config, sendsPerSecond: 1 },
    );
    expect(sender.label).toBe("private-transport");
    expect(await sender.fetchMedia()).toBe("private-transport");
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The proxy must support detached media methods.
    const detached = sender.fetchMedia;
    expect(await detached()).toBe("private-transport");
    await sender.beforeDispatch({
      accountId: "a".repeat(128),
      kind: "REPLY",
      document: true,
    });
    expect(allowance.reserve.mock.calls[0]?.[0]).toMatch(/^send:[a-f0-9]{64}$/);
    expect(allowance.reserve.mock.calls[0]?.slice(1)).toEqual([
      { requests: 1 },
      { windowMs: 1000, requests: 1 },
    ]);
    expect(await sender.sendText()).toEqual({
      providerMessageId: "private-transport",
    });
  });

  it.each([
    [0, 1],
    [-20, 1],
    [1.2, 2],
    [300001, 300000],
    [NaN, 60000],
    [Infinity, 60000],
  ])("bounds retry metadata from %s to %s milliseconds", (input, expected) => {
    expect(providerThrottled(input)).toMatchObject({
      code: "LOAN_PROVIDER_THROTTLED",
      details: { retryAfterMs: expected },
      providerAttempted: false,
    });
  });

  it("preserves a short send reservation delay before any network call", async () => {
    const allowance = budget();
    const sendText = vi.fn(async () => ({ providerMessageId: "sent" }));
    const refusal = providerThrottled(725);
    allowance.reserve.mockRejectedValueOnce(refusal);
    const sender: LoanResponseSender = withLoanSendBudget(
      { sendText },
      allowance,
      config,
    );
    await expect(
      sender.beforeDispatch!({ accountId: "test", kind: "REPLY" }),
    ).rejects.toBe(refusal);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("uses an additional bulk budget while leaving customer and advisor replies outside it", async () => {
    const allowance = budget();
    const sender: LoanResponseSender = withLoanSendBudget(
      { sendText: async () => ({ providerMessageId: "sent" }) },
      allowance,
      config,
    );
    await sender.beforeDispatch!({ accountId: "meta:test", kind: "LAUNCH" });
    await sender.beforeDispatch!({ accountId: "meta:test", kind: "ADVISOR" });
    expect(
      allowance.reserve.mock.calls.map(([key]) => key.endsWith(":bulk")),
    ).toEqual([true, false, false]);
    expect(allowance.reserve.mock.calls[0]?.[2].requests).toBe(3);
  });

  it("reserves conservative UTF-8 text and output estimates while replacing binary base64", () => {
    const text = JSON.stringify({ input: "ऋण आवेदन", max_output_tokens: 100 });
    expect(estimateLoanProviderTokens(text)).toBe(
      Buffer.byteLength(text, "utf8") + 100,
    );
    const first = estimateLoanProviderTokens(
      JSON.stringify({
        input: { image_url: "data:image/png;base64,AAA" },
        max_output_tokens: 100,
      }),
    );
    const second = estimateLoanProviderTokens(
      JSON.stringify({
        input: { image_url: `data:image/png;base64,${"A".repeat(100000)}` },
        max_output_tokens: 100,
      }),
    );
    expect(first).toBe(second);
    expect(first).toBeGreaterThan(6000);
  });

  it("rejects unsupported URLs and body types before reservation or egress", async () => {
    const allowance = budget();
    const network = vi.fn<typeof fetch>();
    const request = createBudgetedOpenAiFetch(allowance, config, network);
    await expect(
      request("https://example.com", { body: "{}" }),
    ).rejects.toThrow("Unsupported");
    await expect(request(endpoint)).rejects.toThrow("Unsupported");
    expect(allowance.reserve).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });
});
