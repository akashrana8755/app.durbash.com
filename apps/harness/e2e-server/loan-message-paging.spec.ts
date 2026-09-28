import { expect, test, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";
import type { ConversationMessage, LoanData } from "../src/loan/types";

type Summary = {
  contactId: string;
  latestMessage?: ConversationMessage;
  lastInboundAt?: string;
  humanTakeover: boolean;
  recentOutboundAt: string[];
};

function summarize(contactId: string, history: ConversationMessage[]): Summary {
  const latest = history
    .filter((message) => message.direction !== "note")
    .at(-1);
  const handoff = history
    .filter(
      (message) =>
        message.direction === "note" &&
        message.text.startsWith("Conversation assigned to"),
    )
    .at(-1);
  return {
    contactId,
    ...(latest
      ? { latestMessage: { ...latest, text: latest.text.slice(0, 512) } }
      : {}),
    lastInboundAt: history
      .filter((message) => message.direction === "inbound")
      .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
      .at(-1)?.at,
    humanTakeover: handoff?.text.includes("advisor") ?? false,
    recentOutboundAt: history
      .filter((message) => message.direction === "outbound")
      .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
      .slice(-2)
      .map((message) => message.at),
  };
}

function historyFor(contactId: string, count = 125): ConversationMessage[] {
  const since = Date.now() - 2 * 3_600_000;
  return Array.from({ length: count }, (_, index) => ({
    id: `${contactId}-message-${index + 1}`,
    contactId,
    direction: index === 0 ? "inbound" : index === 1 ? "note" : "outbound",
    sender: index === 0 ? "Customer" : "Neha Sharma",
    text:
      index === 0
        ? "Earlier customer reply"
        : index === 1
          ? "Conversation assigned to advisor Neha Sharma."
          : `Recorded message ${String(index + 1).padStart(3, "0")}`,
    // Arrival order is authoritative even when an imported event has an older timestamp.
    at: new Date(
      index === count - 1 ? since - 3_600_000 : since + index * 1000,
    ).toISOString(),
  }));
}

async function mockWorkspace(
  page: Page,
  history = historyFor("contact-1"),
  options: {
    historyReady?: Promise<void>;
    data?: LoanData;
    route?: "inbox" | "funnels";
  } = {},
) {
  const data: LoanData = {
    ...(options.data ?? createSeedData()),
    messages: [],
  };
  const state = {
    data,
    revision: 1,
    history: new Map<string, ConversationMessage[]>([
      ["contact-1", history],
      [
        "contact-2",
        [
          {
            id: "second-contact-message",
            contactId: "contact-2",
            direction: "inbound",
            text: "Another customer's preview from summary",
            sender: "Rohan",
            at: new Date().toISOString(),
          },
        ],
      ],
    ]),
    metadataWrites: [] as LoanData[],
    historyRequests: [] as { contactId: string; before: string | null }[],
    appendRequests: [] as ConversationMessage[],
    appendFailures: 0,
    appendFailureStatus: 503,
    appendCommitsBeforeFailure: false,
    historyFailures: 0,
  };
  const summaries = () =>
    [...state.history].map(([contactId, messages]) =>
      summarize(contactId, messages),
    );
  await page.route("**/api/v1/loan-workspace", async (route) => {
    expect(route.request().headers()["authorization"]).toBe(
      "Bearer message-session",
    );
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as {
        expectedRevision: number;
        data: LoanData;
      };
      expect(body.expectedRevision).toBe(state.revision);
      expect(body.data.messages).toEqual([]);
      state.metadataWrites.push(body.data);
      state.data = body.data;
      state.revision += 1;
    }
    await route.fulfill({
      json: {
        revision: state.revision,
        data: state.data,
        messageSummaries: summaries(),
      },
    });
  });
  await page.route("**/api/v1/loan-workspace/messages**", async (route) => {
    expect(route.request().headers()["authorization"]).toBe(
      "Bearer message-session",
    );
    if (route.request().method() === "POST") {
      const message = route.request().postDataJSON() as ConversationMessage;
      state.appendRequests.push(message);
      const messages = state.history.get(message.contactId) ?? [];
      const existing = messages.find((item) => item.id === message.id);
      if (state.appendFailures > 0) {
        if (state.appendCommitsBeforeFailure && !existing) {
          messages.push(message);
          state.history.set(message.contactId, messages);
        }
        state.appendFailures -= 1;
        await route.fulfill({
          status: state.appendFailureStatus,
          json: { error: "message temporarily unavailable" },
        });
        return;
      }
      if (!existing) messages.push(message);
      state.history.set(message.contactId, messages);
      await route.fulfill({
        json: {
          message: existing ?? message,
          summary: summarize(message.contactId, messages),
        },
      });
      return;
    }
    expect(route.request().method()).toBe("GET");
    const url = new URL(route.request().url());
    const contactId = url.searchParams.get("contactId")!;
    const before = url.searchParams.get("before");
    expect(Number(url.searchParams.get("limit") ?? "50")).toBe(50);
    expect(["contact-1", "contact-2"]).toContain(contactId);
    state.historyRequests.push({ contactId, before });
    await options.historyReady;
    if (state.historyFailures > 0) {
      state.historyFailures -= 1;
      await route.fulfill({
        status: 503,
        json: { error: "history temporarily unavailable" },
      });
      return;
    }
    const messages = state.history.get(contactId) ?? [];
    const end = before ? Number(before.split(":")[1]) : messages.length;
    const start = Math.max(0, end - 50);
    await route.fulfill({
      json: {
        messages: messages.slice(start, end),
        nextCursor: start > 0 ? `older:${start}:+/opaque=` : null,
        summary: summarize(contactId, messages),
      },
    });
  });
  await page.goto(`/#${options.route ?? "inbox"}`);
  await page
    .getByLabel("Workspace access token", { exact: true })
    .fill("message-session");
  await page
    .getByRole("button", { name: "Connect workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: options.route === "funnels" ? "Funnels" : "Inbox",
      exact: true,
    }),
  ).toBeVisible();
  return state;
}

const chat = (page: Page) => page.locator(".ln-chat-messages");

test("live updates show customer, AI and advisor messages without manual refresh and preserve an open draft", async ({
  page,
}) => {
  const state = await mockWorkspace(page);
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("Unsent advisor draft stays here");
  await page
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(chat(page).locator(".ln-message")).toHaveCount(100);
  await chat(page).evaluate((element) => {
    element.scrollTop = 10;
  });
  const originalScroll = await chat(page).evaluate(
    (element) => element.scrollTop,
  );
  state.history.get("contact-1")!.push(
    ...[
      {
        id: "live-customer",
        direction: "inbound",
        sender: "Customer",
        text: "Live customer reply from Whap",
      },
      {
        id: "live-ai",
        direction: "outbound",
        sender: "AI",
        text: "Live AI reply from the server",
      },
      {
        id: "live-advisor",
        direction: "outbound",
        sender: "Advisor",
        text: "Live advisor reply from another tab",
      },
      {
        id: "live-resume",
        direction: "note",
        sender: "Advisor",
        text: "Conversation assigned to AI assistant for follow-ups.",
      },
    ].map(
      (entry) =>
        ({
          ...entry,
          contactId: "contact-1",
          at: new Date().toISOString(),
        }) as ConversationMessage,
    ),
  );
  await expect(chat(page)).toContainText("Live customer reply from Whap", {
    timeout: 7000,
  });
  await expect(chat(page)).toContainText("Live AI reply from the server");
  await expect(chat(page)).toContainText("Live advisor reply from another tab");
  await expect(page.getByLabel("Conversation handling")).toHaveText(
    "AI active",
  );
  await expect(
    page.getByRole("button", { name: "Take over", exact: true }),
  ).toBeEnabled();
  await expect(composer).toHaveValue("Unsent advisor draft stays here");
  await expect(chat(page).locator(".ln-message")).toHaveCount(103);
  expect(await chat(page).evaluate((element) => element.scrollTop)).toBe(
    originalScroll,
  );
  expect(state.appendRequests).toEqual([]);
  await page
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(chat(page)).toContainText("Earlier customer reply");
});

test("live ownership updates never turn an uncertain handoff retry into the opposite switch", async ({
  page,
}) => {
  const state = await mockWorkspace(page);
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  await expect(page.getByLabel("Conversation handling")).toHaveText(
    "Human handling · AI paused",
  );
  state.appendFailures = 1;
  state.appendCommitsBeforeFailure = true;
  await page.getByRole("button", { name: "Return to AI", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Retry handoff", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Conversation handling")).toHaveText(
    "AI active",
    { timeout: 7000 },
  );
  await expect(
    page.getByRole("button", { name: "Take over", exact: true }),
  ).toBeDisabled();
  expect(state.appendRequests).toHaveLength(1);
  await page
    .getByRole("button", { name: "Retry handoff", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Take over", exact: true }),
  ).toBeEnabled();
  expect(state.appendRequests).toHaveLength(2);
  expect(state.appendRequests[1]).toEqual(state.appendRequests[0]);
  expect(
    state.history
      .get("contact-1")!
      .filter((message) => message.id === state.appendRequests[0]!.id),
  ).toHaveLength(1);
});

test("loads bounded contact history on demand, keeps recorded order, and uses complete summaries before older messages load", async ({
  page,
}) => {
  const history = historyFor("contact-1");
  let releaseHistory!: () => void;
  const historyReady = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  const state = await mockWorkspace(page, history, { historyReady });
  await expect(page.getByText(/Loading messages/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Return to AI", exact: true }),
  ).toBeVisible();
  releaseHistory();
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  await expect(chat(page)).not.toContainText("Earlier customer reply");
  await expect(chat(page)).not.toContainText(
    "Conversation assigned to advisor",
  );
  await expect(
    page.getByRole("button", { name: "Return to AI", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await expect(page.locator(".ln-chat-status")).toContainText("Reply window ·");
  await expect(
    page.locator(".ln-inbox-contact").filter({ hasText: "Rohan Mehta" }),
  ).toContainText("Another customer's preview from summary");
  expect(state.historyRequests).toEqual([
    { contactId: "contact-1", before: null },
  ]);
  expect(await chat(page).locator(".ln-message p").allTextContents()).toEqual(
    history.slice(-50).map((message) => message.text),
  );
  await page
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(chat(page).locator(".ln-message")).toHaveCount(100);
  expect(state.historyRequests.at(-1)).toEqual({
    contactId: "contact-1",
    before: "older:75:+/opaque=",
  });
  await page
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(chat(page).locator(".ln-message")).toHaveCount(124);
  await expect(chat(page)).toContainText("Earlier customer reply");
  await expect(chat(page)).toContainText(
    "Conversation assigned to advisor Neha Sharma.",
  );
  await expect(
    page.getByRole("button", { name: "Load older messages", exact: true }),
  ).not.toBeVisible();
  expect(await chat(page).locator(".ln-message p").allTextContents()).toEqual(
    history
      .filter((message) => message.direction !== "note")
      .map((message) => message.text),
  );
  expect(state.metadataWrites).toEqual([]);
  expect(state.appendRequests).toEqual([]);

  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Rohan Mehta" })
    .click();
  await expect(chat(page)).toContainText(
    "Another customer's preview from summary",
  );
  await expect(chat(page)).not.toContainText("Recorded message 125");
  expect(state.historyRequests.at(-1)).toEqual({
    contactId: "contact-2",
    before: null,
  });
});

test("appends internal notes through the message endpoint and keeps loaded history out of metadata saves", async ({
  page,
}) => {
  const state = await mockWorkspace(page);
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  await page
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  await page
    .getByLabel("Internal note", { exact: true })
    .fill("The advisor will review your documents.");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(chat(page)).toContainText(
    "The advisor will review your documents.",
  );
  await expect(page.getByLabel("Internal note", { exact: true })).toHaveValue(
    "",
  );
  expect(state.appendRequests).toHaveLength(1);
  expect(state.appendRequests[0]).toMatchObject({
    contactId: "contact-1",
    direction: "note",
    text: "The advisor will review your documents.",
  });
  expect(state.metadataWrites).toEqual([]);
  await page
    .getByRole("combobox", { name: "Lead stage", exact: true })
    .selectOption("Under review");
  await expect(
    page.getByLabel("Workspace storage").getByText("Saved", { exact: true }),
  ).toBeVisible();
  expect(state.metadataWrites).toHaveLength(1);
  expect(state.metadataWrites[0]!.messages).toEqual([]);
  expect(
    state.data.applications.find((lead) => lead.id === "application-1")!.stage,
  ).toBe("Under review");
  await expect(chat(page)).toContainText(
    "The advisor will review your documents.",
  );
  await page.reload();
  await expect(chat(page)).toContainText(
    "The advisor will review your documents.",
  );
  expect(state.appendRequests).toHaveLength(1);
  expect(state.metadataWrites).toHaveLength(1);
});

test("a failed append preserves its draft and retries the same message id without duplicating the timeline", async ({
  page,
}) => {
  const state = await mockWorkspace(page);
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  await page
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  state.appendFailures = 1;
  state.appendCommitsBeforeFailure = true;
  const composer = page.getByLabel("Internal note", { exact: true });
  const text = "Please call me when you are available.";
  await composer.fill(text);
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(/retry/i);
  await expect(composer).toHaveValue(text);
  await expect(
    chat(page).locator(".ln-chat-note").filter({ hasText: text }),
  ).toHaveCount(0);
  expect(state.appendRequests).toHaveLength(1);
  const failedMessage = state.appendRequests[0]!;
  await expect(
    page.getByRole("button", { name: "Refresh workspace", exact: true }),
  ).toBeDisabled();
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("draft and retry ID");
    await dialog.dismiss();
  });
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
  await expect(composer).toHaveValue(text);
  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Rohan Mehta" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Rohan Mehta", exact: true }),
  ).toBeVisible();
  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Priya Shah" })
    .click();
  await expect(composer).toHaveValue(text);
  await expect(page.getByRole("alert")).toContainText(/retry/i);
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(
    chat(page).locator(".ln-chat-note").filter({ hasText: text }),
  ).toHaveCount(1);
  await expect(composer).toHaveValue("");
  expect(state.appendRequests).toHaveLength(2);
  expect(state.appendRequests[1]).toEqual(failedMessage);
  await expect(
    page.getByRole("button", { name: "Refresh workspace", exact: true }),
  ).toBeEnabled();
  expect(
    state.history
      .get("contact-1")!
      .filter((message) => message.id === failedMessage.id),
  ).toHaveLength(1);
  expect(state.metadataWrites).toEqual([]);
});

test("an unavailable history page can be retried without changing workspace records", async ({
  page,
}) => {
  const state = await mockWorkspace(page);
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  state.historyFailures = 1;
  await page
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  await page
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(chat(page).locator(".ln-message")).toHaveCount(100);
  expect(state.historyRequests.slice(-2)).toEqual([
    { contactId: "contact-1", before: "older:75:+/opaque=" },
    { contactId: "contact-1", before: "older:75:+/opaque=" },
  ]);
  expect(state.metadataWrites).toEqual([]);
  expect(state.appendRequests).toEqual([]);
});

test("historical timing previews avoid treating a two-message summary as complete history", async ({
  page,
}) => {
  const data = createSeedData();
  const application = data.applications.find(
    (lead) => lead.id === "application-1",
  )!;
  application.stageEnteredAt = new Date(
    Date.now() - 10 * 3_600_000,
  ).toISOString();
  data.funnels.find((funnel) => funnel.product === "Business loan")!.followUps =
    {
      "Documents pending": {
        enabled: true,
        steps: [
          {
            id: "first-followup",
            templateId: "template-1",
            language: "English",
            delay: 0,
            unit: "hours",
          },
        ],
        sendingWindow: {
          start: "00:00",
          end: "23:59",
          days: [0, 1, 2, 3, 4, 5, 6],
        },
        afterLast: { action: "task", delay: 24, unit: "hours" },
      },
    };
  const history = historyFor("contact-1", 10).filter(
    (message) => message.direction === "outbound",
  );
  const state = await mockWorkspace(page, history, { data, route: "funnels" });
  const card = page.locator("article.ln-manage-funnel-card").filter({
    has: page.getByRole("heading", {
      name: "Business loan journey",
      exact: true,
    }),
  });
  await card
    .getByRole("button", {
      name: "Follow-ups for Documents pending",
      exact: true,
    })
    .click();
  await page
    .getByRole("region", { name: "Stage follow-up editor", exact: true })
    .getByRole("button", { name: "Preview timing", exact: true })
    .click();
  const preview = page.getByRole("region", {
    name: "Timing preview · Documents pending",
    exact: true,
  });
  await preview
    .getByRole("combobox", { name: "Preview customer", exact: true })
    .selectOption("application-1");
  await expect(preview).toContainText(
    "Historical timing needs older outgoing activity",
  );
  await expect(preview.locator(".ln-followup-timeline > li")).toHaveCount(0);
  const futureIndiaTime = new Date(Date.now() + (330 + 60) * 60_000)
    .toISOString()
    .slice(0, 16);
  await preview
    .getByLabel("Stage entry time (IST)", { exact: true })
    .fill(futureIndiaTime);
  await expect(preview).not.toContainText(
    "Historical timing needs older outgoing activity",
  );
  await expect(
    preview.locator(".ln-followup-timeline > li").first(),
  ).toBeVisible();
  expect(state.historyRequests).toEqual([]);
  expect(state.metadataWrites).toEqual([]);
  expect(state.appendRequests).toEqual([]);
});

test("message authentication expiry retains the unconfirmed draft until reconnect or disconnect is explicitly confirmed", async ({
  page,
}) => {
  const state = await mockWorkspace(page);
  await expect(chat(page).locator(".ln-message")).toHaveCount(50);
  await page
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  state.appendFailures = 1;
  state.appendFailureStatus = 401;
  const text = "Draft retained after message authentication expiry.";
  await page.getByLabel("Internal note", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  const connection = page.getByRole("dialog");
  await expect(connection.getByRole("alert")).toContainText(/expired/i);
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("durbash.loan-access-token"),
    ),
  ).toBeNull();
  const retainedComposer = page.locator(
    '[inert] textarea[aria-label="Internal note"]',
  );
  await expect(retainedComposer).toHaveValue(text);
  expect(state.appendRequests).toHaveLength(1);
  expect(state.metadataWrites).toEqual([]);
  await connection
    .getByLabel("Workspace access token", { exact: true })
    .fill("message-session");
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("pending message drafts and retry IDs");
    await dialog.dismiss();
  });
  await connection
    .getByRole("button", { name: "Connect workspace", exact: true })
    .click();
  await expect(connection).toBeVisible();
  await expect(retainedComposer).toHaveValue(text);
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("draft and retry ID");
    await dialog.dismiss();
  });
  await connection
    .getByRole("button", { name: "Disconnect", exact: true })
    .click();
  await expect(connection).toBeVisible();
  await expect(retainedComposer).toHaveValue(text);
  page.once("dialog", (dialog) => dialog.accept());
  await connection
    .getByRole("button", { name: "Disconnect", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Connect your workspace", exact: true }),
  ).toBeVisible();
  await expect(retainedComposer).toHaveCount(0);
  expect(state.appendRequests).toHaveLength(1);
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
