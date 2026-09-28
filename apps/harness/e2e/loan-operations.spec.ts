import { expect, test, type Page } from "@playwright/test";

const customerName = "Aarav Operations Test";
const customerPhone = "+91 98765 43210";

async function navigate(page: Page, name: string) {
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: new RegExp(`^${name}(?:\\s|$)`) })
    .click();
}

async function addCustomer(page: Page) {
  await navigate(page, "CRM");
  await page.getByRole("button", { name: "Add contact", exact: true }).click();
  await page.getByLabel("Full name", { exact: true }).fill(customerName);
  await page.getByLabel("WhatsApp mobile number").fill(customerPhone);
  await expect(
    page.getByRole("combobox", { name: /^WhatsApp consent/ }),
  ).toHaveValue("Unknown");
  await page.getByLabel("City", { exact: true }).fill("Pune");
  await page
    .getByLabel("Customer group", { exact: true })
    .fill("Operations test group");
  await page
    .getByRole("button", { name: "Save customer", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: `${customerName} was added` }),
  ).toBeVisible();
}

async function addLead(page: Page, campaignId: string, amount: string) {
  await page.getByRole("button", { name: "New lead", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Customer", exact: true })
    .selectOption({ label: `${customerName} · +919876543210` });
  await page
    .getByRole("combobox", { name: "Campaign", exact: true })
    .selectOption(campaignId);
  await page.getByLabel("Requested amount (₹)", { exact: true }).fill(amount);
  await page.getByRole("button", { name: "Create lead", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "New lead added" }),
  ).toBeVisible();
}

test("all loan workspace navigation pages render without runtime errors", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  const pages = [
    ["Dashboard", "Dashboard"],
    ["Daily work", "Daily work"],
    ["Inbox", "Inbox"],
    ["CRM", "CRM"],
    ["Campaigns", "Campaigns"],
    ["Funnels", "Funnels"],
    ["AI Agents", "AI Agents"],
    ["Templates", "Message templates"],
    ["Library", "Document library"],
  ] as const;
  for (const [name, heading] of pages) {
    await navigate(page, name);
    await expect(
      page.getByRole("heading", { level: 1, name: heading, exact: true }),
    ).toBeVisible();
    await expect(page).toHaveTitle(`${name} · Durbash`);
    await expect(
      page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: new RegExp(`^${name}(?:\\s|$)`) }),
    ).toHaveAttribute("aria-current", "page");
  }
  expect(errors).toEqual([]);
});

test("daily task completion and reopening survive reloads", async ({
  page,
}) => {
  await page.goto("/#daily-work?view=tasks");
  const completeButton = page
    .getByRole("button", { name: /^Complete / })
    .first();
  const completeName = await completeButton.getAttribute("aria-label");
  expect(completeName).toBeTruthy();
  const reopenName = completeName!.replace(/^Complete /, "Reopen ");
  await completeButton.click();
  await expect(
    page.getByRole("button", { name: completeName!, exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("combobox", { name: "Task completion status" })
    .selectOption("completed");
  await expect(
    page.getByRole("button", { name: reopenName, exact: true }),
  ).toBeVisible();
  await page.reload();
  await page
    .getByRole("combobox", { name: "Task completion status" })
    .selectOption("completed");
  await page.getByRole("button", { name: reopenName, exact: true }).click();
  await expect(
    page.getByRole("button", { name: reopenName, exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("combobox", { name: "Task completion status" }),
  ).toHaveValue("open");
  await expect(
    page.getByRole("button", { name: completeName!, exact: true }),
  ).toBeVisible();
});

test("CRM saves unknown consent and prevents duplicate mobile numbers", async ({
  page,
}) => {
  await page.goto("/");
  await addCustomer(page);
  const customerRow = page.getByRole("row").filter({
    has: page.getByRole("button", { name: customerName, exact: true }),
  });
  await expect(customerRow).toContainText("Unknown");
  await expect(customerRow).toContainText("0 leads");
  await page.reload();
  await expect(customerRow).toContainText("Unknown");
  await page.getByRole("button", { name: "Add contact", exact: true }).click();
  await page
    .getByLabel("Full name", { exact: true })
    .fill("Duplicate Operations Test");
  await page.getByLabel("WhatsApp mobile number").fill("9876543210");
  await page
    .getByRole("button", { name: "Save customer", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "A contact with this mobile number already exists",
  );
  await expect(
    page.getByRole("button", { name: customerName, exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", {
      name: "Duplicate Operations Test",
      exact: true,
    }),
  ).toHaveCount(0);
});

test("one CRM customer supports multiple campaign leads with persistent stages and owner", async ({
  page,
}) => {
  await page.goto("/");
  await addCustomer(page);
  await addLead(page, "campaign-1", "500000");
  await addLead(page, "campaign-2", "2500000");
  await page.getByLabel("Search CRM").fill(customerName);
  await expect(
    page.getByRole("row").filter({
      has: page.getByRole("button", { name: customerName, exact: true }),
    }),
  ).toHaveCount(2);
  await expect(page.getByText("₹5,00,000", { exact: true })).toBeVisible();
  await expect(page.getByText("₹25,00,000", { exact: true })).toBeVisible();
  const businessStage = page.getByLabel(
    `Stage for ${customerName} Business loan`,
    { exact: true },
  );
  const homeStage = page.getByLabel(`Stage for ${customerName} Home loan`, {
    exact: true,
  });
  await businessStage.selectOption("Documents pending");
  await expect(homeStage).toHaveValue("New enquiry");
  await page
    .getByLabel(`Owner for ${customerName} Business loan`, { exact: true })
    .selectOption("Neha Sharma");
  await expect(
    page.getByLabel(`Owner for ${customerName} Home loan`, { exact: true }),
  ).toHaveValue("Neha Sharma");
  await page.reload();
  await page.getByRole("tab", { name: /^Leads/ }).click();
  await page.getByLabel("Search CRM").fill(customerName);
  await expect(businessStage).toHaveValue("Documents pending");
  await expect(homeStage).toHaveValue("New enquiry");
  await expect(
    page.getByLabel(`Owner for ${customerName} Business loan`, { exact: true }),
  ).toHaveValue("Neha Sharma");
  await page.getByLabel("Filter by loan product").selectOption("Business loan");
  await expect(
    page.getByRole("row").filter({
      has: page.getByRole("button", { name: customerName, exact: true }),
    }),
  ).toHaveCount(1);
  await page.getByLabel("Filter by loan product").selectOption("All products");
  await page.getByRole("tab", { name: /^Contacts/ }).click();
  const customerRow = page.getByRole("row").filter({
    has: page.getByRole("button", { name: customerName, exact: true }),
  });
  await expect(customerRow).toHaveCount(1);
  await expect(customerRow).toContainText("2 leads");
  await expect(customerRow).toContainText("Business loan");
  await expect(customerRow).toContainText("Home loan");
});

test("opening a customer’s second lead preserves its context in WhatsApp", async ({
  page,
}) => {
  await page.goto("/#crm");
  await page.getByRole("tab", { name: /^Leads/ }).click();
  await page.getByLabel("Search CRM").fill("Priya Shah");
  await page.getByLabel("Filter by loan product").selectOption("Home loan");
  await page
    .getByRole("button", { name: "Open Priya Shah lead", exact: true })
    .click();
  const conversation = page.getByRole("dialog", {
    name: "Priya Shah conversation",
  });
  await expect(conversation).toBeVisible();
  await expect(conversation.getByLabel("Active lead")).toHaveValue(
    "application-17",
  );
  await expect(
    conversation.getByText("₹75,00,000", { exact: true }),
  ).toBeVisible();
});
