import { expect, test, type Locator, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";
import type { LoanData, StageFollowUp } from "../src/loan/types";

const storageKey = "durbash.loan-workspace.v1";

async function workspace(page: Page): Promise<LoanData> {
  return page.evaluate((key) => {
    const value = window.localStorage.getItem(key);
    if (!value) throw new Error("Workspace has not been saved");
    return JSON.parse(value) as LoanData;
  }, storageKey);
}

async function seed(page: Page, value = createSeedData()) {
  await page.addInitScript(
    ({ key, data }) => {
      if (!window.localStorage.getItem(key)) {
        window.localStorage.setItem(key, JSON.stringify(data));
      }
    },
    { key: storageKey, data: value },
  );
  await page.goto("/#crm");
}

async function openProfile(page: Page, name = "Priya Shah") {
  await page.getByRole("tab", { name: /^Contacts/ }).click();
  await page.getByLabel("Search CRM").fill(name);
  await page.getByRole("button", { name, exact: true }).click();
  const profile = page.getByRole("region", {
    name: `${name} profile`,
    exact: true,
  });
  await expect(profile).toBeVisible();
  return profile;
}

async function application(profile: Locator, id: string) {
  await profile.getByRole("tab", { name: "Applications", exact: true }).click();
  await profile
    .getByRole("combobox", { name: "Loan application", exact: true })
    .selectOption(id);
}

async function applicationEditor(profile: Locator) {
  await profile
    .getByRole("button", { name: "Edit application details", exact: true })
    .click();
  return profile.getByRole("form", {
    name: "Loan application details",
    exact: true,
  });
}

async function backToApplications(page: Page, profile: Locator) {
  await profile
    .getByRole("button", { name: "Back to CRM", exact: true })
    .click();
  await page.getByRole("tab", { name: /^Applications/ }).click();
}

test("a name and mobile number can start an application before optional information is known", async ({
  page,
}) => {
  await seed(page);
  const name = "Aarav Minimal Profile";
  await page.getByRole("button", { name: "Add contact", exact: true }).click();
  await page.getByLabel("Full name", { exact: true }).fill(name);
  await page
    .getByLabel("WhatsApp mobile number", { exact: true })
    .fill("9876543221");
  await page
    .getByRole("button", { name: "Save customer", exact: true })
    .click();
  const customer = (await workspace(page)).contacts.find(
    (item) => item.name === name,
  )!;
  expect(customer.phone).toBe("+919876543221");
  expect(customer.consent).toBe("Unknown");
  expect(customer.email).toBeUndefined();

  await page
    .getByRole("button", { name: "New application", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Customer", exact: true })
    .selectOption(customer.id);
  await page
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Home loan");
  await page
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  const created = (await workspace(page)).applications.find(
    (item) => item.contactId === customer.id,
  )!;
  expect(created).toMatchObject({
    product: "Home loan",
    stage: "New enquiry",
    amount: 0,
  });
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("button", { name, exact: true }) });
  await expect(row).toContainText("Not provided");

  await page
    .getByRole("button", { name: "New application", exact: true })
    .click();
  const draft = page.locator(".op-create-form");
  await draft
    .getByRole("combobox", { name: "Customer", exact: true })
    .selectOption(customer.id);
  await draft
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Home loan");
  await draft
    .locator("summary")
    .filter({ hasText: /^Loan details/ })
    .click();
  await draft.getByLabel("Purpose", { exact: true }).fill("Expansion funding");
  await draft
    .locator("summary")
    .filter({ hasText: /^Financial details/ })
    .click();
  await draft.getByLabel("Monthly income (₹)", { exact: true }).fill("80000");
  await draft
    .locator("summary")
    .filter({ hasText: /^Home loan details/ })
    .click();
  await draft
    .getByLabel("Property location", { exact: true })
    .fill("Discarded home enquiry");
  await draft
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Business loan");
  await expect(draft.getByLabel("Purpose", { exact: true })).toHaveValue(
    "Expansion funding",
  );
  await expect(
    draft.getByLabel("Monthly income (₹)", { exact: true }),
  ).toHaveValue("80000");
  await expect(
    draft.getByLabel("Property location", { exact: true }),
  ).toHaveCount(0);
  await draft
    .locator("summary")
    .filter({ hasText: /^Business loan details/ })
    .click();
  await draft.getByLabel("Business type", { exact: true }).fill("Retail");
  await draft
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  const secondApplication = (await workspace(page)).applications.find(
    (item) => item.contactId === customer.id && item.id !== created.id,
  )!;
  expect(secondApplication.details).toMatchObject({
    purpose: "Expansion funding",
    monthlyIncome: 80000,
    businessType: "Retail",
  });
  expect(secondApplication.details?.propertyLocation).toBeUndefined();

  let profile = await openProfile(page, name);
  await profile
    .getByRole("button", { name: "Edit customer details", exact: true })
    .click();
  const customerForm = profile.getByRole("form", {
    name: "Customer details",
    exact: true,
  });
  await customerForm
    .getByLabel("Email", { exact: true })
    .fill("discard@example.com");
  await customerForm
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await application(profile, created.id);
  const editor = await applicationEditor(profile);
  await editor
    .getByLabel("Requested amount (₹)", { exact: true })
    .fill("4500000");
  await editor
    .getByLabel("Property location", { exact: true })
    .fill("Unsaved property");
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.reload();
  profile = await openProfile(page, name);
  await expect(profile).toContainText("Not provided");
  const after = await workspace(page);
  expect(after.contacts.find((item) => item.id === customer.id)).toEqual(
    customer,
  );
  expect(after.applications.find((item) => item.id === created.id)).toEqual(
    created,
  );
});

test("customer information is shared while optional loan and product fields stay separate across applications", async ({
  page,
}) => {
  await seed(page);
  const originalMessages = (await workspace(page)).messages;
  let profile = await openProfile(page);
  await profile
    .getByRole("button", { name: "Edit customer details", exact: true })
    .click();
  const customerForm = profile.getByRole("form", {
    name: "Customer details",
    exact: true,
  });
  await customerForm
    .getByLabel("Email", { exact: true })
    .fill("priya@example.com");
  await customerForm.getByLabel("State", { exact: true }).fill("Maharashtra");
  await customerForm
    .getByLabel("Occupation", { exact: true })
    .fill("Business owner");
  await customerForm
    .getByLabel("Employer or business name", { exact: true })
    .fill("Priya Textiles");
  await customerForm
    .getByRole("button", { name: "Save customer details", exact: true })
    .click();

  await application(profile, "application-1");
  let editor = await applicationEditor(profile);
  await editor.getByLabel("Purpose", { exact: true }).fill("Working capital");
  await editor.getByLabel("Monthly income (₹)", { exact: true }).fill("95000");
  await editor
    .getByLabel("Business type", { exact: true })
    .fill("Textile retail");
  await editor
    .getByLabel("Annual turnover (₹)", { exact: true })
    .fill("7200000");
  await editor
    .getByLabel("Advisor notes", { exact: true })
    .fill("Discuss seasonal inventory funding.");
  await editor
    .getByRole("button", { name: "Save application details", exact: true })
    .click();

  await application(profile, "application-17");
  editor = await applicationEditor(profile);
  await expect(editor.getByLabel("Purpose", { exact: true })).toHaveValue("");
  await expect(
    editor.getByLabel("Monthly income (₹)", { exact: true }),
  ).toHaveValue("");
  await expect(editor.getByLabel("Business type", { exact: true })).toHaveCount(
    0,
  );
  await editor
    .getByLabel("Purpose", { exact: true })
    .fill("First home purchase");
  await editor
    .getByLabel("Property location", { exact: true })
    .fill("Pune, Baner");
  await editor
    .getByLabel("Property value (₹)", { exact: true })
    .fill("9000000");
  await editor.getByLabel("Down payment (₹)", { exact: true }).fill("1500000");
  await editor
    .getByRole("button", { name: "Save application details", exact: true })
    .click();
  await profile.getByRole("tab", { name: "Documents", exact: true }).click();
  await profile
    .getByRole("button", { name: "Edit documents", exact: true })
    .click();
  const documents = profile.getByRole("form", {
    name: "Application documents",
    exact: true,
  });
  await documents
    .getByLabel("Document name", { exact: true })
    .fill("Property valuation");
  await documents
    .getByRole("button", { name: "Add document", exact: true })
    .click();
  await expect(
    documents.getByRole("checkbox", {
      name: "Verified Property valuation",
      exact: true,
    }),
  ).toBeDisabled();
  await documents
    .getByRole("checkbox", { name: "Received Property valuation", exact: true })
    .check();
  await documents
    .getByRole("checkbox", { name: "Verified Property valuation", exact: true })
    .check();
  await documents
    .getByRole("button", { name: "Save documents", exact: true })
    .click();
  await page.reload();

  profile = await openProfile(page);
  await expect(profile).toContainText("priya@example.com");
  await expect(profile).toContainText("Priya Textiles");
  await application(profile, "application-1");
  await expect(profile).toContainText("Working capital");
  await expect(profile).toContainText("Textile retail");
  await expect(profile).not.toContainText("Pune, Baner");
  await application(profile, "application-17");
  await expect(profile).toContainText("First home purchase");
  await expect(profile).toContainText("Pune, Baner");
  await expect(profile).not.toContainText("Textile retail");
  const saved = await workspace(page);
  expect(
    saved.applications.find((item) => item.id === "application-1")!.details,
  ).toMatchObject({
    purpose: "Working capital",
    monthlyIncome: 95000,
    businessType: "Textile retail",
    annualTurnover: 7200000,
  });
  expect(
    saved.applications.find((item) => item.id === "application-17")!.details,
  ).toMatchObject({
    purpose: "First home purchase",
    propertyLocation: "Pune, Baner",
    propertyValue: 9000000,
    downPayment: 1500000,
  });
  expect(
    saved.applications.find((item) => item.id === "application-17")!.documents,
  ).toContainEqual({
    name: "Property valuation",
    received: true,
    verified: true,
  });
  expect(
    saved.applications
      .find((item) => item.id === "application-1")!
      .documents.some((item) => item.name === "Property valuation"),
  ).toBe(false);
  await profile
    .getByRole("tab", { name: "WhatsApp history", exact: true })
    .click();
  const inbound = originalMessages.find(
    (item) => item.contactId === "contact-1" && item.direction === "inbound",
  )!;
  await expect(profile).toContainText(inbound.text);
  expect(saved.messages).toEqual(originalMessages);
});

test("approved applications remain active; closing and reopening require reasons and preserve their history", async ({
  page,
}) => {
  const start = new Date("2026-09-13T10:00:00+05:30");
  await page.clock.install({ time: start });
  await seed(page);
  const originalMessages = (await workspace(page)).messages;
  let profile = await openProfile(page);
  await application(profile, "application-17");
  await profile
    .getByRole("combobox", { name: "Application stage", exact: true })
    .selectOption("Approved");
  await backToApplications(page, profile);
  await page.getByLabel("Search CRM").fill("Priya Shah");
  await page.getByLabel("Filter by loan product").selectOption("Home loan");
  await page.getByRole("tab", { name: /^Active/ }).click();
  const row = page.getByRole("row").filter({
    has: page.getByRole("button", { name: "Priya Shah", exact: true }),
  });
  await expect(row).toContainText("Home loan");
  await expect(
    page.getByLabel("Stage for Priya Shah Home loan", { exact: true }),
  ).toHaveValue("Approved");
  await page.getByRole("button", { name: "Priya Shah", exact: true }).click();
  profile = page.getByRole("region", {
    name: "Priya Shah profile",
    exact: true,
  });
  await application(profile, "application-17");
  await profile
    .getByRole("button", { name: "Close application", exact: true })
    .click();
  let closeForm = profile.getByRole("form", {
    name: "Close application",
    exact: true,
  });
  await closeForm
    .getByRole("combobox", { name: "Closure outcome", exact: true })
    .selectOption("Withdrawn");
  await expect(
    closeForm.getByRole("button", { name: "Close application", exact: true }),
  ).toBeDisabled();
  await expect(closeForm).toBeVisible();
  expect(
    (await workspace(page)).applications.find(
      (item) => item.id === "application-17",
    )!.closure,
  ).toBeUndefined();
  await closeForm
    .getByLabel("Closure reason", { exact: true })
    .fill("Customer has postponed their purchase.");
  await closeForm.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    (await workspace(page)).applications.find(
      (item) => item.id === "application-17",
    )!.closure,
  ).toBeUndefined();
  await profile
    .getByRole("button", { name: "Close application", exact: true })
    .click();
  closeForm = profile.getByRole("form", {
    name: "Close application",
    exact: true,
  });
  await closeForm
    .getByRole("combobox", { name: "Closure outcome", exact: true })
    .selectOption("Withdrawn");
  await closeForm
    .getByLabel("Closure reason", { exact: true })
    .fill("Customer has postponed their purchase.");
  await closeForm
    .getByRole("button", { name: "Close application", exact: true })
    .click();
  await expect(profile).toContainText(
    "Follow-ups are stopped for this application",
  );
  await page.reload();
  await page.getByRole("tab", { name: /^Applications/ }).click();
  await page.getByRole("tab", { name: /^Closed/ }).click();
  await page.getByLabel("Search CRM").fill("Priya Shah");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Withdrawn");
  await expect(row).toContainText("Customer has postponed their purchase.");
  await page.getByRole("tab", { name: "All", exact: true }).click();
  await expect(row).toHaveCount(2);
  await page.getByRole("tab", { name: "Closed", exact: true }).click();
  await page.getByRole("button", { name: "Priya Shah", exact: true }).click();
  profile = page.getByRole("region", {
    name: "Priya Shah profile",
    exact: true,
  });
  await application(profile, "application-17");
  await profile
    .getByRole("button", { name: "Reopen application", exact: true })
    .click();
  const reopenForm = profile.getByRole("form", {
    name: "Reopen application",
    exact: true,
  });
  await reopenForm
    .getByRole("combobox", { name: "Reopen at stage", exact: true })
    .selectOption("Interested");
  await expect(
    reopenForm.getByRole("button", { name: "Reopen application", exact: true }),
  ).toBeDisabled();
  await expect(reopenForm).toBeVisible();
  await reopenForm
    .getByLabel("Reopen reason", { exact: true })
    .fill("Customer is ready to resume the search.");
  await page.clock.setSystemTime(new Date(start.getTime() + 3_600_000));
  await reopenForm
    .getByRole("button", { name: "Reopen application", exact: true })
    .click();
  const reopened = (await workspace(page)).applications.find(
    (item) => item.id === "application-17",
  )!;
  expect(reopened.closure).toBeUndefined();
  expect(reopened.stage).toBe("Interested");
  const freshStageTime = Date.parse(reopened.stageEnteredAt!);
  expect(freshStageTime).toBeGreaterThanOrEqual(start.getTime() + 3_600_000);
  expect(freshStageTime).toBeLessThan(start.getTime() + 3_600_000 + 5000);
  expect(reopened.lifecycleHistory).toMatchObject([
    {
      type: "closed",
      outcome: "Withdrawn",
      reason: "Customer has postponed their purchase.",
    },
    {
      type: "reopened",
      reason: "Customer is ready to resume the search.",
      stage: "Interested",
    },
  ]);
  await backToApplications(page, profile);
  await page.getByRole("tab", { name: /^Active/ }).click();
  await page.getByLabel("Filter by loan product").selectOption("Home loan");
  await expect(row).toContainText("Home loan");
  await page.reload();
  expect(
    (await workspace(page)).applications.find(
      (item) => item.id === "application-17",
    ),
  ).toEqual(reopened);
  expect((await workspace(page)).messages).toEqual(originalMessages);
});

test("closed applications cannot plan follow-ups even when their terminal stage has an enabled sequence", async ({
  page,
}) => {
  const data = createSeedData();
  const configuration: StageFollowUp = {
    enabled: true,
    steps: [
      {
        id: "closed-step",
        templateId: "template-1",
        language: "English",
        delay: 0,
        unit: "hours",
      },
    ],
    sendingWindow: {
      start: "09:00",
      end: "18:00",
      days: [0, 1, 2, 3, 4, 5, 6],
    },
    afterLast: { action: "task", delay: 24, unit: "hours" },
  };
  data.funnels.find((item) => item.product === "Business loan")!.followUps = {
    Disbursed: configuration,
  };
  await seed(page, data);
  await page.goto("/#funnels");
  const card = page.locator("article.ln-manage-funnel-card").filter({
    has: page.getByRole("heading", {
      name: "Business loan journey",
      exact: true,
    }),
  });
  await card
    .getByRole("button", { name: "Follow-ups for Disbursed", exact: true })
    .click();
  const editor = page.getByRole("region", { name: "Stage follow-up editor" });
  await editor
    .getByRole("button", { name: "Preview timing", exact: true })
    .click();
  const preview = page.getByRole("region", {
    name: "Timing preview · Disbursed",
    exact: true,
  });
  await preview
    .getByRole("combobox", { name: "Preview customer", exact: true })
    .selectOption("application-7");
  await preview
    .getByRole("combobox", { name: "Test condition", exact: true })
    .selectOption("silence");
  await expect(preview).toContainText(/application is closed/i);
  await expect(preview.locator(".ln-followup-timeline > li")).toHaveCount(0);
  expect((await workspace(page)).messages).toEqual(data.messages);
  expect((await workspace(page)).tasks).toEqual(data.tasks);
});
