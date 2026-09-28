import { afterEach, describe, expect, it, vi } from "vitest";
import {
  campaignLaunchSummary,
  parseCampaignLaunch,
  readCampaignLaunch,
  readLatestCampaignLaunch,
  submitCampaignLaunch,
  type CampaignLaunchResult,
} from "./outbound-api";

const commandId = "00000000-0000-7000-8000-000000000001";
const queued: CampaignLaunchResult = {
  commandId,
  campaignId: "campaign-1",
  status: "QUEUED",
  total: 3,
  completed: 0,
  results: [],
};
afterEach(() => vi.unstubAllGlobals());

describe("durable campaign launch transport", () => {
  it("accepts queued acknowledgements without claiming delivery", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(queued, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    expect(
      await submitCampaignLaunch("session", {
        commandId,
        campaignId: "campaign-1",
      }),
    ).toEqual(queued);
    expect(campaignLaunchSummary(queued)).toBe(
      "Campaign launch queued. 0 of 3 opening messages processed.",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("discovers and checks a saved launch with GET, never another POST", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ launch: queued }))
      .mockResolvedValueOnce(Response.json(queued));
    vi.stubGlobal("fetch", fetch);
    expect(await readLatestCampaignLaunch("session", "campaign-1")).toEqual(
      queued,
    );
    expect(
      await readCampaignLaunch("session", "campaign-1", commandId),
    ).toEqual(queued);
    expect(fetch.mock.calls.map((call) => call[1]?.method)).toEqual([
      "GET",
      "GET",
    ]);
    expect(fetch.mock.calls[0]?.[0]).toContain(
      "launches?campaignId=campaign-1",
    );
    expect(fetch.mock.calls[1]?.[0]).toContain(`/launches/${commandId}`);
  });
  it("retains the same request on uncertain submission and performs no retry", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new TypeError("network unavailable"));
    vi.stubGlobal("fetch", fetch);
    await expect(
      submitCampaignLaunch("session", { commandId, campaignId: "campaign-1" }),
    ).rejects.toMatchObject({ status: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ commandId, campaignId: "campaign-1" }),
    );
  });
  it.each([
    { ...queued, campaignId: "another-campaign" },
    { ...queued, commandId: "00000000-0000-7000-8000-000000000002" },
    { ...queued, completed: 1 },
    { ...queued, status: "COMPLETE" },
    { ...queued, status: "PROCESSING", completed: 4 },
    { ...queued, total: -1 },
  ])("rejects mismatched identity or impossible progress", (value) => {
    expect(() => parseCampaignLaunch(value, "campaign-1", commandId)).toThrow(
      "invalid campaign launch",
    );
  });
  it("reports terminal sent, uncertain and cancelled outcomes separately", () => {
    const result: CampaignLaunchResult = {
      ...queued,
      status: "PARTIAL",
      completed: 3,
      results: ["SENT", "UNKNOWN", "CANCELLED"].map((status, index) => ({
        commandId: `send-${index}`,
        contactId: `contact-${index}`,
        status: status as "SENT" | "UNKNOWN" | "CANCELLED",
      })),
    };
    expect(parseCampaignLaunch(result, "campaign-1")).toEqual(result);
    expect(campaignLaunchSummary(result)).toContain(
      "1 sent, 1 uncertain, 1 cancelled or skipped.",
    );
    expect(campaignLaunchSummary(result)).toContain("will not be resent");
  });
  it("propagates cancellation distinctly so superseded views do not show a network failure", async () => {
    const controller = new AbortController();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => {
        controller.abort();
        throw new DOMException("Cancelled", "AbortError");
      });
    vi.stubGlobal("fetch", fetch);
    await expect(
      readCampaignLaunch("session", "campaign-1", commandId, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
