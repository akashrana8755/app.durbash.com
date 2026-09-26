import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCampaignKnowledgeLinks } from "./campaign-knowledge";

afterEach(() => vi.unstubAllGlobals());
const links = {
  campaignId: "campaign-a",
  agentId: "agent-a",
  assignedDocumentCount: 0,
  linkedDocumentCount: 0,
  readyDocumentCount: 0,
  documents: [],
  collections: [],
};
describe("campaign knowledge lookup", () => {
  it("reads the chosen campaign with authentication without caching or mutating links", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(links)));
    vi.stubGlobal("fetch", fetcher);
    expect(
      await loadCampaignKnowledgeLinks(
        "test-token",
        "campaign-a",
        new AbortController().signal,
      ),
    ).toEqual(links);
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining(
        "/loan-context/campaigns/campaign-a/knowledge-links",
      ),
      expect.objectContaining({
        headers: {
          Authorization: "Bearer test-token",
          Accept: "application/json",
        },
        cache: "no-store",
        credentials: "omit",
      }),
    );
  });
  it("rejects results belonging to another campaign and malformed responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ...links, campaignId: "other" })),
      ),
    );
    await expect(
      loadCampaignKnowledgeLinks(
        "token",
        "campaign-a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("invalid database links");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not-json")),
    );
    await expect(
      loadCampaignKnowledgeLinks(
        "token",
        "campaign-a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("invalid database links");
  });
  it("does not expose response bodies or confuse forbidden access with no linked databases", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("private server detail", { status: 403 })),
    );
    await expect(
      loadCampaignKnowledgeLinks(
        "token",
        "campaign-a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("You need access to this campaign");
  });
});
