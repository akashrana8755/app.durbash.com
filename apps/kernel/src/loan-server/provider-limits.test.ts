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
afterEach(() => vi.useRealTimers());

describe("shared provider reservations", () => {
  it("reserves every physical model request including repair and post-tool continuation", async () => {
    const allowance = budget();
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
    });
    await adapter.generate(context);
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
    await adapter.generate(context, continuation);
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
