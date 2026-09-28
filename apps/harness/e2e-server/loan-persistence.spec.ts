import { expect, test, type Page } from "@playwright/test";
import type { ConversationMessage, LoanData } from "../src/loan/types";

type Snapshot = {
  revision: number;
  data: LoanData;
  messageSummaries: {
    contactId: string;
    latestMessage?: ConversationMessage;
    lastInboundAt?: string;
    humanTakeover: boolean;
    recentOutboundAt: string[];
  }[];
};

const workspaceKey = "durbash.loan-workspace.v1";
const tokenKey = "durbash.loan-access-token";
const empty = (): LoanData => ({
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
});
const browserWorkspace = (): LoanData => ({
  ...empty(),
  contacts: [
    {
      id: "previous-customer",
      name: "Previously saved customer",
      phone: "+919123456789",
      city: "Mumbai",
      language: "English",
      group: "Enquiries",
      consent: "Unknown",
      owner: "Agency advisor",
    },
  ],
  messages: [
    {
      id: "browser-message",
      contactId: "previous-customer",
      text: "Historical browser conversation",
      direction: "inbound",
      sender: "Previously saved customer",
      at: "2026-09-22T10:00:00.000Z",
    },
  ],
});

async function connect(page: Page) {
  await page
    .getByLabel("Workspace access token", { exact: true })
    .fill("test-session-token");
  await page
    .getByRole("button", { name: "Connect workspace", exact: true })
    .click();
}
async function addFunnel(page: Page, name: string) {
  await page
    .getByRole("button", { name: "Create funnel", exact: true })
    .click();
  const form = page.getByRole("form", { name: "Create funnel", exact: true });
  await form
    .getByRole("textbox", { name: "Funnel name", exact: true })
    .fill(name);
  await form
    .getByRole("button", { name: "Create funnel", exact: true })
    .click();
}

test("starts empty, saves across reloads, and disconnects without writing browser data", async ({
  page,
}) => {
  let saved: Snapshot = { revision: 0, data: empty(), messageSummaries: [] };
  let writes = 0;
  await page.route("**/api/v1/loan-workspace", async (route) => {
    expect(route.request().headers()["authorization"]).toBe(
      "Bearer test-session-token",
    );
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as {
        expectedRevision: number;
        data: LoanData;
      };
      expect(body.expectedRevision).toBe(saved.revision);
      expect(body.data.messages).toEqual([]);
      saved = {
        revision: saved.revision + 1,
        data: body.data,
        messageSummaries: [],
      };
      writes += 1;
    }
    await route.fulfill({ json: saved });
  });
  await page.goto("/#funnels");
  await expect(
    page.getByRole("heading", { name: "Connect your workspace" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create funnel", exact: true }),
  ).not.toBeVisible();
  await connect(page);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(writes).toBe(0);
  await expect(
    page.getByRole("heading", { name: "Home loan journey", exact: true }),
  ).not.toBeVisible();
  await addFunnel(page, "Server-backed home loan");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(writes).toBe(1);
  expect(saved.data.funnels[0]?.name).toBe("Server-backed home loan");
  expect(
    await page.evaluate((key) => localStorage.getItem(key), workspaceKey),
  ).toBeNull();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Server-backed home loan", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Connect your workspace" }),
  ).toBeVisible();
  expect(
    await page.evaluate((key) => sessionStorage.getItem(key), tokenKey),
  ).toBeNull();
  await expect(
    page.getByRole("heading", { name: "Server-backed home loan", exact: true }),
  ).not.toBeVisible();
});

test("never falls back to browser records and imports them only after explicit confirmation", async ({
  page,
}) => {
  const previous = browserWorkspace();
  let saved: Snapshot = { revision: 0, data: empty(), messageSummaries: [] };
  let unavailable = true;
  let writes = 0;
  await page.addInitScript(
    ({ key, data }) => localStorage.setItem(key, JSON.stringify(data)),
    { key: workspaceKey, data: previous },
  );
  await page.route("**/api/v1/loan-workspace", async (route) => {
    if (unavailable) {
      await route.fulfill({ status: 503, json: { error: "unavailable" } });
      return;
    }
    expect(route.request().method()).toBe("GET");
    await route.fulfill({ json: saved });
  });
  await page.route("**/api/v1/loan-workspace/import", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["authorization"]).toBe(
      "Bearer test-session-token",
    );
    const body = route.request().postDataJSON() as {
      expectedRevision: number;
      data: LoanData;
    };
    expect(body.expectedRevision).toBe(0);
    expect(body.data).toEqual(previous);
    writes += 1;
    saved = {
      revision: 1,
      data: { ...body.data, messages: [] },
      messageSummaries: [
        {
          contactId: "previous-customer",
          latestMessage: body.data.messages[0]!,
          lastInboundAt: body.data.messages[0]!.at,
          humanTakeover: false,
          recentOutboundAt: [],
        },
      ],
    };
    await route.fulfill({ json: saved });
  });
  await page.goto("/#crm");
  await connect(page);
  await expect(page.getByRole("alert")).toContainText("could not complete");
  await expect(
    page.getByRole("heading", { name: "CRM", exact: true }),
  ).not.toBeVisible();
  expect(writes).toBe(0);
  unavailable = false;
  await page
    .getByRole("button", { name: "Retry connection", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Import browser workspace", exact: true }),
  ).toBeVisible();
  expect(writes).toBe(0);
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("1 customers");
    await dialog.dismiss();
  });
  await page
    .getByRole("button", { name: "Import browser workspace", exact: true })
    .click();
  expect(writes).toBe(0);
  page.once("dialog", (dialog) => dialog.accept());
  await page
    .getByRole("button", { name: "Import browser workspace", exact: true })
    .click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(saved.data.contacts).toEqual(previous.contacts);
  expect(saved.data.messages).toEqual([]);
  expect(saved.messageSummaries[0]?.latestMessage).toEqual(
    previous.messages[0],
  );
  expect(writes).toBe(1);
  expect(
    await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)!) as unknown,
      workspaceKey,
    ),
  ).toEqual(previous);
  await expect(
    page.getByRole("button", { name: "Import browser workspace", exact: true }),
  ).not.toBeVisible();
});

test("blocks editing on save failure, retries, and protects conflicting drafts", async ({
  page,
}) => {
  let saved: Snapshot = { revision: 0, data: empty(), messageSummaries: [] };
  let failure = 503;
  let writes = 0;
  await page.route("**/api/v1/loan-workspace", async (route) => {
    if (route.request().method() === "POST") {
      writes += 1;
      if (failure) {
        await route.fulfill({ status: failure, json: { error: "not saved" } });
        return;
      }
      saved = {
        revision: saved.revision + 1,
        data: (route.request().postDataJSON() as { data: LoanData }).data,
        messageSummaries: [],
      };
    }
    await route.fulfill({ json: saved });
  });
  await page.goto("/#funnels");
  await connect(page);
  await addFunnel(page, "Recovered draft");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Your unsaved draft is kept in memory");
  await expect(page.locator("[inert]")).toHaveCount(1);
  failure = 0;
  await dialog.getByRole("button", { name: "Retry save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(saved.data.funnels[0]?.name).toBe("Recovered draft");
  failure = 409;
  await addFunnel(page, "Conflicting draft");
  await expect(dialog).toContainText("Someone saved a newer version");
  await expect(
    dialog.getByRole("button", { name: "Retry save", exact: true }),
  ).not.toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await dialog
    .getByRole("button", { name: "Download unsaved draft", exact: true })
    .click();
  expect((await downloadPromise).suggestedFilename()).toContain(
    "durbash-workspace-draft",
  );
  expect(writes).toBe(3);
  page.once("dialog", (confirmation) => confirmation.accept());
  await dialog
    .getByRole("button", { name: "Reload saved workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Recovered draft", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Conflicting draft", exact: true }),
  ).not.toBeVisible();
  expect(writes).toBe(3);
});

test("expired authentication clears the token and keeps the draft available for export", async ({
  page,
}) => {
  await page.route("**/api/v1/loan-workspace", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({ status: 401, json: { error: "expired" } });
      return;
    }
    await route.fulfill({
      json: { revision: 0, data: empty(), messageSummaries: [] },
    });
  });
  await page.goto("/#funnels");
  await connect(page);
  await addFunnel(page, "Draft before expiry");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText(
    "expired or is invalid",
  );
  await expect(
    dialog.getByRole("button", { name: "Download unsaved draft", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate((key) => sessionStorage.getItem(key), tokenKey),
  ).toBeNull();
  await expect(
    dialog.getByLabel("Workspace access token", { exact: true }),
  ).toBeVisible();
  page.once("dialog", (confirmation) => confirmation.accept());
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Connect your workspace" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Download unsaved draft", exact: true }),
  ).not.toBeVisible();
});

// These compatibility tests exercise the existing access-token mode.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/loan-workspace/outbound/capabilities", (route) =>
    route.fulfill({
      status: 404,
      json: { error: { message: "Sender not configured" } },
    }),
  );
  await page.route("**/api/v1/loan-auth/config", (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
});
