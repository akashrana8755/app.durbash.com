import { expect, test, type Locator, type Page } from "@playwright/test";
import type {
  ApplicationStage,
  LoanData,
  StageFollowUp,
} from "../src/loan/types";

const storageKey = "durbash.loan-workspace.v1";
const homeFunnel = "Home loan journey";
const businessFunnel = "Business loan journey";

function funnelCard(page: Page, name: string) {
  return page.locator("article.ln-manage-funnel-card").filter({
    has: page.getByRole("heading", { name, exact: true }),
  });
}

async function openEditor(
  page: Page,
  name = homeFunnel,
  stage: ApplicationStage = "Documents pending",
) {
  await funnelCard(page, name)
    .getByRole("button", { name: `Follow-ups for ${stage}`, exact: true })
    .click();
  const editor = page.getByRole("region", { name: "Stage follow-up editor" });
  await expect(editor).toBeVisible();
  await expect(
    editor.getByRole("combobox", { name: "Funnel stage", exact: true }),
  ).toHaveValue(stage);
  return editor;
}

async function workspace(page: Page): Promise<LoanData> {
  return page.evaluate((key) => {
    const value = window.localStorage.getItem(key);
    if (!value) throw new Error("Workspace has not been saved");
    return JSON.parse(value) as LoanData;
  }, storageKey);
}

async function setWorkspace(page: Page, value: LoanData) {
  await page.evaluate(
    ({ key, data }) => {
      window.localStorage.setItem(key, JSON.stringify(data));
    },
    { key: storageKey, data: value },
  );
  await page.reload();
}

async function save(editor: Locator) {
  await editor
    .getByRole("button", { name: "Save follow-ups", exact: true })
    .click();
  await expect(editor).not.toBeVisible();
}

async function enable(editor: Locator) {
  await editor.getByRole("switch", { name: "Enable stage follow-ups" }).check();
}

async function preview(
  page: Page,
  editor: Locator,
  stage = "Documents pending",
) {
  await editor
    .getByRole("button", { name: "Preview timing", exact: true })
    .click();
  const panel = page.getByRole("region", { name: `Timing preview · ${stage}` });
  await expect(panel).toBeVisible();
  return panel;
}

function sampleConfiguration(): StageFollowUp {
  return {
    enabled: true,
    steps: [
      {
        id: "first",
        templateId: "template-1",
        language: "English",
        delay: 0,
        unit: "hours",
      },
      {
        id: "reminder",
        templateId: "template-1",
        language: "English",
        delay: 24,
        unit: "hours",
      },
    ],
    sendingWindow: { start: "09:00", end: "18:00", days: [1, 2, 3, 4, 5] },
    afterLast: { action: "task", delay: 48, unit: "hours" },
  };
}

test.beforeEach(async ({ page }) => {
  await page.goto("/#funnels");
  await expect(
    page.getByRole("heading", { name: "Funnels", exact: true }),
  ).toBeVisible();
});

test("saves independent sequences per stage and product, including their template languages", async ({
  page,
}) => {
  let editor = await openEditor(page);
  await enable(editor);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("12");
  await editor
    .getByLabel("Message 3 delay unit", { exact: true })
    .selectOption("days");
  await editor.getByLabel("Message 3 delay", { exact: true }).fill("2");
  await editor
    .getByLabel("Message 2 language", { exact: true })
    .selectOption("Hindi");
  await expect(
    editor.getByLabel("Message 2 template", { exact: true }),
  ).toHaveValue("template-2");
  await editor
    .getByRole("button", { name: "Preview message 2", exact: true })
    .click();
  await expect(editor.locator(".ln-followup-bubble")).toContainText("नमस्ते");
  await save(editor);
  const homeDocuments = (await workspace(page)).funnels.find(
    (item) => item.name === homeFunnel,
  )!.followUps!["Documents pending"]!;
  expect(
    homeDocuments.steps.map(({ delay, unit, language }) => ({
      delay,
      unit,
      language,
    })),
  ).toEqual([
    { delay: 0, unit: "hours", language: "English" },
    { delay: 12, unit: "hours", language: "Hindi" },
    { delay: 2, unit: "days", language: "English" },
  ]);

  editor = await openEditor(page, homeFunnel, "Interested");
  await enable(editor);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("36");
  await editor
    .getByLabel("After final unanswered message", { exact: true })
    .selectOption("stop");
  await save(editor);

  editor = await openEditor(page, businessFunnel);
  await enable(editor);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("72");
  await save(editor);
  await page.reload();

  const saved = await workspace(page);
  const home = saved.funnels.find((item) => item.name === homeFunnel)!;
  const business = saved.funnels.find((item) => item.name === businessFunnel)!;
  expect(home.followUps!["Documents pending"]).toEqual(homeDocuments);
  expect(home.followUps!.Interested).toMatchObject({
    enabled: true,
    afterLast: { action: "stop" },
  });
  expect(home.followUps!.Interested!.steps[1]!.delay).toBe(36);
  expect(business.followUps!["Documents pending"]!.steps[1]!.delay).toBe(72);
  expect(business.followUps!.Interested).toBeUndefined();
  editor = await openEditor(page);
  await expect(
    editor.getByRole("switch", { name: "Enable stage follow-ups" }),
  ).toBeChecked();
  await expect(
    editor.getByLabel("Message 2 delay", { exact: true }),
  ).toHaveValue("12");
  await expect(
    editor.getByLabel("Message 2 language", { exact: true }),
  ).toHaveValue("Hindi");
});

test("cancelling edits and switching between stage drafts do not change saved sequences", async ({
  page,
}) => {
  let editor = await openEditor(page);
  await enable(editor);
  await save(editor);
  const before = await workspace(page);
  editor = await openEditor(page);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("7");
  await editor
    .getByRole("combobox", { name: "Funnel stage", exact: true })
    .selectOption("Interested");
  await enable(editor);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("99");
  await editor
    .getByRole("combobox", { name: "Funnel stage", exact: true })
    .selectOption("Documents pending");
  await expect(
    editor.getByLabel("Message 2 delay", { exact: true }),
  ).toHaveValue("7");
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.reload();
  expect(await workspace(page)).toEqual(before);
});

test("saving after changing stages persists every edited draft together", async ({
  page,
}) => {
  const editor = await openEditor(page);
  await enable(editor);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("13");
  await editor
    .getByRole("combobox", { name: "Funnel stage", exact: true })
    .selectOption("Interested");
  await enable(editor);
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("29");
  await save(editor);
  await page.reload();
  const funnel = (await workspace(page)).funnels.find(
    (item) => item.name === homeFunnel,
  )!;
  expect(funnel.followUps!["Documents pending"]!.steps[1]!.delay).toBe(13);
  expect(funnel.followUps!.Interested!.steps[1]!.delay).toBe(29);
  expect(Object.keys(funnel.followUps!)).toHaveLength(2);
});

test("message reordering carries its own template and delay, and removal persists", async ({
  page,
}) => {
  const editor = await openEditor(page);
  await enable(editor);
  await editor
    .getByLabel("Message 2 template", { exact: true })
    .selectOption("template-3");
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("7");
  await editor
    .getByRole("button", { name: "Add message", exact: true })
    .click();
  await editor.getByLabel("Message 4 delay", { exact: true }).fill("11");
  await editor
    .getByRole("button", { name: "Move message 2 later", exact: true })
    .click();
  await expect(
    editor.getByLabel("Message 3 template", { exact: true }),
  ).toHaveValue("template-3");
  await expect(
    editor.getByLabel("Message 3 delay", { exact: true }),
  ).toHaveValue("7");
  await expect(
    editor.getByLabel("Message 2 delay", { exact: true }),
  ).toHaveValue("48");
  await editor
    .getByRole("button", { name: "Remove message 2", exact: true })
    .click();
  await expect(editor.locator(".ln-followup-step")).toHaveCount(3);
  await expect(
    editor.getByLabel("Message 2 template", { exact: true }),
  ).toHaveValue("template-3");
  await save(editor);
  await page.reload();
  const steps = (await workspace(page)).funnels.find(
    (item) => item.name === homeFunnel,
  )!.followUps!["Documents pending"]!.steps;
  expect(steps.map(({ delay, templateId }) => ({ delay, templateId }))).toEqual(
    [
      { delay: 0, templateId: "template-1" },
      { delay: 7, templateId: "template-3" },
      { delay: 11, templateId: "template-1" },
    ],
  );
  expect(new Set(steps.map(({ id }) => id)).size).toBe(3);
});

test("invalid delays and unavailable approved templates prevent saving", async ({
  page,
}) => {
  let editor = await openEditor(page);
  await enable(editor);
  const saveButton = editor.getByRole("button", {
    name: "Save follow-ups",
    exact: true,
  });
  await editor.getByLabel("Message 1 delay", { exact: true }).fill("");
  await expect(saveButton).toBeDisabled();
  await editor.getByLabel("Message 1 delay", { exact: true }).fill("0");
  await expect(saveButton).toBeEnabled();
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("0");
  await expect(saveButton).toBeDisabled();
  await expect(editor.getByRole("alert")).toContainText("Message 2");
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("24");
  await expect(saveButton).toBeEnabled();
  await editor.getByLabel("Sending hours end", { exact: true }).fill("08:00");
  await expect(saveButton).toBeDisabled();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  const data = await workspace(page);
  data.templates = data.templates.map((template) => ({
    ...template,
    status: "Draft",
  }));
  await setWorkspace(page, data);
  editor = await openEditor(page);
  await enable(editor);
  await expect(editor.getByRole("alert")).toContainText(
    "approved WhatsApp template",
  );
  await expect(
    editor.getByRole("button", { name: "Save follow-ups", exact: true }),
  ).toBeDisabled();
  await expect(
    editor.getByRole("button", { name: "Preview timing", exact: true }),
  ).toBeDisabled();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    (await workspace(page)).funnels.every((funnel) => !funnel.followUps),
  ).toBe(true);
});

test("timing preview uses consecutive delays and advances weekend messages to IST sending hours without writing records", async ({
  page,
}) => {
  const before = await workspace(page);
  const editor = await openEditor(page);
  await enable(editor);
  await editor
    .getByLabel("Message 2 delay unit", { exact: true })
    .selectOption("days");
  await editor.getByLabel("Message 2 delay", { exact: true }).fill("1");
  await editor
    .getByLabel("Message 3 delay unit", { exact: true })
    .selectOption("days");
  await editor.getByLabel("Message 3 delay", { exact: true }).fill("2");
  await editor.getByLabel("Sending hours start", { exact: true }).fill("09:00");
  await editor
    .getByRole("button", { name: "Send on Saturday", exact: true })
    .click();
  await expect(
    editor.getByRole("button", { name: "Send on Sunday", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
  await editor.getByLabel("Final response wait", { exact: true }).fill("24");
  const panel = await preview(page, editor);
  await panel
    .getByLabel("Stage entry time (IST)", { exact: true })
    .fill("2026-10-09T17:00");
  await panel
    .getByRole("combobox", { name: "Test condition", exact: true })
    .selectOption("silence");
  await expect(panel.locator("time")).toHaveCount(4);
  expect(
    await panel
      .locator("time")
      .evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("datetime")),
      ),
  ).toEqual([
    "2026-10-09T11:30:00.000Z",
    "2026-10-12T03:30:00.000Z",
    "2026-10-14T03:30:00.000Z",
    "2026-10-15T03:30:00.000Z",
  ]);
  await expect(panel.locator("time").nth(1)).toContainText("Mon");
  await expect(panel.locator("time").nth(1)).toContainText("IST");
  await expect(
    panel.getByRole("heading", {
      name: "Create an advisor task in Daily work",
      exact: true,
    }),
  ).toBeVisible();
  await expect(panel).toContainText("No messages are queued");
  expect(await workspace(page)).toEqual(before);
  await page.screenshot({
    path: "/tmp/durbash-followup-desktop.png",
    fullPage: true,
  });
});

test("preview pauses or cancels pending messages and applies the shared contact message limit", async ({
  page,
}) => {
  const editor = await openEditor(page);
  await enable(editor);
  const panel = await preview(page, editor);
  const condition = panel.getByRole("combobox", {
    name: "Test condition",
    exact: true,
  });
  for (const [scenario, status, reason] of [
    ["reply", "paused", "The customer replied"],
    ["advisor", "paused", "An advisor has taken over"],
    ["stage", "cancelled", "moved to another stage"],
    ["completed", "cancelled", "required action is complete"],
    ["optout", "cancelled", "customer opted out"],
  ]) {
    await condition.selectOption(scenario!);
    await expect(panel.getByRole("status")).toContainText(status!);
    await expect(panel.getByRole("status")).toContainText(reason!);
    await expect(panel.locator("time")).toHaveCount(0);
  }
  await panel
    .getByLabel("Stage entry time (IST)", { exact: true })
    .fill("2026-10-12T12:00");
  await condition.selectOption("silence");
  await expect(panel.locator("time").first()).toHaveAttribute(
    "datetime",
    "2026-10-12T06:30:00.000Z",
  );
  await condition.selectOption("busy");
  await expect(panel.locator("time").first()).toHaveAttribute(
    "datetime",
    "2026-10-13T06:29:00.000Z",
  );
  await expect(panel.locator(".ln-followup-timeline li").first()).toContainText(
    "contact message limit",
  );
  await panel.getByLabel("Stage entry time (IST)", { exact: true }).fill("");
  await expect(panel.getByRole("alert")).toContainText(
    "Enter a valid stage entry time",
  );
  await expect(panel.locator("time")).toHaveCount(0);
});

test("conversation follow-up status reacts to takeover, completed documents and stage changes", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-10-12T06:30:00.000Z"));
  const data = await workspace(page);
  data.funnels.find((funnel) => funnel.name === businessFunnel)!.followUps = {
    "Documents pending": sampleConfiguration(),
  };
  data.applications.find(
    (application) => application.id === "application-1",
  )!.stageEnteredAt = "2026-10-12T05:30:00.000Z";
  data.messages = data.messages.filter(
    (message) => message.contactId !== "contact-1",
  );
  await setWorkspace(page, data);
  await page.goto("/#inbox");
  await page.getByLabel("Search conversations", { exact: true }).fill("Priya");
  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Priya Shah" })
    .click();
  const summary = page.locator(".ln-application-followups");
  await expect(summary).toContainText("Preview only");
  await page.getByRole("button", { name: "Take over", exact: true }).click();
  await expect(summary).toContainText("An advisor has taken over");
  await page.reload();
  await expect(summary).toContainText("An advisor has taken over");
  await page.getByRole("button", { name: "Return to AI", exact: true }).click();
  await expect(summary).toContainText("Preview only");
  await page
    .getByRole("checkbox", { name: "Income documents", exact: true })
    .check();
  await page
    .getByRole("checkbox", { name: "Product-specific documents", exact: true })
    .check();
  await expect(summary).toContainText("required action is complete");
  await page
    .getByRole("combobox", { name: "Application stage", exact: true })
    .selectOption("Under review");
  await expect(summary).toContainText("Follow-ups are off for Under review");
  const after = await workspace(page);
  expect(
    after.applications.find(
      (application) => application.id === "application-1",
    )!.stageEnteredAt,
  ).toBe("2026-10-12T06:30:00.000Z");
  expect(
    after.messages.filter((message) => message.direction === "outbound"),
  ).toEqual(
    data.messages.filter((message) => message.direction === "outbound"),
  );
  expect(after.tasks).toEqual(data.tasks);
});

test("a real customer's advisor takeover remains paused when testing no response", async ({
  page,
}) => {
  const data = await workspace(page);
  data.messages.push({
    id: "test-advisor-takeover",
    contactId: "contact-1",
    direction: "note",
    sender: "Neha Sharma",
    text: "Conversation assigned to advisor Neha Sharma.",
    at: new Date().toISOString(),
  });
  await setWorkspace(page, data);
  const editor = await openEditor(page, businessFunnel);
  await enable(editor);
  const panel = await preview(page, editor);
  await panel
    .getByRole("combobox", { name: "Preview customer", exact: true })
    .selectOption("application-1");
  await expect(panel.getByRole("status")).toContainText(
    "An advisor has taken over",
  );
  await panel
    .getByRole("combobox", { name: "Test condition", exact: true })
    .selectOption("silence");
  await expect(panel.getByRole("status")).toContainText("paused");
  await expect(panel.getByRole("status")).toContainText(
    "An advisor has taken over",
  );
  await expect(panel.locator("time")).toHaveCount(0);
  expect(await workspace(page)).toEqual(data);
});

for (const width of [320, 390]) {
  test(`follow-up editor and expanded timing preview fit a ${width}px viewport`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const editor = await openEditor(page);
    await enable(editor);
    await editor
      .getByRole("button", { name: "Add message", exact: true })
      .click();
    const panel = await preview(page, editor);
    await expect(panel.locator("time")).toHaveCount(5);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    for (const element of [editor, panel]) {
      const dimensions = await element.evaluate((node) => ({
        width: node.getBoundingClientRect().width,
        content: node.scrollWidth,
      }));
      expect(dimensions.width).toBeLessThanOrEqual(width);
      expect(dimensions.content).toBeLessThanOrEqual(dimensions.width + 1);
    }
    const saveButton = editor.getByRole("button", {
      name: "Save follow-ups",
      exact: true,
    });
    await saveButton.scrollIntoViewIfNeeded();
    await expect(saveButton).toBeInViewport();
    if (width === 320)
      await page.screenshot({
        path: "/tmp/durbash-followup-mobile.png",
        fullPage: true,
      });
  });
}
