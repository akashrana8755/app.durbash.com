import { readFile } from "node:fs/promises";
import { expect, test, type Download, type Page } from "@playwright/test";
import { STARTER_AGENT_JSON } from "../src/loan/agent-json";
import type { LoanData } from "../src/loan/types";

const storageKey = "durbash.loan-workspace.v1";

function agentDocument(id = "uploaded-loan-agent", name = "Loan enquiry test") {
  const starter = JSON.parse(STARTER_AGENT_JSON) as Record<string, unknown>;
  return {
    ...starter,
    id,
    ai_name: name,
    title: `${name} workflow`,
    editor_metadata: { origin: "ChatGPT", customerGroup: "Home enquiries" },
  };
}

function upload(document: unknown, name = "loan-agent.json") {
  return {
    name,
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(document)),
  };
}

function agentCard(page: Page, name: string) {
  return page.locator("article.ln-manage-agent-card").filter({
    has: page.getByRole("heading", { name, exact: true }),
  });
}

async function workspace(page: Page) {
  return page.evaluate((key) => {
    const value = window.localStorage.getItem(key);
    if (!value) throw new Error("Workspace has not been saved");
    return JSON.parse(value) as LoanData;
  }, storageKey);
}

async function readDownload(download: Download) {
  const path = await download.path();
  expect(path).not.toBeNull();
  return readFile(path, "utf8");
}

async function openCreate(page: Page) {
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  const panel = page.getByRole("region", { name: "Create agent from JSON" });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Save agent", exact: true }),
  ).toBeDisabled();
  return panel;
}

async function createAgent(page: Page, document = agentDocument()) {
  const panel = await openCreate(page);
  await panel.getByLabel("Upload agent JSON").setInputFiles(upload(document));
  await expect(
    panel.getByRole("button", { name: "Save agent", exact: true }),
  ).toBeEnabled();
  await panel.getByRole("button", { name: "Save agent", exact: true }).click();
  await expect(panel).not.toBeVisible();
  return agentCard(page, document.ai_name);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/#ai-agents");
  await expect(
    page.getByRole("heading", { name: "AI Agents", exact: true }),
  ).toBeVisible();
});

test("imports a reviewed configuration, restores it after reload, and exports every field", async ({
  page,
}) => {
  const document = agentDocument();
  const panel = await openCreate(page);
  await panel.getByLabel("Upload agent JSON").setInputFiles(upload(document));
  await expect(panel.getByLabel("Agent name", { exact: true })).toHaveValue(
    document.ai_name,
  );
  await expect(
    panel.getByRole("heading", { name: document.title, exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole("status")).toContainText(
    "File structure and connections validated",
  );
  await expect(
    panel.getByText("Agent instructions", { exact: true }),
  ).toBeVisible();
  await panel.getByText(/^Conversation steps \(/).click();
  await expect(panel.locator(".ln-agent-steps article").first()).toBeVisible();
  await panel.getByRole("button", { name: "Save agent", exact: true }).click();

  const card = agentCard(page, document.ai_name);
  await expect(card).toBeVisible();
  await expect(card.getByRole("switch")).toHaveAttribute(
    "aria-checked",
    "false",
  );
  const stored = (await workspace(page)).agents.find(
    (agent) => agent.name === document.ai_name,
  )!;
  expect(stored.configuration?.document).toEqual(document);
  expect(stored.configuration).toMatchObject({
    fileName: "loan-agent.json",
    revision: 1,
  });
  expect(Number.isNaN(Date.parse(stored.configuration!.importedAt))).toBe(
    false,
  );

  await page.reload();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Configure", exact: true }).click();
  const downloadPromise = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download JSON", exact: true })
    .click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  expect(JSON.parse(await readDownload(download)) as unknown).toEqual(document);
});

test("replacing a valid selection with a broken file clears the preview and prevents saving", async ({
  page,
}) => {
  const panel = await openCreate(page);
  const document = agentDocument();
  await panel.getByLabel("Upload agent JSON").setInputFiles(upload(document));
  await expect(
    panel.getByRole("button", { name: "Save agent", exact: true }),
  ).toBeEnabled();
  await panel.getByLabel("Upload agent JSON").setInputFiles({
    name: "broken.json",
    mimeType: "application/json",
    buffer: Buffer.from('{ "id": '),
  });
  await expect(panel.getByRole("alert")).toContainText(
    "This file needs a correction",
  );
  await expect(
    panel.getByRole("button", { name: "Save agent", exact: true }),
  ).toBeDisabled();
  await expect(
    panel.getByRole("heading", { name: document.title, exact: true }),
  ).not.toBeVisible();

  const brokenGraph = JSON.parse(STARTER_AGENT_JSON) as {
    flow: { edges: { target: string }[] };
  };
  brokenGraph.flow.edges[0]!.target = "nonexistent-step";
  await panel
    .getByLabel("Upload agent JSON")
    .setInputFiles(upload(brokenGraph, "broken-connections.json"));
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Save agent", exact: true }),
  ).toBeDisabled();
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(agentCard(page, document.ai_name)).toHaveCount(0);
  await page.reload();
  await expect(agentCard(page, document.ai_name)).toHaveCount(0);
});

test("prevents attaching the same source configuration to a second agent", async ({
  page,
}) => {
  const document = agentDocument();
  await createAgent(page, document);
  const before = await workspace(page);
  const panel = await openCreate(page);
  await panel
    .getByLabel("Agent name", { exact: true })
    .fill("Another loan assistant");
  await panel
    .getByLabel("Upload agent JSON")
    .setInputFiles(upload(document, "renamed-file.json"));
  await expect(panel.getByRole("alert")).toContainText(
    `already attached to ${document.ai_name}`,
  );
  await expect(
    panel.getByRole("button", { name: "Save agent", exact: true }),
  ).toBeDisabled();
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await workspace(page)).agents).toEqual(before.agents);
});

test("attaches and replaces a seeded agent file without changing campaign links; cancel preserves the current version", async ({
  page,
}) => {
  await agentCard(page, "Asha")
    .getByRole("button", { name: "Configure", exact: true })
    .click();
  await page.getByRole("button", { name: "Upload JSON", exact: true }).click();
  let panel = page.getByRole("region", { name: "Upload JSON for Asha" });
  const original = agentDocument("asha-import", "Asha configuration");
  await panel
    .getByLabel("Upload agent JSON")
    .setInputFiles(upload(original, "asha-v1.json"));
  await expect(panel.getByLabel("Agent name", { exact: true })).toHaveValue(
    "Asha",
  );
  await panel
    .getByRole("button", { name: "Save replacement", exact: true })
    .click();
  const before = await workspace(page);
  const first = before.agents.find((agent) => agent.name === "Asha")!;
  expect(first.id).toBe("agent-1");
  expect(first.configuration?.document).toEqual(original);
  expect(first.configuration?.revision).toBe(1);
  expect(
    before.campaigns.some((campaign) => campaign.agentId === first.id),
  ).toBe(true);

  const replacement = {
    ...original,
    title: "Updated loan instructions",
    version: 2,
  };
  await agentCard(page, "Asha")
    .getByRole("button", { name: "Configure", exact: true })
    .click();
  await page.getByRole("button", { name: "Replace JSON", exact: true }).click();
  panel = page.getByRole("region", { name: "Upload JSON for Asha" });
  await panel
    .getByLabel("Upload agent JSON")
    .setInputFiles(upload(replacement, "asha-v2.json"));
  await expect(
    panel.getByRole("button", { name: "Save replacement", exact: true }),
  ).toBeEnabled();
  await panel
    .getByLabel("Agent name", { exact: true })
    .fill("Unsaved renamed agent");
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.reload();
  expect(
    (await workspace(page)).agents.find((agent) => agent.id === first.id),
  ).toEqual(first);

  await agentCard(page, "Asha")
    .getByRole("button", { name: "Configure", exact: true })
    .click();
  await page.getByRole("button", { name: "Replace JSON", exact: true }).click();
  panel = page.getByRole("region", { name: "Upload JSON for Asha" });
  await panel
    .getByLabel("Upload agent JSON")
    .setInputFiles(upload(replacement, "asha-v2.json"));
  await panel
    .getByRole("button", { name: "Save replacement", exact: true })
    .click();
  const after = await workspace(page);
  expect(after.agents).toHaveLength(before.agents.length);
  expect(
    after.agents.find((agent) => agent.id === first.id)?.configuration,
  ).toMatchObject({
    document: replacement,
    fileName: "asha-v2.json",
    revision: 2,
  });
  expect(after.campaigns).toEqual(before.campaigns);
});

test("provides downloadable generation instructions and a complete example JSON", async ({
  page,
}) => {
  await page
    .getByText("Create your agent with ChatGPT", { exact: true })
    .click();
  const promptText = await page
    .getByLabel("ChatGPT generation prompt")
    .inputValue();
  expect(promptText).toContain("WhatsApp");
  const promptDownload = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download prompt", exact: true })
    .click();
  expect(await readDownload(await promptDownload)).toBe(promptText);
  const exampleDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Example JSON", exact: true }).click();
  expect(await readDownload(await exampleDownload)).toBe(STARTER_AGENT_JSON);
});

for (const width of [320, 390]) {
  test(`JSON import and review stay within a ${width}px viewport`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator(".ln-sidebar")).not.toHaveClass(/is-open/);
    await expect
      .poll(() =>
        page
          .locator(".ln-sidebar")
          .evaluate((element) => element.getBoundingClientRect().right),
      )
      .toBeLessThanOrEqual(0);
    await page
      .getByText("Create your agent with ChatGPT", { exact: true })
      .click();
    const panel = await openCreate(page);
    await panel
      .getByLabel("Upload agent JSON")
      .setInputFiles(
        upload(
          agentDocument("mobile-import", "WhatsApp loan enquiry assistant"),
          `${"loan-agent-configuration-".repeat(5)}.json`,
        ),
      );
    await expect(
      panel.getByRole("button", { name: "Save agent", exact: true }),
    ).toBeEnabled();
    await panel.getByText(/^Conversation steps \(/).click();
    const dimensions = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.viewport).toBe(width);
    expect(dimensions.page).toBeLessThanOrEqual(width);
    await panel
      .getByRole("button", { name: "Save agent", exact: true })
      .scrollIntoViewIfNeeded();
    await expect(
      panel.getByRole("button", { name: "Save agent", exact: true }),
    ).toBeInViewport();
  });
}
