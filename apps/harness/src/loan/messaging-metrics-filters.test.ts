import { describe, expect, it } from "vitest";
import {
  dashboardFilterHref,
  messagingChannel,
  messagingPeriod,
} from "./messaging-metrics-filters";

describe("dashboard messaging filters", () => {
  it("preserves period, channel and unrelated deep-link parameters when campaign changes", () => {
    const current = new URLSearchParams(
      "campaign=old&messagingPeriod=30d&messagingChannel=whap&origin=inbox&tag=a&tag=b",
    );
    expect(dashboardFilterHref(current, "campaign", "new & campaign")).toBe(
      "#dashboard?campaign=new+%26+campaign&messagingPeriod=30d&messagingChannel=whap&origin=inbox&tag=a&tag=b",
    );
    expect(current.get("campaign")).toBe("old");
    expect(dashboardFilterHref(current, "campaign", "")).toBe(
      "#dashboard?messagingPeriod=30d&messagingChannel=whap&origin=inbox&tag=a&tag=b",
    );
  });
  it("edits only the messaging filter key", () => {
    expect(
      dashboardFilterHref(
        new URLSearchParams("campaign=a&messagingPeriod=7d&origin=crm"),
        "messagingPeriod",
        "today",
      ),
    ).toBe("#dashboard?campaign=a&messagingPeriod=today&origin=crm");
    expect(
      dashboardFilterHref(
        new URLSearchParams(),
        "messagingChannel",
        "whatsapp-cloud",
      ),
    ).toBe("#dashboard?messagingChannel=whatsapp-cloud");
  });
  it("defaults invalid periods and waits for a known workspace channel", () => {
    expect(messagingPeriod(null)).toBe("7d");
    expect(messagingPeriod("all")).toBe("7d");
    expect(messagingPeriod("today")).toBe("today");
    expect(messagingPeriod("30d")).toBe("30d");
    expect(messagingChannel(null)).toBeNull();
    expect(messagingChannel("whap")).toBe("whap");
    expect(messagingChannel("whatsapp-cloud")).toBe("whatsapp-cloud");
    expect(messagingChannel("email")).toBeNull();
  });
});
