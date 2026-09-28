import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseAIProviderSettings,
  readAIProviderSettings,
  saveAIProviderSettings,
  testAIProviderSettings,
} from "./ai-provider-api";

const settings = {
  revision: 1,
  storageAvailable: true,
  source: "workspace",
  keyLast4: "abcd",
  conversationModel: "gpt-4.1-mini",
  documentModel: "gpt-4.1",
  allowedModels: ["gpt-4.1-mini", "gpt-4.1"],
  connectionStatus: "UNTESTED",
  testedAt: null,
  lastErrorCode: null,
  updatedAt: "2026-09-27T12:00:00Z",
  updatedBy: { principalId: "owner-1", displayName: "Owner" },
};
const draft = {
  revision: 1,
  conversationModel: "gpt-4.1-mini",
  documentModel: "gpt-4.1",
};
afterEach(() => vi.unstubAllGlobals());

describe("Owner AI settings transport", () => {
  it("reads only public metadata with session cookies and excludes unexpected secret fields", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ ...settings, apiKey: "never-display-a-server-secret" }),
      );
    vi.stubGlobal("fetch", fetch);
    expect(await readAIProviderSettings()).toEqual(settings);
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/loan-ai-provider",
      expect.objectContaining({
        credentials: "same-origin",
        cache: "no-store",
        headers: {},
      }),
    );
  });
  it("rejects a full credential mistakenly returned as last four characters", () => {
    expect(() =>
      parseAIProviderSettings({
        ...settings,
        keyLast4: "sk-private-credential",
      }),
    ).toThrow("could not be read");
  });
  it("uses a CSRF protected PUT for a new candidate and never uses a bearer token", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(settings));
    vi.stubGlobal("fetch", fetch);
    await saveAIProviderSettings({ ...draft, apiKey: "a-new-test-credential" });
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/loan-ai-provider",
      expect.objectContaining({
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
        body: JSON.stringify({ ...draft, apiKey: "a-new-test-credential" }),
      }),
    );
  });
  it("keeps testing separate from saving and validates its result", async () => {
    const result = {
      success: true,
      checkedAt: "2026-09-27T12:05:00Z",
      errorCode: null,
      persisted: false,
      settings,
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal("fetch", fetch);
    expect(await testAIProviderSettings(draft)).toEqual(result);
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/loan-ai-provider/test",
      expect.objectContaining({ method: "POST", body: JSON.stringify(draft) }),
    );
  });
  it.each([400, 403, 409, 429, 500])(
    "never shows a raw server error or credential on HTTP %s",
    async (status) => {
      const fetch = vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { error: { message: "Echoed sk-test-secret" } },
            { status },
          ),
        );
      vi.stubGlobal("fetch", fetch);
      await expect(saveAIProviderSettings(draft)).rejects.not.toThrow(
        "sk-test-secret",
      );
    },
  );
  it("replaces potentially sensitive network errors with a safe message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("sk-test-secret")),
    );
    await expect(saveAIProviderSettings(draft)).rejects.toThrow(
      "request did not finish",
    );
  });
});
