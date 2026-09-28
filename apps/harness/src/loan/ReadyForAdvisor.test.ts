import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AdvisorQueuePanel } from "./ReadyForAdvisor";
import {
  initialAdvisorQueueOptions,
  type AdvisorQueue,
  type AdvisorQueueOptions,
} from "./advisor-queue";
const queue: AdvisorQueue = {
  items: [
    {
      id: "lead-a",
      contactId: "contact-a",
      contactName: "Customer A",
      leadId: "lead-a",
      campaignId: "campaign-a",
      campaignName: "Home loans",
      stage: "Under review",
      readySince: "2026-09-27T10:00:00Z",
      advisor: "Advisor A",
      intent: "<script>unsafe</script>",
      intentConfidence: 0.9,
      intentPriority: "HIGH",
      sentiment: "NEGATIVE",
      sentimentConfidence: 0.8,
      analysisAt: "2026-09-27T11:00:00Z",
    },
  ],
  total: 1,
  limit: 50,
  offset: 0,
  hasMore: false,
  asOf: "2026-09-27T12:00:00Z",
};
function render(
  data: AdvisorQueue | null,
  error = "",
  loading = false,
  options: AdvisorQueueOptions = initialAdvisorQueueOptions,
) {
  return renderToStaticMarkup(
    createElement(AdvisorQueuePanel, {
      queue: data,
      error,
      loading,
      options,
      onOptions: vi.fn(),
      onPage: vi.fn(),
      onRefresh: vi.fn(),
      onOpen: vi.fn(),
    }),
  );
}
describe("ready for advisor presentation", () => {
  it("shows lead context, honest time, analysis and action while escaping content", () => {
    const html = render(queue);
    for (const text of [
      "Customer A",
      "Home loans",
      "Advisor A",
      "Under review",
      "2h waiting",
      "Ready since",
      "Latest intent",
      "Negative",
      "Open WhatsApp",
      "Assessed",
      "IST",
    ])
      expect(html).toContain(text);
    expect(html).toContain("&lt;script&gt;unsafe&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("Mark complete");
    expect(html).not.toContain("Approval probability");
  });
  it("explains unranked intent even when the model supplied an intent label", () => {
    const html = render({
      ...queue,
      items: [
        {
          ...queue.items[0]!,
          intentPriority: "UNASSESSED",
          intentConfidence: 0.3,
        },
      ],
    });
    expect(html).toContain("Intent priority not assessed");
  });
  it("exposes sort and sentiment controls with the chosen state", () => {
    const html = render(queue, "", false, {
      offset: 0,
      sort: "intent",
      sentiment: "NEGATIVE",
    });
    expect(html).toContain('value="intent" selected=""');
    expect(html).toContain('value="NEGATIVE" selected=""');
    for (const text of [
      "Oldest waiting first",
      "Newest ready first",
      "Strongest intent first",
      "All sentiments",
      "Not assessed",
    ])
      expect(html).toContain(text);
  });
  it("does not turn absent dates or sentiment into recent or neutral values", () => {
    const html = render({
      ...queue,
      items: [
        {
          ...queue.items[0]!,
          readySince: null,
          intent: null,
          sentiment: null,
          analysisAt: null,
        },
      ],
    });
    expect(html).toContain("Date not recorded");
    expect(html).toContain("Not assessed");
    expect(html).not.toContain("Just now");
    expect(html).not.toContain("Assessed 27");
  });
  it("distinguishes loading, revoked session, stale data, empty and filtered queues", () => {
    expect(render(null, "", true)).toContain("Loading leads");
    const revoked = render(null, "Your workspace session expired.");
    expect(revoked).toContain("Your workspace session expired");
    expect(revoked).not.toContain("Customer A");
    expect(render(queue, "Offline")).toContain("Queue may be out of date");
    expect(render({ ...queue, items: [], total: 0 })).toContain(
      "Mark a stage as Ready for advisor in Funnels",
    );
    expect(
      render({ ...queue, items: [], total: 0 }, "", false, {
        ...initialAdvisorQueueOptions,
        sentiment: "NEGATIVE",
      }),
    ).toContain("No leads match this sentiment");
    const page = render({ ...queue, items: [], total: 30, offset: 50 });
    expect(page).toContain("No leads on this page");
    expect(page).toContain("0 shown · 30 ready");
    expect(page).toContain("Previous");
  });
});
