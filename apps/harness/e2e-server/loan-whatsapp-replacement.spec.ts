import { expect, test, type Page } from "@playwright/test";
import type { WhatsappCloudSettings } from "../src/loan/whatsapp-cloud-api";

const predecessor: WhatsappCloudSettings = {
  revision: 4,
  storageAvailable: true,
  runtimeAvailable: true,
  connectionId: "993d3915-f4e3-469b-bfd1-dcd05e137983",
  accountId: "account-test",
  phoneNumberId: "1111111111",
  wabaId: "2222222222",
  appId: "3333333333",
  tokenLast4: "test",
  hasAppSecret: true,
  graphVersion: "v23.0",
  webhookUrl: "https://example.com/webhooks/test-connection",
  validationStatus: "CONNECTED",
  testedAt: "2026-09-29T12:00:00Z",
  lastErrorCode: null,
  webhookVerifiedAt: "2026-09-29T12:00:00Z",
  enabled: true,
  enabledAt: "2026-09-29T12:00:00Z",
  campaignIds: ["test-campaign"],
  eligibleCampaigns: [
    { id: "test-campaign", name: "Previously assigned test campaign" },
    { id: "fresh-campaign", name: "New production draft" },
  ],
  updatedAt: "2026-09-29T12:00:00Z",
  updatedBy: { principalId: "owner-1", displayName: "Owner" },
};

async function server(page: Page, failReplacement = false) {
  let settings = predecessor;
  const writes: { path: string; method: string; body: unknown }[] = [];
  const member = {
    principalId: "owner-1",
    displayName: "Owner",
    email: "owner@example.com",
    role: "OWNER",
    status: "ACTIVE",
  };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body = request.postData()
      ? (request.postDataJSON() as Record<string, unknown>)
      : null;
    if (method !== "GET") {
      expect(request.headers()["x-durbash-csrf"]).toBe("1");
      writes.push({ path, method, body });
    }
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
        channel: settings.enabled ? "whatsapp-cloud" : "whap",
        advisorSend: true,
        campaignLaunch: true,
        followUps: true,
      };
    else if (path.endsWith("loan-whatsapp-cloud/replace")) {
      if (failReplacement)
        return route.fulfill({
          status: 409,
          json: { error: "private-secret" },
        });
      settings = {
        ...settings,
        revision: 5,
        connectionId: "47634f01-0ba0-4f08-99f5-77a45ac0bb71",
        accountId: "account-production",
        phoneNumberId: String(body?.phoneNumberId),
        wabaId: String(body?.wabaId),
        appId: String(body?.appId),
        tokenLast4: "live",
        webhookUrl: "https://example.com/webhooks/new-connection",
        validationStatus: "UNTESTED",
        testedAt: null,
        webhookVerifiedAt: null,
        enabled: false,
        enabledAt: null,
        campaignIds: [],
        eligibleCampaigns: [
          { id: "fresh-campaign", name: "New production draft" },
        ],
      };
      json = settings;
    } else if (path.endsWith("loan-whatsapp-cloud")) json = settings;
    else return route.fulfill({ status: 404, json: {} });
    await route.fulfill({ json });
  });
  return writes;
}

async function enterReplacement(page: Page) {
  await page
    .getByRole("button", { name: "Replace connection", exact: true })
    .click();
  await page.getByLabel("Phone Number ID", { exact: true }).fill("4444444444");
  await page
    .getByLabel("WhatsApp Business Account ID", { exact: true })
    .fill("5555555555");
  await expect(
    page.getByRole("button", { name: "Review replacement" }),
  ).toBeDisabled();
  await page
    .getByLabel(/^New access token/)
    .fill("fixture-new-access-token-live");
}

test("Owner reviews and confirms a new connection without transferring old campaigns", async ({
  page,
}) => {
  const writes = await server(page);
  await page.goto("/#settings?tab=connections");
  await enterReplacement(page);
  await page.getByRole("button", { name: "Review replacement" }).click();
  const review = page.getByRole("region", {
    name: "Review connection replacement",
  });
  await expect(review).toContainText(predecessor.phoneNumberId);
  await expect(review).toContainText("4444444444");
  await expect(review).toContainText("Previous campaigns remain disabled");
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Cancel replacement" }).click();
  await expect(page.getByLabel("Phone Number ID", { exact: true })).toHaveValue(
    predecessor.phoneNumberId,
  );
  await expect(page.getByLabel(/^Replace access token/)).toHaveValue("");
  expect(writes).toHaveLength(0);

  await enterReplacement(page);
  await page.getByRole("button", { name: "Review replacement" }).click();
  await page.getByRole("button", { name: "Confirm replacement" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Connection replaced." }),
  ).toBeVisible();
  expect(writes).toEqual([
    {
      path: "/api/v1/loan-whatsapp-cloud/replace",
      method: "POST",
      body: {
        revision: 4,
        connectionId: predecessor.connectionId,
        phoneNumberId: "4444444444",
        wabaId: "5555555555",
        appId: predecessor.appId,
        accessToken: "fixture-new-access-token-live",
      },
    },
  ]);
  await expect(page.getByLabel(/^Replace access token/)).toHaveValue("");
  await expect(page.getByLabel("Callback URL")).toHaveValue(
    "https://example.com/webhooks/new-connection",
  );
  await expect(
    page.getByRole("checkbox", { name: "Previously assigned test campaign" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("checkbox", { name: "New production draft" }),
  ).not.toBeChecked();
  await expect(
    page.getByRole("button", { name: "Activate live sending" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Validate credentials" }),
  ).toBeEnabled();
});

test("changing only the Meta app requires a new app secret before replacement review", async ({
  page,
}) => {
  const writes = await server(page);
  await page.goto("/#settings?tab=connections");
  await enterReplacement(page);
  await page
    .getByLabel("Phone Number ID", { exact: true })
    .fill(predecessor.phoneNumberId);
  await page
    .getByLabel("WhatsApp Business Account ID", { exact: true })
    .fill(predecessor.wabaId);
  await page.getByLabel("Meta App ID", { exact: true }).fill("6666666666");
  await expect(
    page.getByRole("button", { name: "Review replacement" }),
  ).toBeDisabled();
  await page
    .getByLabel(/^Replace app secret/)
    .fill("fixture-new-application-secret");
  await page.getByRole("button", { name: "Review replacement" }).click();
  await expect(
    page.getByRole("region", { name: "Review connection replacement" }),
  ).not.toContainText("fixture-new-application-secret");
  expect(writes).toHaveLength(0);
});

test("replacement conflicts require a reload and never retry or expose error secrets", async ({
  page,
}) => {
  const writes = await server(page, true);
  await page.goto("/#settings?tab=connections");
  await enterReplacement(page);
  await page.getByRole("button", { name: "Review replacement" }).click();
  await page.getByRole("button", { name: "Confirm replacement" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "messages may still be processing",
  );
  await expect(page.getByRole("alert")).not.toContainText("private-secret");
  await expect(page.getByLabel(/^New access token/)).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "Confirm replacement" }),
  ).toBeDisabled();
  expect(writes).toHaveLength(1);
  await expect(
    page.getByRole("button", { name: "Reload Cloud settings" }),
  ).toBeEnabled();
  // Cancel must also refresh stale settings instead of hiding the only reload action.
  await page.getByRole("button", { name: "Cancel replacement" }).click();
  await expect(page.getByLabel("Phone Number ID", { exact: true })).toHaveValue(
    predecessor.phoneNumberId,
  );
  await expect(
    page.getByRole("button", { name: "Replace connection", exact: true }),
  ).toBeEnabled();
  expect(writes).toHaveLength(1);
});
