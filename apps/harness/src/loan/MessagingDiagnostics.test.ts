import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  LoanActivityCall,
  LoanActivityDetail,
  LoanActivityItem,
  LoanObservabilitySummary,
} from "@durbash/contracts";
import {
  DiagnosticCalls,
  DiagnosticTrace,
  DiagnosticsActivityList,
  DiagnosticsSummary,
  diagnosticCallLabel,
  diagnosticOutcome,
  formatDiagnosticCost,
  formatDiagnosticCount,
  formatDiagnosticDuration,
} from "./MessagingDiagnostics";
import {
  parseDiagnosticsActivity,
  parseDiagnosticsDetail,
  parseDiagnosticsSummary,
  readDiagnosticsActivity,
  readDiagnosticsDetail,
  readDiagnosticsSummary,
} from "./diagnostics-api";

const item: LoanActivityItem = {
  inboxId: "123",
  traceId: "trace-opaque",
  accountId: "whap-account",
  providerMessageId: "provider-opaque",
  contactId: "contact-opaque",
  leadId: "lead-opaque",
  campaignId: "campaign-1",
  turnId: "turn-opaque",
  receivedAt: "2026-10-04T12:00:00.000Z",
  completedAt: "2026-10-04T12:00:03.000Z",
  attempts: 1,
  status: "sent",
  reason: null,
  measured: true,
};
const call: LoanActivityCall = {
  physicalCallId: "physical-1",
  purpose: "reply",
  model: "test-model",
  provider: "openai",
  status: "succeeded",
  attempted: true,
  businessRound: 1,
  repairAttempt: null,
  httpStatus: 200,
  errorCode: null,
  startedAt: item.receivedAt,
  finishedAt: item.completedAt!,
  durationMs: 2500,
  usage: { inputTokens: 1500, outputTokens: 75, cachedInputTokens: 500 },
  estimatedCostUsd: 0.000123,
};
const detail: LoanActivityDetail = {
  activity: item,
  events: [
    {
      id: "event-1",
      stage: "receipt",
      outcome: "succeeded",
      occurredAt: item.receivedAt,
      durationMs: 0,
      errorCode: null,
      attempt: null,
      turnId: null,
      jobId: null,
    },
    {
      id: "event-2",
      stage: "llm",
      outcome: "succeeded",
      occurredAt: item.completedAt!,
      durationMs: 2500,
      errorCode: null,
      attempt: 1,
      turnId: item.turnId,
      jobId: null,
    },
  ],
  calls: [call],
  truncated: false,
  historical: {
    admittedAt: item.receivedAt,
    contextBuiltAt: null,
    toolsCompletedAt: null,
    sendStartedAt: null,
    sentAt: item.completedAt,
    deliveryStatus: null,
    deliveryAt: null,
  },
};
const summary: LoanObservabilitySummary = {
  period: "today",
  from: "2026-10-03T18:30:00.000Z",
  to: "2026-10-04T12:30:00.000Z",
  timeZone: "Asia/Kolkata",
  messages: 3,
  measuredMessages: 2,
  calls: {
    attempted: 3,
    notAttempted: 1,
    succeeded: 2,
    failed: 0,
    unknown: 1,
    throttled: 1,
    repairs: 1,
    continuations: 1,
    documents: 0,
  },
  tokens: {
    inputTokens: 1500,
    outputTokens: 75,
    cachedInputTokens: 500,
    knownCalls: 1,
    unknownCalls: 2,
  },
  latency: { medianMs: 2500, p95Ms: 4500 },
  replyLatency: { medianMs: 6000, p95Ms: 9500, measuredReplies: 2 },
  outcomes: {
    queued: 0,
    processing: 0,
    sent: 2,
    completed: 0,
    paused: 0,
    suppressed: 0,
    failed: 0,
    unknown: 1,
  },
  replySuccessRate: 66.66666666666667,
  retryEvents: 1,
  estimatedCostUsd: 0.000123,
  costKnownCalls: 1,
  costUnknownCalls: 2,
};
afterEach(() => vi.unstubAllGlobals());

describe("owner messaging diagnostics transport and validation", () => {
  it("requests all supported filters, uses staff cookies, and keeps reads uncached", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ items: [item], nextCursor: "100" }));
    vi.stubGlobal("fetch", fetch);
    await readDiagnosticsActivity(
      {
        period: "7d",
        channel: "whap",
        campaignId: "campaign-1",
        contactId: "contact-opaque",
        status: "sent",
        after: "200",
        limit: 25,
      },
      new AbortController().signal,
    );
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/loan-observability/activity?limit=25&period=7d&channel=whap&campaignId=campaign-1&contactId=contact-opaque&status=sent&after=200",
      expect.objectContaining({
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      }),
    );
  });
  it("encodes opaque campaign IDs and reads selected detail and scoped summary", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          items: [{ ...item, campaignId: "campaign/&?" }],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(Response.json(detail))
      .mockResolvedValueOnce(Response.json(summary));
    vi.stubGlobal("fetch", fetch);
    await readDiagnosticsActivity(
      { campaignId: "campaign/&?" },
      new AbortController().signal,
    );
    expect(fetch.mock.calls[0]?.[0]).toContain("campaignId=campaign%2F%26%3F");
    expect(
      await readDiagnosticsDetail("123", new AbortController().signal),
    ).toEqual(detail);
    expect(fetch.mock.calls[1]?.[0]).toBe(
      "/api/v1/loan-observability/activity/123",
    );
    expect(
      await readDiagnosticsSummary("today", new AbortController().signal),
    ).toEqual(summary);
    expect(fetch.mock.calls[2]?.[0]).toBe(
      "/api/v1/loan-observability/summary?period=today",
    );
  });
  it.each([401, 403, 404, 500])(
    "does not expose server error bodies for HTTP %s",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            Response.json(
              { error: { message: "private prompt or credential" } },
              { status },
            ),
          ),
      );
      await expect(
        readDiagnosticsDetail("123", new AbortController().signal),
      ).rejects.not.toThrow("private prompt");
    },
  );
  it("does not request malformed IDs and preserves request cancellation", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      readDiagnosticsDetail("123/other", new AbortController().signal),
    ).rejects.toThrow("invalid messaging diagnostics");
    expect(fetch).not.toHaveBeenCalled();
    const controller = new AbortController();
    fetch.mockImplementation(() => {
      controller.abort();
      throw new Error("private request body");
    });
    await expect(
      readDiagnosticsSummary("today", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it("whitelists diagnostic metadata and strips message text, prompts, documents and provider bodies", () => {
    const parsed = parseDiagnosticsDetail(
      {
        ...detail,
        prompt: "private",
        activity: { ...item, phone: "private", text: "private" },
        events: detail.events.map((event) => ({
          ...event,
          documentText: "private",
        })),
        calls: [
          {
            ...call,
            requestBody: "private",
            responseBody: "private",
            usage: { ...call.usage, raw: "private" },
          },
        ],
      },
      "123",
    );
    expect(parsed).toEqual(detail);
    expect(JSON.stringify(parsed)).not.toContain("private");
    expect(
      parseDiagnosticsSummary(
        {
          ...summary,
          raw: "private",
          tokens: { ...summary.tokens, raw: "private" },
        },
        "today",
      ),
    ).toEqual(summary);
  });
  it("preserves unknown usage and cost rather than replacing them with zero", () => {
    const unknown = {
      ...detail,
      calls: [{ ...call, usage: null, estimatedCostUsd: null }],
    };
    expect(parseDiagnosticsDetail(unknown, "123").calls[0]).toMatchObject({
      usage: null,
      estimatedCostUsd: null,
    });
    const unknownSummary = {
      ...summary,
      estimatedCostUsd: null,
      latency: { medianMs: null, p95Ms: null },
    };
    expect(parseDiagnosticsSummary(unknownSummary, "today")).toEqual(
      unknownSummary,
    );
  });
  it("rejects mismatched pages and invalid numeric observations", () => {
    for (const query of [
      { campaignId: "other" },
      { contactId: "other" },
      { status: "failed" as const },
      { channel: "whatsapp-cloud" as const },
    ])
      expect(() =>
        parseDiagnosticsActivity({ items: [item], nextCursor: null }, query),
      ).toThrow("invalid messaging diagnostics");
    expect(() => parseDiagnosticsDetail(detail, "124")).toThrow();
    for (const usage of [
      { inputTokens: -1, outputTokens: 1, cachedInputTokens: 0 },
      { inputTokens: 1, outputTokens: 1, cachedInputTokens: 2 },
      { inputTokens: 1, outputTokens: null, cachedInputTokens: 0 },
    ])
      expect(() =>
        parseDiagnosticsDetail(
          { ...detail, calls: [{ ...call, usage }] },
          "123",
        ),
      ).toThrow();
    expect(() =>
      parseDiagnosticsSummary({ ...summary, period: "30d" }, "today"),
    ).toThrow();
    expect(() =>
      parseDiagnosticsSummary(
        { ...summary, estimatedCostUsd: Number.NaN },
        "today",
      ),
    ).toThrow();
  });
});

describe("owner diagnostics presentation", () => {
  it("keeps unknown observations distinct from measured zero", () => {
    expect(formatDiagnosticCount(null)).toBe("Not recorded");
    expect(formatDiagnosticCount(0)).toBe("0");
    expect(formatDiagnosticDuration(null)).toBe("Not recorded");
    expect(formatDiagnosticDuration(0)).toBe("0 ms");
    expect(formatDiagnosticDuration(2500)).toBe("2.5 s");
    expect(formatDiagnosticDuration(120_000)).toBe("2 min");
    expect(formatDiagnosticDuration(119_999)).toBe("2 min");
    expect(formatDiagnosticCost(null)).toBe("Unavailable");
    expect(formatDiagnosticCost(0)).toBe("US$0.0000");
    expect(formatDiagnosticCost(0.000123)).toBe("US$0.000123");
  });
  it("shows partial workspace coverage and precise physical-request latency", () => {
    const html = renderToStaticMarkup(
      createElement(DiagnosticsSummary, { summary }),
    );
    for (const text of [
      "Workspace performance",
      "Median reply time",
      "95th percentile: 9.5 s",
      "AI request latency",
      "Median 2.5 s · P95 4.5 s",
      "Reply success",
      "66.7%",
      "Estimated AI cost",
      "partial",
      "2 unpriced",
      "2 attempted calls have no recorded token usage",
      "whole workspace",
      "1 continuations",
      "1 repairs",
    ])
      expect(html).toContain(text);
  });
  it("does not fabricate KPI zeros on loading, errors, or wholly unknown usage", () => {
    expect(
      renderToStaticMarkup(
        createElement(DiagnosticsSummary, { summary: null, loading: true }),
      ),
    ).toContain("Loading performance and AI usage");
    const error = renderToStaticMarkup(
      createElement(DiagnosticsSummary, { summary: null, error: "Offline" }),
    );
    expect(error).toContain("Offline");
    expect(error).not.toContain("md-kpis");
    const unknown = renderToStaticMarkup(
      createElement(DiagnosticsSummary, {
        summary: {
          ...summary,
          tokens: {
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            knownCalls: 0,
            unknownCalls: 3,
          },
          estimatedCostUsd: null,
          latency: { medianMs: null, p95Ms: null },
        },
      }),
    );
    expect(unknown.match(/Not recorded/g)?.length).toBe(5);
    expect(unknown).toContain("Unavailable");
    expect(unknown).not.toContain("US$0");
  });
  it("treats expected paused or skipped outcomes separately from failures", () => {
    expect(diagnosticOutcome("paused")).toEqual({
      label: "AI paused",
      tone: "neutral",
    });
    expect(diagnosticOutcome("suppressed")).toEqual({
      label: "Skipped",
      tone: "neutral",
    });
    expect(diagnosticOutcome("failed").tone).toBe("red");
    const html = renderToStaticMarkup(
      createElement(DiagnosticsActivityList, {
        page: {
          items: [
            { ...item, status: "paused", reason: "AI_PAUSED" },
            {
              ...item,
              inboxId: "122",
              status: "suppressed",
              reason: "NO_ACTIVE_BINDING",
              measured: false,
            },
          ],
          nextCursor: null,
        },
        campaigns: [{ id: "campaign-1", name: "Fictional home loan" }],
        contacts: [{ id: "contact-opaque", name: "Fictional customer" }],
      }),
    );
    expect(html).toContain("AI paused");
    expect(html).toContain("Skipped");
    expect(html).toContain("Historical record");
    expect(html).toContain("Fictional home loan");
    expect(html).toContain("Fictional customer");
    expect(html).toContain("Whap · simulated");
    expect(html).not.toContain("ln-badge-red");
  });
  it("shows observed timeline events without inferring missing steps", () => {
    const html = renderToStaticMarkup(
      createElement(DiagnosticTrace, { detail }),
    );
    for (const text of [
      "Processing timeline",
      "Receipt",
      "AI response",
      "0 ms",
      "2.5 s",
      "Not recorded:",
      "Missing events do not confirm",
      "Physical AI requests",
      "Round 1",
      "1,500",
      "500",
      "US$0.000123",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("Delivery completed");
    expect(
      renderToStaticMarkup(
        createElement(DiagnosticTrace, {
          detail: {
            ...detail,
            activity: { ...item, measured: false },
            events: [],
            calls: [],
            truncated: true,
          },
        }),
      ),
    ).toContain("saved milestones");
  });
  it("distinguishes business rounds, repairs, documents, unknown usage and quota deferral", () => {
    expect(
      diagnosticCallLabel({
        ...call,
        purpose: "continuation",
        businessRound: 2,
      }),
    ).toBe("Continuation");
    expect(
      diagnosticCallLabel({ ...call, purpose: "repair", repairAttempt: 1 }),
    ).toBe("Repair 1");
    expect(
      diagnosticCallLabel({ ...call, purpose: "document-extraction" }),
    ).toBe("Document · extraction");
    const html = renderToStaticMarkup(
      createElement(DiagnosticCalls, {
        calls: [
          { ...call, purpose: "continuation", businessRound: 2 },
          {
            ...call,
            physicalCallId: "physical-2",
            status: "throttled",
            attempted: false,
            usage: null,
            estimatedCostUsd: null,
            errorCode: "LOAN_PROVIDER_THROTTLED",
          },
        ],
      }),
    );
    expect(html).toContain("round 2");
    expect(html).toContain("1 attempted · 1 deferred");
    expect(html.match(/Not recorded/g)?.length).toBe(3);
    expect(html).toContain("Unavailable");
    expect(html).toContain("Deferred");
  });
  it("labels queue-start timing as wait time and preserves friendly names without adding transcript text", () => {
    const html = renderToStaticMarkup(
      createElement(DiagnosticTrace, {
        detail: {
          ...detail,
          events: [
            ...detail.events,
            {
              id: "event-queue",
              stage: "queue",
              outcome: "started",
              occurredAt: item.receivedAt,
              durationMs: 1000,
              errorCode: null,
              attempt: 1,
              turnId: null,
              jobId: null,
            },
          ],
        },
        contacts: [{ id: "contact-opaque", name: "Fictional customer" }],
      }),
    );
    expect(html).toContain("Wait time: 1 s");
    expect(html).toContain("Fictional customer");
    expect(html).toContain("contact-opaque");
    expect(html).not.toContain("Customer request");
  });
});
