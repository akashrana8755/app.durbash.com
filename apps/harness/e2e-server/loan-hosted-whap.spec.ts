import { expect, test, type Page } from "@playwright/test";

type TestLead = {
  id: string;
  name: string;
  phone: string;
  campaignId: string;
  campaignName: string;
  active: boolean;
};
const customer: TestLead = {
  id: "lead-a",
  name: "Fictional Priya",
  phone: "+919000000001",
  campaignId: "test-home-loan",
  campaignName: "Home loan test",
  active: true,
};
const inbound = {
  id: "m2",
  direction: "inbound",
  text: "I need a home loan",
  at: "2026-09-28T10:00:02Z",
  sender: "customer",
};
const outbound = {
  id: "m3",
  direction: "outbound",
  text: "What loan amount are you considering?",
  at: "2026-09-28T10:00:03Z",
  sender: "agent",
};

async function fixture(page: Page, { registered = true, active = true } = {}) {
  let allowed = true;
  let enabled = registered;
  const leads: TestLead[] = [{ ...customer, active }];
  let sent = false;
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await page.addInitScript(() =>
    localStorage.setItem(
      "whap-local-chats-v1",
      JSON.stringify({
        version: 1,
        chats: [
          {
            from: "919000000999",
            to: "whap-account",
            name: "Old private browser customer",
            draft: "Old private draft",
          },
        ],
      }),
    ),
  );
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!allowed)
      return route.fulfill({
        status: 401,
        json: { error: { message: "Expired" } },
      });
    if (request.method() === "POST") {
      expect(request.headers()["x-durbash-csrf"]).toBe("1");
      expect(request.headers().authorization).toBeUndefined();
      const body = request.postDataJSON() as Record<string, unknown>;
      posts.push({ path, body });
      if (path.endsWith("/enable")) {
        enabled = true;
        return route.fulfill({ json: {} });
      }
      sent = true;
      return route.fulfill({
        status: 202,
        json: { commandId: body.commandId, state: "PENDING", errorCode: null },
      });
    }
    if (path.endsWith("/session"))
      return route.fulfill({
        json: { user: { role: "OWNER", principalId: "test-owner" } },
      });
    if (path.endsWith("/state"))
      return route.fulfill({
        json: {
          enabled: true,
          campaigns: [
            {
              id: "test-home-loan",
              name: "Home loan test",
              status: "Active",
              enabled,
              registeredLeadCount: enabled ? 1 : 0,
            },
          ],
          leads: enabled ? leads : [],
        },
      });
    if (path.endsWith("/messages"))
      return route.fulfill({
        json: url.searchParams.has("before")
          ? {
              messages: [
                {
                  ...inbound,
                  id: "m1",
                  text: "Earlier test message",
                  at: "2026-09-28T10:00:01Z",
                },
              ],
              nextCursor: null,
            }
          : {
              messages: sent ? [inbound, outbound] : [inbound],
              nextCursor: "before-m2",
            },
      });
    if (path.includes("/commands/"))
      return route.fulfill({
        json: {
          commandId: path.split("/").at(-1),
          state: "DONE",
          errorCode: null,
          resultReason: null,
        },
      });
    return route.fulfill({
      status: 404,
      json: { error: { message: "Unknown test endpoint" } },
    });
  });
  return {
    posts,
    expire: () => {
      allowed = false;
    },
  };
}

test("reuses Whap interface, sends as registered lead, and pages durable history", async ({
  page,
}) => {
  const { posts } = await fixture(page);
  await page.goto("/whap/");
  await expect(page).toHaveTitle("Whap · Durbash test chat");
  await expect(page.getByRole("heading", { name: "Test leads" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Fictional Priya" }),
  ).toBeVisible();
  await expect(page.getByText("Old private browser customer")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New customer" })).toBeHidden();
  await page.getByRole("button", { name: "Load older messages" }).click();
  await expect(
    page.getByText("Earlier test message", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Load older messages" }),
  ).toBeHidden();
  await page
    .getByRole("textbox", { name: "Message as Fictional Priya" })
    .fill("My budget is 40 lakh");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(
    page.getByText("What loan amount are you considering?", { exact: true }),
  ).toBeVisible();
  const send = posts.find((request) => request.path.endsWith("/messages"));
  expect(send?.body.leadId).toBe("lead-a");
  expect(send?.body.text).toBe("My budget is 40 lakh");
  expect(send?.body.from).toBeUndefined();
  expect(send?.body.to).toBeUndefined();
  await expect(
    page.getByRole("textbox", { name: "Message as Fictional Priya" }),
  ).toHaveValue("");
});

test("requires fictional campaign declaration before registering test leads", async ({
  page,
}) => {
  const { posts } = await fixture(page, { registered: false });
  await page.goto("/whap/");
  await expect(
    page.getByRole("heading", { name: "Enable a test campaign to begin" }),
  ).toBeVisible();
  await page.getByText("Enable a test campaign", { exact: true }).click();
  await page.getByRole("button", { name: "Enable simulation" }).click();
  expect(posts).toHaveLength(0);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Enable simulation" }).click();
  await expect(
    page.getByRole("heading", { name: "Fictional Priya" }),
  ).toBeVisible();
  expect(posts[0]).toEqual({
    path: "/api/v1/loan-whap/campaigns/test-home-loan/enable",
    body: { fictionalTestData: true },
  });
});

test("attaches a sample PDF to the selected test lead without a separate upload", async ({
  page,
}) => {
  const { posts } = await fixture(page);
  await page.goto("/whap/");
  await expect(
    page.getByRole("heading", { name: "Fictional Priya" }),
  ).toBeVisible();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach a file" }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: "fictional-income.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.7 Synthetic test document"),
  });
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]?.body.attachment).toEqual({
    fileName: "fictional-income.pdf",
    mimeType: "application/pdf",
    dataBase64: Buffer.from("%PDF-1.7 Synthetic test document").toString(
      "base64",
    ),
  });
});

test("inactive leads cannot send; expired sessions erase visible private content", async ({
  page,
}) => {
  const fixtureState = await fixture(page, { active: false });
  await page.goto("/whap/");
  await expect(
    page.getByRole("textbox", { name: "Message as Fictional Priya" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Attach a file" }),
  ).toBeDisabled();
  fixtureState.expire();
  await page.getByRole("button", { name: "Refresh test leads" }).click();
  await expect(
    page.getByRole("heading", { name: "Sign in to use Whap" }),
  ).toBeVisible();
  await expect(
    page.getByText("I need a home loan", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Chat as/ })).toHaveCount(0);
});
