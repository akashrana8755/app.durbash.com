import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LoanMessagingMetrics } from "@durbash/contracts";
import {
  MessagingActivity,
  MessagingActivityPanel,
  MessagingTrend,
} from "./MessagingActivity";

const metrics: LoanMessagingMetrics = {
  period: "today",
  campaignId: "campaign-1",
  channel: "whatsapp-cloud",
  simulated: false,
  timeZone: "Asia/Kolkata",
  from: "2026-10-03T18:30:00Z",
  to: "2026-10-04T12:00:00Z",
  generatedAt: "2026-10-04T12:00:00Z",
  totals: {
    sent: 12,
    received: 7,
    leadsReached: 8,
    leadsReplied: 4,
    replyRate: 50,
    delivered: 9,
    deliveryRate: 75,
    failed: 2,
    receiptsObserved: 10,
  },
  breakdown: { opening: 6, followUp: 3, aiReply: 2, advisorReply: 1 },
  trend: [{ date: "2026-10-04", sent: 12, received: 7 }],
  queue: { waiting: 5, processing: 3, failed: 2, uncertain: 1 },
};
const render = (
  data: LoanMessagingMetrics | null,
  owner = false,
  error = "",
  loading = false,
) =>
  renderToStaticMarkup(
    createElement(MessagingActivityPanel, {
      metrics: data,
      owner,
      error,
      loading,
      period: data?.period ?? "today",
      channel: data?.channel ?? "whatsapp-cloud",
      onRetry: vi.fn(),
    }),
  );

describe("dashboard message activity presentation", () => {
  it("shows confirmed KPIs, sent types, dates and an accessible chart data table", () => {
    const html = render(metrics);
    for (const text of [
      "WhatsApp activity",
      "75% delivery rate",
      "50% of reached leads",
      "83.3% receipt coverage",
      "Opening",
      "Follow-ups",
      "AI replies",
      "Advisor replies",
      "Received",
      "View daily counts",
      "Daily message volume · IST",
      "4 Oct 2026",
      "Current queue",
      "Independent of the date filter",
      "Processing failures",
      "Uncertain delivery",
    ])
      expect(html).toContain(text);
    expect(html).toContain('role="img"');
    expect(html).toContain('scope="row"');
  });
  it("limits the messaging-settings route to the owner", () => {
    expect(render(metrics, true)).toContain('href="#settings?tab=messaging"');
    for (const owner of [false, undefined]) {
      const html = render(metrics, owner);
      expect(html).toContain('href="#inbox"');
      expect(html).not.toContain("#settings");
    }
  });
  it("labels Whap as simulated and never claims zero delivery or failure counts", () => {
    const html = render({
      ...metrics,
      channel: "whap",
      simulated: true,
      totals: {
        ...metrics.totals,
        delivered: null,
        deliveryRate: null,
        failed: null,
        receiptsObserved: 0,
      },
    });
    expect(html).toContain("Simulated");
    expect(html.match(/class="ma-unavailable">Unavailable/g)).toHaveLength(2);
    expect(html).not.toContain("delivery rate");
    expect(html).not.toContain("receipt coverage");
  });
  it("displays a recorded empty result and its current queue", () => {
    const html = render({
      ...metrics,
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
      trend: [{ date: "2026-10-04", sent: 0, received: 0 }],
      breakdown: { opening: 0, followUp: 0, aiReply: 0, advisorReply: 0 },
    });
    expect(html).toContain("No recorded messages in this period");
    expect(html).toContain("No reached leads in this period");
    expect(html).toContain("Current queue");
    expect(html).not.toContain("0% delivery rate");
  });
  it("has no fabricated counts in loading, errors, or standalone demo mode", () => {
    expect(render(null, false, "", true)).toContain("Loading message activity");
    const error = render(null, false, "Offline");
    expect(error).toContain("Offline");
    expect(error).toContain("Try again");
    expect(error).not.toContain("ma-kpis");
    expect(error).not.toContain("Current queue");
    const demo = renderToStaticMarkup(
      createElement(MessagingActivity, {
        campaignId: "",
        period: "7d",
        refreshVersion: 0,
      }),
    );
    expect(demo).toContain("This demo has no recorded messaging history");
    expect(demo).not.toContain("ma-kpis");
    expect(demo).not.toContain("#settings");
  });
});

describe("message trend boundaries", () => {
  it.each([0, 1])(
    "shows unique integer axis labels when the largest daily count is %s",
    (count) => {
      const html = renderToStaticMarkup(
        createElement(MessagingTrend, {
          trend: [{ date: "2026-10-04", sent: count, received: count }],
        }),
      );
      const ticks = [
        ...html.matchAll(
          /class="ma-grid-line">[\s\S]*?<text[^>]*>(.*?)<\/text>/gu,
        ),
      ].map((match) => match[1]);
      expect(ticks).toEqual(["0", "1"]);
      expect(html).not.toContain("NaN");
      expect(html).not.toContain("Infinity");
    },
  );
  it("keeps equal sent and received series visible with a dashed overlay and larger received ring", () => {
    const html = renderToStaticMarkup(
      createElement(MessagingTrend, {
        trend: [{ date: "2026-10-04", sent: 3, received: 3 }],
      }),
    );
    expect(html.indexOf('class="ma-line ma-line-sent"')).toBeLessThan(
      html.indexOf('class="ma-line ma-line-received"'),
    );
    expect(html).toContain('r="4" class="ma-dot-sent"');
    expect(html).toContain('r="6" class="ma-dot-received"');
    expect(html).toContain("3 sent, 3 received");
  });
});
