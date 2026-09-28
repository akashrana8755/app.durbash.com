import { expect, test, type Page } from "@playwright/test";
import type { AIProviderSettings } from "../src/loan/ai-provider-api";

const initialSettings: AIProviderSettings = {
  revision: 1,
  storageAvailable: true,
  source: "environment",
  keyLast4: "abcd",
  conversationModel: "gpt-4.1-mini",
  documentModel: "gpt-4.1-mini",
  allowedModels: ["gpt-4.1-mini", "gpt-4.1"],
  connectionStatus: "UNTESTED",
  testedAt: null,
  lastErrorCode: null,
  updatedAt: null,
  updatedBy: null,
};
async function server(
  page: Page,
  role: "OWNER" | "MANAGER" | "ADVISOR" = "OWNER",
  overrides: Partial<AIProviderSettings> = {},
) {
  let settings = { ...initialSettings, ...overrides };
  let saveFailure = false;
  let testFailure = false;
  let concurrentTestChange = false;
  const requests: { method: string; body: Record<string, unknown> | null }[] =
    [];
  const member = {
    principalId: "owner-1",
    displayName: "Agency Owner",
    email: "owner@example.com",
    role,
    status: "ACTIVE",
  };
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    expect(req.headers().authorization).toBeUndefined();
    if (method !== "GET") expect(req.headers()["x-durbash-csrf"]).toBe("1");
    const body = req.postData()
      ? (req.postDataJSON() as Record<string, unknown>)
      : null;
    let json: unknown;
    if (path.endsWith("loan-auth/config")) json = { enabled: true };
    else if (path.endsWith("loan-auth/session"))
      json = { user: member, expiresAt: "2027-01-01T00:00:00Z" };
    else if (path.endsWith("loan-staff/assignments"))
      json = { assignments: [] };
    else if (path.endsWith("loan-team/members")) json = { members: [member] };
    else if (path.endsWith("loan-team/invitations")) json = { invitations: [] };
    else if (path.endsWith("loan-team/audit")) json = { events: [] };
    else if (path.endsWith("loan-workspace"))
      json = {
        revision: 1,
        data: {
          version: 1,
          contacts: [],
          applications: [],
          campaigns: [],
          agents: [],
          templates: [],
          documents: [],
          funnels: [],
          tasks: [],
          messages: [],
        },
        messageSummaries: [],
      };
    else if (path.endsWith("/capabilities"))
      json = {
        channel: "whap",
        advisorSend: true,
        campaignLaunch: role !== "ADVISOR",
        followUps: true,
      };
    else if (path.endsWith("loan-ai-provider/test")) {
      requests.push({ method, body });
      if (concurrentTestChange)
        settings = {
          ...settings,
          revision: settings.revision + 1,
          conversationModel: "gpt-4.1",
        };
      const persisted =
        !concurrentTestChange &&
        !body?.apiKey &&
        body?.conversationModel === settings.conversationModel &&
        body.documentModel === settings.documentModel;
      if (persisted)
        settings = {
          ...settings,
          connectionStatus: testFailure ? "FAILED" : "CONNECTED",
          testedAt: "2026-09-27T12:05:00Z",
          lastErrorCode: testFailure ? "INVALID_KEY" : null,
        };
      json = {
        success: !testFailure,
        checkedAt: "2026-09-27T12:05:00Z",
        errorCode: testFailure ? "INVALID_KEY" : null,
        persisted,
        settings,
      };
    } else if (path.endsWith("loan-ai-provider")) {
      requests.push({ method, body });
      if (method === "PUT") {
        if (saveFailure)
          return route.fulfill({
            status: 409,
            json: { error: { message: "must-not-show-secret" } },
          });
        settings = {
          ...settings,
          revision: settings.revision + 1,
          source: "workspace",
          keyLast4:
            typeof body?.apiKey === "string"
              ? body.apiKey.slice(-4)
              : settings.keyLast4,
          conversationModel: String(body?.conversationModel),
          documentModel: String(body?.documentModel),
          connectionStatus: "UNTESTED",
          testedAt: null,
          lastErrorCode: null,
          updatedAt: "2026-09-27T12:00:00Z",
          updatedBy: { principalId: "owner-1", displayName: "Agency Owner" },
        };
      }
      json = settings;
    } else
      return route.fulfill({
        status: 404,
        json: { error: { message: "Not configured" } },
      });
    await route.fulfill({ json });
  });
  return {
    requests,
    failSave: () => {
      saveFailure = true;
    },
    failTest: () => {
      testFailure = true;
    },
    changeDuringTest: () => {
      concurrentTestChange = true;
    },
  };
}

test("Owner tests a draft, saves masked metadata and discards entered secrets after save or navigation", async ({
  page,
}, testInfo) => {
  const setup = await server(page);
  await page.goto("/#dashboard");
  const account = page.getByRole("button", {
    name: "Account menu",
    exact: true,
  });
  await account.click();
  await page
    .getByRole("menuitem", { name: "AI Provider", exact: true })
    .click();
  await expect(account).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("heading", { name: "AI Provider", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Saved key ending in abcd.", { exact: false }),
  ).toBeVisible();
  const key = page.getByLabel("Replace API key", { exact: true });
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("sk-local-fixture-new-5678");
  await page
    .getByLabel("Conversation model", { exact: true })
    .selectOption("gpt-4.1");
  await page
    .getByRole("button", { name: "Test connection", exact: true })
    .click();
  await expect(
    page.getByText(
      "These changes passed the test. Save settings to apply them.",
    ),
  ).toBeVisible();
  expect(setup.requests.filter((req) => req.method === "PUT")).toHaveLength(0);
  await page
    .getByLabel("Document extraction model", { exact: true })
    .selectOption("gpt-4.1");
  await expect(
    page.getByText("Connection test passed", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await expect(key).toHaveValue("");
  await expect(
    page.getByText("Saved key ending in 5678.", { exact: false }),
  ).toBeVisible();
  expect(setup.requests.find((req) => req.method === "PUT")?.body).toEqual({
    revision: 1,
    conversationModel: "gpt-4.1",
    documentModel: "gpt-4.1",
    apiKey: "sk-local-fixture-new-5678",
  });
  await page
    .getByRole("button", { name: "Test connection", exact: true })
    .click();
  await expect(
    page.getByText("The saved key and selected models are ready to use."),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("ai-provider-owner.png"),
    fullPage: true,
  });
  await key.fill("sk-local-fixture-discard-this");
  const sections = page.getByRole("navigation", {
    name: "Settings sections",
    exact: true,
  });
  await sections.getByRole("link", { name: "Team", exact: true }).click();
  await sections
    .getByRole("link", { name: "AI Provider", exact: true })
    .click();
  await expect(key).toHaveValue("");
  const storage = await page.evaluate(() =>
    JSON.stringify({
      local: { ...localStorage },
      session: { ...sessionStorage },
    }),
  );
  expect(storage).not.toContain("sk-local-fixture");
});

test("connection failures are safe, stale saves clear the key and reload resets the draft", async ({
  page,
}) => {
  const setup = await server(page);
  setup.failTest();
  await page.goto("/#settings?tab=ai-provider");
  await page
    .getByRole("button", { name: "Test connection", exact: true })
    .click();
  await expect(
    page.getByText("Connection failed", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Connection test failed", { exact: true }),
  ).toBeVisible();
  await page
    .getByLabel("Replace API key", { exact: true })
    .fill("sk-local-fixture-new-5678");
  setup.failSave();
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await expect(page.getByLabel("Replace API key", { exact: true })).toHaveValue(
    "",
  );
  await expect(
    page.getByText(
      "AI settings changed in another session. Reload before saving again.",
    ),
  ).toBeVisible();
  await expect(page.getByText("must-not-show-secret")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Reload settings", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Save settings", exact: true }),
  ).toBeDisabled();
});

test("unconfigured storage and missing keys prevent writes and connection tests", async ({
  page,
}) => {
  const setup = await server(page, "OWNER", {
    storageAvailable: false,
    keyLast4: null,
    source: "none",
    connectionStatus: "NOT_CONFIGURED",
  });
  await page.goto("/#settings?tab=ai-provider");
  await expect(page.getByText("Not configured", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Add API key", { exact: true })).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Test connection", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Save settings", exact: true }),
  ).toBeDisabled();
  expect(setup.requests.length).toBeGreaterThan(0);
  expect(
    setup.requests.every(
      (request) => request.method === "GET" && request.body === null,
    ),
  ).toBe(true);
});

test("a concurrent settings change during testing requires reload before saving", async ({
  page,
}) => {
  const setup = await server(page);
  setup.changeDuringTest();
  await page.goto("/#settings?tab=ai-provider");
  await page
    .getByRole("button", { name: "Test connection", exact: true })
    .click();
  await expect(
    page.getByText(
      "AI settings changed during the test. Reload before testing or saving again.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save settings", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByText("Connection test passed", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Reload settings", exact: true })
    .click();
  await expect(
    page.getByLabel("Conversation model", { exact: true }),
  ).toHaveValue("gpt-4.1");
});

test("a new workspace requires a key before testing or saving", async ({
  page,
}) => {
  await server(page, "OWNER", {
    keyLast4: null,
    source: "none",
    connectionStatus: "NOT_CONFIGURED",
  });
  await page.goto("/#settings?tab=ai-provider");
  await expect(page.getByLabel("Add API key", { exact: true })).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Test connection", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Save settings", exact: true }),
  ).toBeDisabled();
  await page
    .getByLabel("Add API key", { exact: true })
    .fill("sk-local-fixture-new-5678");
  await expect(
    page.getByRole("button", { name: "Save settings", exact: true }),
  ).toBeEnabled();
});

for (const role of ["MANAGER", "ADVISOR"] as const)
  test(`${role} cannot navigate to AI Provider or request its credentials`, async ({
    page,
  }) => {
    const setup = await server(page, role);
    await page.goto("/#settings?tab=ai-provider");
    await expect(
      page.getByRole("heading", { name: "Dashboard", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Settings", exact: true }),
    ).toHaveCount(0);
    const account = page.getByRole("button", {
      name: "Account menu",
      exact: true,
    });
    await account.click();
    await expect(
      page.getByRole("menuitem", { name: "Team", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("menuitem", { name: "AI Provider", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByLabel("Replace API key", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("menuitem", { name: "Sign out", exact: true }),
    ).toBeVisible();
    await page.getByRole("menuitem", { name: "Profile", exact: true }).click();
    await expect(page).toHaveURL(/#profile$/);
    await expect(
      page.getByRole("heading", { name: "Profile", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("main")).toContainText("Agency Owner");
    await expect(page.getByRole("main")).toContainText("owner@example.com");
    await expect(page.getByRole("main")).toContainText(
      role === "MANAGER" ? "Manager" : "Advisor",
    );
    await expect(page.getByRole("main")).toContainText("Active");
    await expect(
      page.getByRole("textbox", { name: "Display name", exact: true }),
    ).toBeEnabled();
    await expect(
      page.getByRole("textbox", { name: "Email address", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: "Sign-in activity" }),
    ).toContainText("Not available");
    await expect(
      page
        .getByRole("region", { name: "Sign-in activity" })
        .locator('time[datetime="2027-01-01T00:00:00.000Z"]'),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Manage team", exact: true }),
    ).toHaveCount(0);
    await expect(account).toHaveAttribute("aria-expanded", "false");
    await account.click();
    await page.keyboard.press("Escape");
    await expect(account).toBeFocused();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Profile", exact: true }),
    ).toBeVisible();
    expect(setup.requests).toHaveLength(0);
  });
