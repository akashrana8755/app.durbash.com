import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activateWhatsappCloud,
  deactivateWhatsappCloud,
  importWhatsappCloudTemplate,
  parseWhatsappCloudSettings,
  readWhatsappCloudSettings,
  readWhatsappCloudTemplates,
  revealWhatsappVerifyToken,
  replaceWhatsappCloudSettings,
  saveWhatsappCloudSettings,
  sendWhatsappCloudTest,
  validateWhatsappCloudSettings,
  parseWhatsappCloudTemplate,
  submitWhatsappCloudTemplate,
  refreshWhatsappCloudTemplates,
  uploadWhatsappCloudTemplateSample,
  type WhatsappCloudSettings,
} from "./whatsapp-cloud-api";

const settings: WhatsappCloudSettings = {
  revision: 1,
  storageAvailable: true,
  runtimeAvailable: true,
  connectionId: "connection-1",
  accountId: "account-1",
  phoneNumberId: "1234567890",
  wabaId: "2345678901",
  appId: "3456789012",
  tokenLast4: "abcd",
  hasAppSecret: true,
  graphVersion: "v23.0",
  webhookUrl:
    "https://workspace.example.com/api/v1/loan-whatsapp-cloud/webhook",
  validationStatus: "UNTESTED",
  testedAt: null,
  lastErrorCode: null,
  webhookVerifiedAt: null,
  enabled: false,
  enabledAt: null,
  campaignIds: [],
  eligibleCampaigns: [{ id: "draft-1", name: "New campaign" }],
  updatedAt: "2026-09-27T12:00:00Z",
  updatedBy: { principalId: "owner-1", displayName: "Owner" },
};
const draft = {
  revision: 1,
  phoneNumberId: settings.phoneNumberId,
  wabaId: settings.wabaId,
  appId: settings.appId,
};
const result = {
  success: true,
  errorCode: null,
  checkedAt: "2026-09-27T12:05:00Z",
  persisted: true,
  settings,
};
afterEach(() => vi.unstubAllGlobals());

describe("Owner WhatsApp Cloud settings transport", () => {
  it("reads with session cookies and keeps saved secrets out of the parsed state", async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        ...settings,
        accessToken: "never-return-this-access-token",
        appSecret: "never-return-this-app-secret",
        verifyToken: "never-return-this-verify-token",
        eligibleCampaigns: [
          { ...settings.eligibleCampaigns[0], accessToken: "nested-secret" },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await readWhatsappCloudSettings()).toEqual(settings);
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/loan-whatsapp-cloud",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: {},
      }),
    );
  });

  it("rejects secrets in credential summaries and invalid lifecycle metadata", () => {
    for (const change of [
      { tokenLast4: "a-full-private-access-token" },
      { revision: -1 },
      { webhookVerifiedAt: "verified" },
      { lastErrorCode: "echoed-provider-secret" },
      { eligibleCampaigns: [{ id: "campaign-1" }] },
      { enabled: "true" },
    ])
      expect(() =>
        parseWhatsappCloudSettings({ ...settings, ...change }),
      ).toThrow("could not be read");
  });

  it("saves replacement secrets only with a CSRF protected PUT", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(settings));
    vi.stubGlobal("fetch", fetch);
    const candidate = {
      ...draft,
      accessToken: "new-access-token-value",
      appSecret: "new-app-secret-value",
    };
    await saveWhatsappCloudSettings(candidate);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/loan-whatsapp-cloud",
      expect.objectContaining({
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
        body: JSON.stringify(candidate),
      }),
    );
  });

  it("replaces only the reviewed predecessor through a separate CSRF protected request", async () => {
    const successor = {
      ...settings,
      revision: 2,
      connectionId: "connection-2",
      phoneNumberId: "4567890123",
      wabaId: "5678901234",
      campaignIds: [],
      eligibleCampaigns: [
        { id: "fresh-draft", name: "New production campaign" },
      ],
    };
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ ...successor, accessToken: "must-not-enter-state" }),
      );
    vi.stubGlobal("fetch", fetch);
    const candidate = {
      ...draft,
      connectionId: settings.connectionId!,
      phoneNumberId: successor.phoneNumberId,
      wabaId: successor.wabaId,
      accessToken: "new-connection-access-token",
    };
    expect(await replaceWhatsappCloudSettings(candidate)).toEqual(successor);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/loan-whatsapp-cloud/replace",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
        body: JSON.stringify(candidate),
      }),
    );
  });

  it("explains replacement conflicts without exposing provider details or retrying", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ error: "secret-token" }, { status: 409 }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      replaceWhatsappCloudSettings({
        ...draft,
        connectionId: settings.connectionId!,
        accessToken: "new-connection-access-token",
      }),
    ).rejects.toThrow("messages may still be processing");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("validates the saved revision without sending a test message or credentials", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal("fetch", fetch);
    expect(await validateWhatsappCloudSettings(1)).toEqual(result);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/loan-whatsapp-cloud/validate",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ revision: 1 }),
      }),
    );
  });

  it("sends a test only through the separate explicit recipient and template request", async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        ...result,
        providerMessageId: "message-1",
        accessToken: "not-public",
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const input = {
      revision: 1,
      recipient: "919876543210",
      templateName: "hello_world",
      language: "en_US",
    };
    expect(await sendWhatsappCloudTest(input)).toEqual(result);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/loan-whatsapp-cloud/test-message",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(input),
      }),
    );
  });

  it("keeps activation scoped to selected campaigns and deactivation separate", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(Response.json(settings)));
    vi.stubGlobal("fetch", fetch);
    await activateWhatsappCloud(1, ["draft-1"]);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "/api/v1/loan-whatsapp-cloud/activate",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ revision: 1, campaignIds: ["draft-1"] }),
      }),
    );
    await deactivateWhatsappCloud(2);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "/api/v1/loan-whatsapp-cloud/deactivate",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ revision: 2 }),
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retrieves the verification token only through a protected explicit action", async () => {
    const value = { verifyToken: "generated-private-token", revision: 1 };
    const fetch = vi.fn().mockResolvedValue(Response.json(value));
    vi.stubGlobal("fetch", fetch);
    expect(await revealWhatsappVerifyToken()).toEqual(value);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/loan-whatsapp-cloud/verify-token",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Durbash-CSRF": "1" },
      }),
    );
  });

  it("retains template variable metadata so the page can block unsupported tests", async () => {
    const templates = [
      {
        id: "template-1",
        name: "welcome",
        language: "en_US",
        category: "MARKETING",
        body: "Hello {{1}}",
        parameters: ["1"],
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          templates: [{ ...templates[0], accessToken: "not-public" }],
        }),
      ),
    );
    expect(await readWhatsappCloudTemplates()).toEqual(templates);
  });

  it("imports an explicitly selected template separately from message sending", async () => {
    const imported = { templateId: "meta_provider-template-1", settings };
    const fetch = vi.fn().mockResolvedValue(Response.json(imported));
    vi.stubGlobal("fetch", fetch);
    expect(await importWhatsappCloudTemplate(1, "provider-template-1")).toEqual(
      imported,
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/loan-whatsapp-cloud/templates/import",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
        body: JSON.stringify({
          revision: 1,
          templateId: "provider-template-1",
        }),
      }),
    );
  });

  it.each([400, 401, 403, 409, 422, 429, 500])(
    "never exposes a provider error on HTTP %s",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ error: "Echoed private-access-token" }, { status }),
          ),
      );
      await expect(saveWhatsappCloudSettings(draft)).rejects.not.toThrow(
        "private-access-token",
      );
    },
  );

  it("sanitizes rejected fetches and malformed responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("private-access-token")),
    );
    await expect(readWhatsappCloudSettings()).rejects.toThrow(
      "request did not finish",
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ ...result, checkedAt: "not-a-date" }),
        ),
    );
    await expect(validateWhatsappCloudSettings(1)).rejects.toThrow(
      "could not be read",
    );
  });
});

describe("template lifecycle transport", () => {
  it.each([
    [
      "TEMPLATE_NAME_CONFLICT",
      409,
      "Meta already has this template name. Use another name.",
    ],
    [
      "TEMPLATE_SUBMISSION_REJECTED",
      422,
      "Meta rejected the submission. Review the template fields.",
    ],
  ])(
    "preserves actionable safeMessage for %s",
    async (code, status, message) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ error: { code, message } }, { status }),
          ),
      );
      await expect(
        submitWhatsappCloudTemplate("saved-template"),
      ).rejects.toThrow(message);
    },
  );

  const providerTemplate = {
    id: "123",
    name: "welcome",
    language: "en",
    category: "MARKETING",
    body: "Hello {{1}}",
    parameters: ["1"],
  };
  it("preserves rich content and strips unrecognized provider fields", () => {
    const rich = {
      ...providerTemplate,
      header: {
        format: "DOCUMENT",
        mediaUrl: "https://example.com/file.pdf",
        filename: "guide.pdf",
      },
      footer: "Durbash",
      buttons: [
        { type: "URL", text: "Apply", url: "https://example.com/{{1}}" },
      ],
    };
    expect(
      parseWhatsappCloudTemplate({
        ...rich,
        accessToken: "private",
        header: { ...rich.header, accessToken: "private" },
      }),
    ).toEqual(rich);
    expect(() =>
      parseWhatsappCloudTemplate({ ...rich, header: { format: "EXECUTABLE" } }),
    ).toThrow("could not be read");
  });
  it("submits only persisted IDs, refreshes explicitly and uploads samples separately", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ templateId: "saved-template", updated: 1 }),
      )
      .mockResolvedValueOnce(Response.json({ updated: 2 }))
      .mockResolvedValueOnce(
        Response.json({ handle: "sample-handle", accessToken: "private" }),
      );
    vi.stubGlobal("fetch", fetch);
    expect(await submitWhatsappCloudTemplate("saved-template")).toEqual({
      templateId: "saved-template",
      updated: 1,
    });
    expect(await refreshWhatsappCloudTemplates()).toEqual({ updated: 2 });
    expect(
      await uploadWhatsappCloudTemplateSample({
        fileName: "sample.pdf",
        mimeType: "application/pdf",
        base64: "eA==",
      }),
    ).toEqual({ handle: "sample-handle" });
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "/api/v1/loan-whatsapp-cloud/templates/submit",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ templateId: "saved-template" }),
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "/api/v1/loan-whatsapp-cloud/templates/refresh",
      expect.objectContaining({ method: "POST", body: "{}" }),
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("shows known sanitized validation failures without echoing arbitrary provider errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json(
            {
              error: {
                code: "LOAN_TEMPLATE_VALIDATION_FAILED",
                message: "Add a sample for every variable.",
              },
            },
            { status: 422 },
          ),
        )
        .mockResolvedValueOnce(
          Response.json(
            {
              error: {
                code: "UNKNOWN_PROVIDER_ERROR",
                message: "secret-access-token",
              },
            },
            { status: 422 },
          ),
        ),
    );
    await expect(submitWhatsappCloudTemplate("saved")).rejects.toThrow(
      "Add a sample for every variable.",
    );
    await expect(submitWhatsappCloudTemplate("saved")).rejects.not.toThrow(
      "secret-access-token",
    );
  });
  it("rejects malformed lifecycle response counts and empty sample handles", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ updated: -1 }))
        .mockResolvedValueOnce(Response.json({ handle: "" })),
    );
    await expect(refreshWhatsappCloudTemplates()).rejects.toThrow(
      "could not be read",
    );
    await expect(
      uploadWhatsappCloudTemplateSample({
        fileName: "s.pdf",
        mimeType: "application/pdf",
        base64: "eA==",
      }),
    ).rejects.toThrow("could not be read");
  });
});
