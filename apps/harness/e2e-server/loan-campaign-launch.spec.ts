import { expect, test, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";
import type { CampaignLaunchResult } from "../src/loan/outbound-api";

const campaignId = "campaign-4";
const existingCommandId = "00000000-0000-7000-8000-000000000001";
const queued = (commandId = existingCommandId): CampaignLaunchResult => ({
  commandId,
  campaignId,
  status: "QUEUED",
  total: 3,
  completed: 0,
  results: [],
});
const terminal = (commandId: string): CampaignLaunchResult => ({
  ...queued(commandId),
  status: "PARTIAL",
  completed: 3,
  results: ["SENT", "UNKNOWN", "CANCELLED"].map((status, index) => ({
    commandId: `send-${index}`,
    contactId: `contact-${index}`,
    status: status as "SENT" | "UNKNOWN" | "CANCELLED",
  })),
});
async function setup(page: Page, launch: CampaignLaunchResult | null = null) {
  const data = createSeedData();
  data.messages = [];
  const state = {
    launch,
    posts: [] as {
      commandId: string;
      campaignId: string;
      templateId?: string;
    }[],
    reads: [] as string[],
    failPost: false,
    dropPost: false,
    denied: false,
    lookupFailure: null as number | null,
    holdRead: null as null | Promise<void>,
  };
  await page.clock.install();
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    let json: unknown;
    if (path.endsWith("loan-auth/config")) json = { enabled: false };
    else if (path.endsWith("loan-workspace"))
      json = { revision: 1, data, messageSummaries: [] };
    else if (path.endsWith("/capabilities"))
      json = {
        channel: "whatsapp-cloud",
        campaignLaunch: true,
        advisorSend: true,
        followUps: true,
      };
    else if (path.endsWith("/knowledge-links"))
      json = {
        campaignId: path.split("/").at(-2),
        agentId: "agent-1",
        assignedDocumentCount: 0,
        linkedDocumentCount: 0,
        readyDocumentCount: 0,
        collections: [],
        documents: [],
      };
    else if (path.endsWith("/outbound/launch")) {
      expect(request.method()).toBe("POST");
      const input = request.postDataJSON() as (typeof state.posts)[number];
      state.posts.push(input);
      if (state.dropPost) return route.abort("failed");
      state.launch = queued(input.commandId);
      if (state.failPost) return route.abort("failed");
      return route.fulfill({ status: 202, json: state.launch });
    } else if (path.includes("/outbound/launches")) {
      expect(request.method()).toBe("GET");
      state.reads.push(path + url.search);
      if (state.lookupFailure)
        return route.fulfill({
          status: state.lookupFailure,
          json: { error: { message: "Status temporarily unavailable" } },
        });
      const captured = state.launch;
      if (state.holdRead) await state.holdRead;
      if (state.denied)
        return route.fulfill({
          status: 403,
          json: { error: { message: "No access" } },
        });
      if (url.searchParams.has("campaignId"))
        json = {
          launch:
            url.searchParams.get("campaignId") === campaignId ? captured : null,
        };
      else if (captured?.commandId === path.split("/").at(-1)) json = captured;
      else
        return route.fulfill({
          status: 404,
          json: { error: { message: "Not found" } },
        });
    } else
      return route.fulfill({
        status: 404,
        json: { error: { message: "Mock endpoint not configured" } },
      });
    await route.fulfill({ json });
  });
  await page.goto(`/#campaigns?campaign=${campaignId}`);
  await page
    .getByLabel("Workspace access token", { exact: true })
    .fill("campaign-launch-session");
  await page
    .getByRole("button", { name: "Connect workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Education enquiries · October",
      exact: true,
    }),
  ).toBeVisible();
  return state;
}
const status = (page: Page) =>
  page.getByLabel("Campaign launch status", { exact: true });

test("shows queued, processing and terminal outcomes while submitting only once", async ({
  page,
}) => {
  const state = await setup(page);
  await page
    .getByRole("button", { name: "Start campaign", exact: true })
    .click();
  await expect(status(page)).toContainText(
    "Campaign launch queued. 0 of 3 opening messages processed.",
  );
  const commandId = state.posts[0]!.commandId;
  state.launch = {
    ...queued(commandId),
    status: "PROCESSING",
    completed: 1,
    results: [{ commandId: "send-1", contactId: "contact-1", status: "SENT" }],
  };
  await page.clock.fastForward(2100);
  await expect(status(page)).toContainText(
    "1 of 3 opening messages processed.",
  );
  state.launch = terminal(commandId);
  await page.clock.fastForward(2100);
  await expect(status(page)).toContainText(
    "1 sent, 1 uncertain, 1 cancelled or skipped.",
  );
  await expect(status(page)).toContainText("will not be resent");
  const reads = state.reads.length;
  await page.clock.fastForward(10_000);
  expect(state.reads).toHaveLength(reads);
  expect(state.posts).toHaveLength(1);
});

test("discovers a queued launch after reload without submitting", async ({
  page,
}) => {
  const state = await setup(page, queued());
  await expect(status(page)).toContainText("Campaign launch queued");
  await page.reload();
  await expect(status(page)).toContainText("Campaign launch queued");
  expect(state.posts).toHaveLength(0);
  expect(
    state.reads.some((path) => path.endsWith(`/launches/${existingCommandId}`)),
  ).toBe(true);
});

test("keeps the request ID after an uncertain POST and checks it across reload", async ({
  page,
}) => {
  const state = await setup(page);
  state.failPost = true;
  await page
    .getByRole("button", { name: "Start campaign", exact: true })
    .click();
  await expect(status(page)).toContainText("is retained");
  const commandId = state.posts[0]!.commandId;
  await expect(status(page)).toContainText(commandId);
  await page.reload();
  await expect(status(page)).toContainText("Campaign launch queued");
  expect(state.posts).toHaveLength(1);
  expect(
    state.reads.some((path) => path.endsWith(`/launches/${commandId}`)),
  ).toBe(true);
  const stored = await page.evaluate(() =>
    Object.entries(sessionStorage).filter(([key]) =>
      key.startsWith("durbash.campaign-launch"),
    ),
  );
  expect(stored).toHaveLength(1);
  expect(stored[0]![1]).toBe(JSON.stringify({ commandId }));
  expect(JSON.stringify(stored)).not.toContain("campaign-launch-session");
});

test("suspends polling when hidden and resumes when visible", async ({
  page,
}) => {
  const state = await setup(page, queued());
  await expect(status(page)).toContainText("Campaign launch queued");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const reads = state.reads.length;
  await page.clock.fastForward(10_000);
  expect(state.reads).toHaveLength(reads);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => state.reads.length).toBeGreaterThan(reads);
});

test("permission loss clears saved progress and stops polling", async ({
  page,
}) => {
  const state = await setup(page, queued());
  await expect(status(page)).toContainText("Campaign launch queued");
  state.denied = true;
  await page.clock.fastForward(2100);
  await expect(status(page)).toContainText("no longer allows this action");
  await expect(status(page)).not.toContainText("0 of 3");
  const reads = state.reads.length;
  await page.clock.fastForward(10_000);
  expect(state.reads).toHaveLength(reads);
  await expect(
    page.getByRole("button", { name: "Start campaign", exact: true }),
  ).toBeDisabled();
  expect(state.posts).toHaveLength(0);
});

test("campaign selection and unmount cancel late status updates", async ({
  page,
}) => {
  const state = await setup(page, queued());
  await expect(status(page)).toContainText("Campaign launch queued");
  let release = () => {};
  state.holdRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads = state.reads.length;
  await page.clock.fastForward(2100);
  await expect.poll(() => state.reads.length).toBe(reads + 1);
  await page.evaluate(() => {
    window.location.hash = "#campaigns?campaign=campaign-1";
  });
  await expect(
    page.getByRole("heading", {
      name: "Business growth · September",
      exact: true,
    }),
  ).toBeVisible();
  state.holdRead = null;
  release();
  await expect(status(page)).toHaveCount(0);
  await page
    .getByRole("button", { name: "All campaigns", exact: true })
    .click();
  const lastReads = state.reads.length;
  await page.clock.fastForward(5000);
  expect(state.reads).toHaveLength(lastReads);
  expect(state.posts).toHaveLength(0);
});

test("session access changes discard launch details and stop background checks", async ({
  page,
}) => {
  const state = await setup(page, queued());
  await expect(status(page)).toContainText("Campaign launch queued");
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("durbash:staff-access-changed", { detail: 401 }),
    );
  });
  await expect(status(page)).toContainText(
    "Your session or workspace access changed",
  );
  await expect(status(page)).not.toContainText("0 of 3");
  const reads = state.reads.length;
  await page.clock.fastForward(10_000);
  expect(state.reads).toHaveLength(reads);
  expect(state.posts).toHaveLength(0);
});

test("an unreceived request is recoverable only by an explicit retry of the original ID", async ({
  page,
}) => {
  const state = await setup(page);
  state.dropPost = true;
  await page
    .getByRole("button", { name: "Start campaign", exact: true })
    .click();
  await expect(status(page)).toContainText("is retained");
  const original = { ...state.posts[0]! };
  await page.reload();
  await expect(status(page)).toContainText("No launch was found");
  await page.clock.fastForward(10_000);
  expect(state.posts).toHaveLength(1);
  expect(
    state.reads.some((path) =>
      path.endsWith(`/launches/${original.commandId}`),
    ),
  ).toBe(true);
  expect(
    state.reads.some((path) =>
      path.endsWith(`launches?campaignId=${campaignId}`),
    ),
  ).toBe(true);
  state.dropPost = false;
  await page
    .getByRole("button", { name: "Retry same launch request", exact: true })
    .click();
  await expect(status(page)).toContainText("Campaign launch queued");
  expect(state.posts).toEqual([original, original]);
});

test("an explicit retry rechecks discovery and tracks a different existing launch without posting", async ({
  page,
}) => {
  const state = await setup(page);
  state.dropPost = true;
  await page
    .getByRole("button", { name: "Start campaign", exact: true })
    .click();
  await expect(status(page)).toContainText("is retained");
  await page.clock.fastForward(2100);
  await expect(
    page.getByRole("button", {
      name: "Retry same launch request",
      exact: true,
    }),
  ).toBeVisible();
  state.launch = queued(existingCommandId);
  await page
    .getByRole("button", { name: "Retry same launch request", exact: true })
    .click();
  await expect(status(page)).toContainText("Campaign launch queued");
  expect(state.posts).toHaveLength(1);
  await expect(
    page.getByRole("button", {
      name: "Retry same launch request",
      exact: true,
    }),
  ).toHaveCount(0);
});

for (const failure of [403, 503]) {
  test(`status lookup HTTP ${failure} never enables an uncertain submission retry`, async ({
    page,
  }) => {
    const state = await setup(page);
    state.dropPost = true;
    await page
      .getByRole("button", { name: "Start campaign", exact: true })
      .click();
    await expect(status(page)).toContainText("is retained");
    state.lookupFailure = failure;
    await page.clock.fastForward(2100);
    await expect(status(page)).not.toContainText("No launch was found");
    await expect(
      page.getByRole("button", {
        name: "Retry same launch request",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(state.posts).toHaveLength(1);
  });
}

test("known uncertain deliveries can never become replayable after a later missing status", async ({
  page,
}) => {
  const state = await setup(page);
  await page
    .getByRole("button", { name: "Start campaign", exact: true })
    .click();
  await expect(status(page)).toContainText("Campaign launch queued");
  state.launch = terminal(state.posts[0]!.commandId);
  await page.clock.fastForward(2100);
  await expect(status(page)).toContainText("1 uncertain");
  state.launch = null;
  await page
    .getByRole("button", { name: "Refresh launch status", exact: true })
    .click();
  await expect(status(page)).toContainText("owner to investigate");
  await expect(
    page.getByRole("button", {
      name: "Retry same launch request",
      exact: true,
    }),
  ).toHaveCount(0);
  expect(state.posts).toHaveLength(1);
});
