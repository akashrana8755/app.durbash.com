import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { HumanReplyQueuePanel } from "./NeedsHumanReply";
import type { HumanReplyQueue } from "./human-reply-queue";
const queue: HumanReplyQueue = {
  items: [
    {
      id: "unknown",
      contactId: "contact-a",
      contactName: "Customer A",
      leadId: "lead-a",
      campaignId: "campaign-a",
      campaignName: "Home loans",
      category: "REPLY_FAILED",
      reason: "<script>unsafe</script>",
      reasonCode: "DELIVERY_UNKNOWN",
      waitingSince: "2026-09-26T10:00:00Z",
      dueAt: null,
      overdue: false,
      advisor: "Advisor A",
      reconciliationRequired: true,
      processingBlocked: false,
    },
  ],
  total: 1,
  limit: 50,
  offset: 0,
  hasMore: false,
  asOf: "2026-09-26T12:00:00Z",
};
function render(data: HumanReplyQueue | null, error = "", loading = false) {
  return renderToStaticMarkup(
    createElement(HumanReplyQueuePanel, {
      queue: data,
      error,
      loading,
      onRefresh: vi.fn(),
      onOpen: vi.fn(),
      onPage: vi.fn(),
    }),
  );
}
describe("needs human reply presentation", () => {
  it("shows customer/campaign/advisor/wait and explicit reconciliation guidance without executing source content", () => {
    const html = render(queue);
    expect(html).toContain("Customer A");
    expect(html).toContain("Home loans");
    expect(html).toContain("Advisor A");
    expect(html).toContain("2h");
    expect(html).toContain("an owner must reconcile it");
    expect(html).toContain("Open WhatsApp");
    expect(html).toContain("Opening or taking over keeps the item here");
    expect(html).toContain("&lt;script&gt;unsafe&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("Mark complete");
    expect(html).not.toContain("Return to AI");
  });
  it("shows loading/error states without fabricated queue items", () => {
    expect(render(null, "", true)).toContain("Loading customers");
    const html = render(null, "Your workspace session expired.");
    expect(html).toContain("Your workspace session expired");
    expect(html).not.toContain("Customer A");
  });
  it("distinguishes an empty queue, stale queue, and an out-of-range page", () => {
    expect(render({ ...queue, items: [], total: 0 })).toContain(
      "No human replies waiting",
    );
    expect(render(queue, "Offline")).toContain("Queue may be out of date");
    const html = render({ ...queue, items: [], total: 30, offset: 50 });
    expect(html).toContain("No customers on this page");
    expect(html).toContain("0 shown · 30 waiting");
    expect(html).not.toContain("0–50");
  });
});
