import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createSeedData } from "./data";
import {
  CampaignConfiguration,
  CampaignDatabaseCard,
  campaignScheduleLabel,
} from "./CampaignConfiguration";
import { loanPageHref, readLoanLocation } from "./navigation";
import type { CampaignKnowledgeLinks } from "./campaign-knowledge";

describe("campaign resource navigation", () => {
  it("keeps exact entity IDs in deep links without changing the destination page", () => {
    const id = "an id & another?value=#";
    for (const page of [
      "AI Agents",
      "Funnels",
      "Templates",
      "Library",
      "Database",
      "Campaigns",
    ] as const) {
      const location = readLoanLocation(loanPageHref(page, { entity: id }));
      expect(location.page).toBe(page);
      expect(location.params.get("entity")).toBe(id);
    }
    expect(
      readLoanLocation("#campaigns?campaign=home-loan&view=schedule").page,
    ).toBe("Campaigns");
  });

  it("links the selected campaign's resources and schedule to their exact destinations", () => {
    const data = createSeedData(),
      campaign = data.campaigns[0]!;
    const html = renderToStaticMarkup(
      createElement(CampaignConfiguration, { campaign, data }),
    );
    expect(html).toContain(
      loanPageHref("AI Agents", { agent: campaign.agentId }),
    );
    expect(html).toContain(
      loanPageHref("Funnels", { funnel: campaign.funnelId }),
    );
    expect(html).toContain(
      loanPageHref("Templates", { template: campaign.templateId }),
    );
    for (const id of campaign.documentIds)
      expect(html).toContain(loanPageHref("Library", { document: id }));
    expect(html).toContain(`campaign=${campaign.id}&amp;view=schedule`);
    expect(html).toContain(
      "Database links are available in a connected workspace",
    );
    expect(html).not.toContain("No databases linked");
  });

  it("shows exact database links and access problems separately from an empty or failed lookup", () => {
    const links: CampaignKnowledgeLinks = {
      campaignId: "campaign-a",
      agentId: "agent-a",
      assignedDocumentCount: 1,
      linkedDocumentCount: 1,
      readyDocumentCount: 0,
      documents: [],
      collections: [
        {
          id: "database-a",
          name: "<script>Home loan guide</script>",
          status: "UNAVAILABLE",
          agentAllowed: false,
          documentCount: 1,
          readyDocumentCount: 0,
        },
      ],
    };
    const render = (
      data: CampaignKnowledgeLinks | null,
      error = "",
      loading = false,
    ) =>
      renderToStaticMarkup(
        createElement(CampaignDatabaseCard, {
          connected: true,
          state: { links: data, error, loading, refresh: () => undefined },
        }),
      );
    const html = render(links);
    expect(html).toContain("#database?collection=database-a");
    expect(html).toContain("Agent access required");
    expect(html).toContain("Needs attention");
    expect(html).toContain("&lt;script&gt;Home loan guide&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(render(null, "Access unavailable")).not.toContain(
      "No databases linked",
    );
    expect(render(null, "", true)).toContain("Loading linked databases");
    expect(render({ ...links, collections: [] })).toContain(
      "No databases linked",
    );
  });

  it("shows the saved launch preference in IST and treats an absent date as manual", () => {
    const campaign = createSeedData().campaigns[0]!;
    const label = campaignScheduleLabel({
      ...campaign,
      schedule: "2026-09-26T20:30:00Z",
    });
    expect(label.date).toContain("27");
    expect(label.time).toMatch(/2:00|02:00/);
    expect(label.time).toContain("IST");
    expect(campaignScheduleLabel({ ...campaign, schedule: "" })).toMatchObject({
      scheduled: false,
      date: "Manual launch",
    });
  });
});
