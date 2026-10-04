import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoanMessagingMetrics } from "@durbash/contracts";
import { STAFF_SESSION } from "./staff-http";
import {
  parseMessagingMetrics,
  readMessagingMetrics,
  type MessagingMetricsFilter,
} from "./messaging-metrics-api";

const filter: MessagingMetricsFilter = {
  period: "7d",
  channel: "whatsapp-cloud",
  campaignId: "campaign-1",
};
export const messagingMetricsFixture: LoanMessagingMetrics = {
  period: "7d",
  channel: "whatsapp-cloud",
  simulated: false,
  campaignId: "campaign-1",
  timeZone: "Asia/Kolkata",
  from: "2026-09-27T18:30:00.000Z",
  to: "2026-10-04T12:00:00.000Z",
  generatedAt: "2026-10-04T12:00:00.000Z",
  totals: {
    sent: 4,
    received: 3,
    leadsReached: 3,
    leadsReplied: 2,
    replyRate: 66.7,
    delivered: 3,
    deliveryRate: 75,
    failed: 1,
    receiptsObserved: 4,
  },
  breakdown: { opening: 1, followUp: 1, aiReply: 1, advisorReply: 1 },
  trend: [
    "2026-09-28",
    "2026-09-29",
    "2026-09-30",
    "2026-10-01",
    "2026-10-02",
    "2026-10-03",
    "2026-10-04",
  ].map((date, index) => ({
    date,
    sent: index >= 5 ? 2 : 0,
    received: index === 4 ? 1 : index === 6 ? 2 : 0,
  })),
  queue: { waiting: 12, processing: 3, failed: 2, uncertain: 1 },
};
afterEach(() => vi.unstubAllGlobals());

describe("message activity transport", () => {
  it("keeps staff cookies and legacy bearer transport separate, with no cache", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => Response.json(messagingMetricsFixture));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    expect(
      await readMessagingMetrics(STAFF_SESSION, filter, controller.signal),
    ).toEqual(messagingMetricsFixture);
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/v1/loan-messaging/metrics?period=7d&channel=whatsapp-cloud&campaignId=campaign-1",
      expect.objectContaining({
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      }),
    );
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    await readMessagingMetrics(" legacy-token ", filter, controller.signal);
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        credentials: "omit",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer legacy-token",
        },
      }),
    );
  });
  it("encodes campaign IDs and omits campaign when all are selected", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ ...messagingMetricsFixture, campaignId: null }),
      );
    vi.stubGlobal("fetch", fetch);
    await readMessagingMetrics(
      "token",
      { ...filter, campaignId: "" },
      new AbortController().signal,
    );
    expect(fetch.mock.calls[0]?.[0]).not.toContain("campaignId");
    fetch.mockResolvedValue(
      Response.json({ ...messagingMetricsFixture, campaignId: "campaign/&?" }),
    );
    await readMessagingMetrics(
      "token",
      { ...filter, campaignId: "campaign/&?" },
      new AbortController().signal,
    );
    expect(fetch.mock.calls[1]?.[0]).toContain("campaignId=campaign%2F%26%3F");
  });
  it.each([401, 403, 500])("shows safe errors for HTTP %s", async (status) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { error: { message: "private-server-data" } },
            { status },
          ),
        ),
    );
    await expect(
      readMessagingMetrics("token", filter, new AbortController().signal),
    ).rejects.not.toThrow("private-server-data");
  });
  it("cancels superseded requests without treating them as a network failure", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        controller.abort();
        throw new Error("private-server-data");
      }),
    );
    await expect(
      readMessagingMetrics("token", filter, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it("does not request data without a workspace credential", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      readMessagingMetrics(" ", filter, new AbortController().signal),
    ).rejects.toThrow("Connect your workspace");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("message activity validation", () => {
  it("accepts the complete aggregate DTO and strips unexpected fields", () => {
    expect(
      parseMessagingMetrics(
        {
          ...messagingMetricsFixture,
          text: "private message",
          totals: {
            ...messagingMetricsFixture.totals,
            contactName: "private customer",
          },
        },
        filter,
      ),
    ).toEqual(messagingMetricsFixture);
  });
  it.each([
    { ...messagingMetricsFixture, channel: "whap" },
    { ...messagingMetricsFixture, campaignId: "campaign-2" },
    { ...messagingMetricsFixture, period: "today" },
    { ...messagingMetricsFixture, timeZone: "UTC" },
    { ...messagingMetricsFixture, simulated: true },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, sent: -1 },
    },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, received: 1.5 },
    },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, leadsReplied: 4 },
    },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, delivered: 5 },
    },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, receiptsObserved: 5 },
    },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, deliveryRate: Number.NaN },
    },
    {
      ...messagingMetricsFixture,
      totals: { ...messagingMetricsFixture.totals, replyRate: 101 },
    },
    {
      ...messagingMetricsFixture,
      queue: { waiting: 1, processing: 0, failed: -1, uncertain: 0 },
    },
    { ...messagingMetricsFixture, trend: [] },
    {
      ...messagingMetricsFixture,
      trend: [...messagingMetricsFixture.trend].reverse(),
    },
    {
      ...messagingMetricsFixture,
      trend: messagingMetricsFixture.trend.map((item) => ({
        ...item,
        sent: 1,
      })),
    },
    {
      ...messagingMetricsFixture,
      breakdown: { ...messagingMetricsFixture.breakdown, opening: 2 },
    },
    { ...messagingMetricsFixture, from: "2026-10-04T12:01:00Z" },
  ])("rejects invalid or mismatched aggregate responses", (value) => {
    expect(() => parseMessagingMetrics(value, filter)).toThrow(
      "invalid message activity",
    );
  });
  it("accepts a real empty midnight window without inventing rates", () => {
    const empty: LoanMessagingMetrics = {
      ...messagingMetricsFixture,
      period: "today",
      from: "2026-10-03T18:30:00Z",
      to: "2026-10-03T18:30:00Z",
      totals: {
        sent: 0,
        received: 0,
        leadsReached: 0,
        leadsReplied: 0,
        replyRate: null,
        delivered: 0,
        deliveryRate: null,
        failed: 0,
        receiptsObserved: 0,
      },
      breakdown: { opening: 0, followUp: 0, aiReply: 0, advisorReply: 0 },
      trend: [{ date: "2026-10-04", sent: 0, received: 0 }],
    };
    expect(
      parseMessagingMetrics(empty, { ...filter, period: "today" }),
    ).toEqual(empty);
  });
  it("keeps unavailable Whap delivery statistics distinct from zeros", () => {
    const simulated: LoanMessagingMetrics = {
      ...messagingMetricsFixture,
      channel: "whap",
      simulated: true,
      totals: {
        ...messagingMetricsFixture.totals,
        delivered: null,
        deliveryRate: null,
        failed: null,
        receiptsObserved: 0,
      },
    };
    expect(
      parseMessagingMetrics(simulated, { ...filter, channel: "whap" }),
    ).toEqual(simulated);
    expect(() =>
      parseMessagingMetrics(
        { ...simulated, totals: { ...simulated.totals, delivered: 0 } },
        { ...filter, channel: "whap" },
      ),
    ).toThrow("invalid message activity");
  });
});
