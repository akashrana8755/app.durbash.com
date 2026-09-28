import { expect, test, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";
import type { LoanData } from "../src/loan/types";

const storageKey = "durbash.loan-workspace.v1";

async function seed(page: Page, data = createSeedData()) {
  await page.addInitScript(
    ({ key, value }) => {
      if (!window.localStorage.getItem(key)) {
        window.localStorage.setItem(key, JSON.stringify(value));
      }
    },
    { key: storageKey, value: data },
  );
  await page.goto("/#crm");
}

async function workspace(page: Page): Promise<LoanData> {
  return page.evaluate(
    (key) => JSON.parse(window.localStorage.getItem(key)!) as LoanData,
    storageKey,
  );
}

async function openLeadForm(page: Page, customerId: string) {
  await page.getByRole("button", { name: "New lead", exact: true }).click();
  const form = page.locator(".op-create-form");
  await form
    .getByRole("combobox", { name: "Customer", exact: true })
    .selectOption(customerId);
  return form;
}

test("a CRM lead requires a campaign and appears in that campaign with its own persistent WhatsApp context", async ({
  page,
}) => {
  const initial = createSeedData();
  await seed(page, initial);
  const form = await openLeadForm(page, "contact-3");
  const campaign = form.getByRole("combobox", {
    name: "Campaign",
    exact: true,
  });
  const submit = form.getByRole("button", { name: "Create lead", exact: true });
  await expect(campaign).toHaveValue("");
  await expect(campaign).toHaveAttribute("required", "");
  await submit.click();
  await expect(form).toBeVisible();
  expect((await workspace(page)).applications).toEqual(initial.applications);
  await expect(
    campaign.getByRole("option", { name: /Your next journey/ }),
  ).toHaveCount(0);
  await campaign.selectOption("campaign-1");
  await expect(
    form.getByRole("textbox", { name: "Loan product", exact: true }),
  ).toHaveValue("Business loan");
  await expect(
    form.getByRole("textbox", { name: "Loan product", exact: true }),
  ).toHaveAttribute("readonly", "");
  await expect(
    form.getByRole("textbox", { name: "Sales funnel", exact: true }),
  ).toHaveValue("Business loan journey");
  await form
    .getByLabel("Requested amount (₹)", { exact: true })
    .fill("1400000");
  await submit.click();
  await expect(
    page.getByRole("status").filter({
      hasText: "New lead added to Business growth · September",
    }),
  ).toBeVisible();
  const saved = await workspace(page);
  const created = saved.applications.find(
    (lead) => !initial.applications.some((existing) => existing.id === lead.id),
  )!;
  expect(created).toMatchObject({
    contactId: "contact-3",
    product: "Business loan",
    stage: "New enquiry",
    amount: 1400000,
  });
  expect(
    saved.campaigns.find((item) => item.id === "campaign-1")!.leads,
  ).toContainEqual({
    contactId: "contact-3",
    applicationId: created.id,
    delivery: "Pending",
    replied: false,
  });
  expect(
    saved.campaigns.filter((item) =>
      item.leads.some((lead) => lead.applicationId === created.id),
    ),
  ).toHaveLength(1);
  expect(saved.contacts).toEqual(initial.contacts);
  expect(saved.messages).toEqual(initial.messages);
  expect(saved.tasks).toEqual(initial.tasks);
  expect(saved.applications.filter((lead) => lead.id !== created.id)).toEqual(
    initial.applications,
  );

  await page.reload();
  await page.getByRole("tab", { name: /^Leads/ }).click();
  await page.getByLabel("Search CRM").fill("Ananya Rao");
  await page.getByLabel("Filter by campaign").selectOption("campaign-1");
  const row = page.getByRole("row").filter({
    has: page.getByRole("button", { name: "Ananya Rao", exact: true }),
  });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Business growth · September");
  await row
    .getByRole("button", { name: "Open Ananya Rao lead", exact: true })
    .click();
  let conversation = page.getByRole("dialog", {
    name: "Ananya Rao conversation",
  });
  await expect(conversation.getByLabel("Active lead")).toHaveValue(created.id);
  await expect(conversation).toContainText("Business growth · September");
  await conversation
    .getByRole("button", { name: "Close conversation", exact: true })
    .click();

  await page.goto("/#campaigns");
  await page
    .getByRole("button", {
      name: "View campaign Business growth · September",
      exact: true,
    })
    .click();
  await page
    .getByLabel("Search campaign leads", { exact: true })
    .fill("Ananya Rao");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
  await expect(page.getByRole("table")).toContainText("Pending");
  await page
    .getByRole("button", {
      name: "Open WhatsApp conversation with Ananya Rao",
      exact: true,
    })
    .click();
  conversation = page.getByRole("dialog", { name: "Ananya Rao conversation" });
  await expect(conversation.getByLabel("Active lead")).toHaveValue(created.id);
  const after = await workspace(page);
  expect(after.applications.find((lead) => lead.id === created.id)).toEqual(
    created,
  );
  expect(after.messages).toEqual(initial.messages);
});

test("the same customer cannot create a duplicate lead in the same campaign", async ({
  page,
}) => {
  const initial = createSeedData();
  await seed(page, initial);
  const form = await openLeadForm(page, "contact-1");
  await form
    .getByRole("combobox", { name: "Campaign", exact: true })
    .selectOption("campaign-1");
  await form.getByRole("button", { name: "Create lead", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText(/already.*campaign/i);
  await expect(form).toBeVisible();
  expect(await workspace(page)).toEqual(initial);
});

test("a workspace without available campaigns directs lead creation to campaigns", async ({
  page,
}) => {
  const initial = createSeedData();
  initial.campaigns = initial.campaigns.filter(
    (campaign) => campaign.status === "Completed",
  );
  await seed(page, initial);
  const form = await openLeadForm(page, "contact-1");
  await expect(
    form.getByRole("button", { name: "Create lead", exact: true }),
  ).toBeDisabled();
  await expect(form).toContainText("Create a campaign before adding a lead.");
  await expect(
    form
      .getByRole("combobox", { name: "Campaign", exact: true })
      .getByRole("option"),
  ).toHaveCount(1);
  await form
    .getByRole("button", { name: "Go to campaigns", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Campaigns", exact: true }),
  ).toBeVisible();
  expect(await workspace(page)).toEqual(initial);
});

for (const width of [320, 1440]) {
  test(`new lead form fits the viewport at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 960 });
    await seed(page);
    const form = await openLeadForm(page, "contact-3");
    await form
      .getByRole("combobox", { name: "Campaign", exact: true })
      .selectOption("campaign-1");
    await expect(
      form.getByRole("textbox", { name: "Loan product", exact: true }),
    ).toHaveValue("Business loan");
    await expect(
      form.getByRole("textbox", { name: "Sales funnel", exact: true }),
    ).toHaveValue("Business loan journey");
    for (const section of [
      "Loan details",
      "Financial details",
      "Business loan details",
    ]) {
      await form
        .locator("summary")
        .filter({ hasText: new RegExp(`^${section}`) })
        .click();
    }
    await form.getByLabel("Purpose", { exact: true }).fill("Working capital");
    await form.getByLabel("Monthly income (₹)", { exact: true }).fill("85000");
    await form.getByLabel("Business type", { exact: true }).fill("Retail");
    for (const control of await form
      .locator("input, select, textarea, summary")
      .all()) {
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: testInfo.outputPath(`new-lead-${width}.png`),
      fullPage: true,
    });
  });
}
