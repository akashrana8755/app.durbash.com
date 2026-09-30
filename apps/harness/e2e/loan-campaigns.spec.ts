import { expect, test, type Page } from "@playwright/test";
import type { LoanData } from "../src/loan/types";

async function workspace(page: Page): Promise<LoanData> {
  return page.evaluate(
    () =>
      JSON.parse(
        window.localStorage.getItem("durbash.loan-workspace.v1")!,
      ) as LoanData,
  );
}

async function startDraft(page: Page, name: string) {
  await page
    .getByRole("button", { name: "Create campaign", exact: true })
    .click();
  const wizard = page.getByRole("dialog", {
    name: "Create a little momentum.",
  });
  await wizard.getByLabel("Campaign name", { exact: true }).fill(name);
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  return wizard;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/#campaigns");
  await expect(
    page.getByRole("heading", { name: "Campaigns", exact: true }),
  ).toBeVisible();
});

test("a filtered campaign lead opens WhatsApp context and retains filters when closed", async ({
  page,
}) => {
  await page
    .getByRole("button", {
      name: "View campaign Business growth · September",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Business growth · September",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByLabel("Filter leads by stage")
    .selectOption("Documents pending");
  await page.getByLabel("Search campaign leads", { exact: true }).fill("Priya");
  await page.getByLabel("Filter leads by owner").selectOption("Neha Sharma");
  await page.getByLabel("Filter leads by reply").selectOption("Replied");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
  await page
    .getByRole("button", { name: "Open WhatsApp conversation with Priya Shah" })
    .click();

  const conversation = page.getByRole("dialog", {
    name: "Priya Shah conversation",
  });
  await expect(conversation).toBeVisible();
  await expect(
    conversation.getByRole("heading", { name: "Priya Shah", exact: true }),
  ).toBeVisible();
  await expect(
    conversation.getByText("WhatsApp", { exact: true }),
  ).toBeVisible();
  await expect(conversation.getByLabel("Active lead")).toBeVisible();
  await expect(
    conversation.getByRole("heading", { name: /Leads/ }),
  ).toBeVisible();
  await conversation
    .getByRole("button", { name: "Close conversation" })
    .click();

  await expect(conversation).not.toBeVisible();
  await expect(
    page.getByLabel("Search campaign leads", { exact: true }),
  ).toHaveValue("Priya");
  await expect(page.getByLabel("Filter leads by stage")).toHaveValue(
    "Documents pending",
  );
  await expect(page.getByLabel("Filter leads by owner")).toHaveValue(
    "Neha Sharma",
  );
  await expect(page.getByLabel("Filter leads by reply")).toHaveValue("Replied");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
});

test("creates a complete group campaign draft and restores it after reload", async ({
  page,
}) => {
  const before = await workspace(page);
  const name = "Home loan follow-up test";
  const wizard = await startDraft(page, name);
  await wizard
    .getByRole("combobox", { name: "Customer group", exact: true })
    .selectOption("Home enquiries");
  await expect(
    wizard.getByText("eligible customers", { exact: false }),
  ).toContainText("4");
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await wizard
    .getByRole("combobox", { name: "AI agent", exact: true })
    .selectOption("agent-1");
  await wizard
    .getByRole("combobox", { name: "Human owner", exact: true })
    .selectOption("Arjun Mehta");
  await wizard
    .getByRole("combobox", { name: "Sales funnel", exact: true })
    .selectOption("funnel-1");
  await wizard
    .getByRole("checkbox", { name: /Home loan advisor guide\.pdf/ })
    .check();
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await wizard
    .getByRole("combobox", { name: "Template language", exact: true })
    .selectOption("English");
  await wizard
    .getByRole("combobox", { name: "Message template", exact: true })
    .selectOption("template-3");
  await expect(wizard.locator(".ln-template-bubble")).toContainText("Ananya");
  await expect(wizard.locator(".ln-template-bubble")).toContainText(
    "home loan",
  );
  await expect(wizard.locator(".ln-template-bubble")).not.toContainText("{{");
  await wizard
    .getByRole("combobox", { name: "Schedule", exact: true })
    .selectOption("scheduled");
  const schedule = new Date(Date.now() + 48 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16);
  await wizard
    .getByLabel("Date and time · India Standard Time (UTC+05:30)", {
      exact: true,
    })
    .fill(schedule);
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    wizard.getByRole("heading", { name: "Ready for a final look?" }),
  ).toBeVisible();
  await expect(
    wizard.getByText("4 opted-in customers", { exact: true }),
  ).toBeVisible();
  await expect(wizard.getByText("1 selected", { exact: true })).toBeVisible();
  await wizard
    .getByRole("button", { name: "Save campaign draft", exact: true })
    .click();

  const saved = await workspace(page);
  const created = saved.campaigns.find((campaign) => campaign.name === name)!;
  expect(created.leads).toHaveLength(4);
  for (const lead of created.leads) {
    expect(lead).toMatchObject({ delivery: "Pending", replied: false });
    expect(
      before.applications.some(
        (application) => application.id === lead.applicationId,
      ),
    ).toBe(false);
    expect(
      saved.applications.find(
        (application) => application.id === lead.applicationId,
      ),
    ).toMatchObject({
      contactId: lead.contactId,
      product: "Home loan",
      stage: "New enquiry",
    });
  }
  expect(
    saved.applications.filter((application) =>
      before.applications.some((existing) => existing.id === application.id),
    ),
  ).toEqual(before.applications);
  expect(saved.messages).toEqual(before.messages);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /no WhatsApp messages were sent/i }),
  ).toBeVisible();
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(5);
  await expect(page.getByLabel("Campaign configuration")).toContainText(
    "Arjun Mehta",
  );
  await expect(page.getByLabel("Campaign configuration")).toContainText(
    "Welcome to Durbash",
  );
  await page.reload();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "All campaigns", exact: true })
    .click();
  await page
    .getByRole("button", { name: `View campaign ${name}`, exact: true })
    .click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(5);
  await expect(
    page
      .getByLabel("Campaign configuration")
      .getByRole("link", { name: /^Open shared document / }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("link", {
      name: "Open shared document Home loan advisor guide.pdf",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText("Draft", { exact: true })).toBeVisible();
});

test("CSV imports exclude duplicates, invalid numbers and absent or withdrawn consent", async ({
  page,
}) => {
  const before = await workspace(page);
  const wizard = await startDraft(page, "Verified imported audience");
  await wizard.getByRole("button", { name: /Import customers/ }).click();
  await wizard.getByLabel("Upload customer CSV").setInputFiles({
    name: "loan-enquiries.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      [
        "name,phone,consent,city,language",
        "Ayesha Test,9876543210,yes,Pune,English",
        "Duplicate Ayesha,+91 98765 43210,yes,Pune,English",
        "Unknown consent,9876543211,,Mumbai,English",
        "Invalid number,12345,yes,Delhi,Hindi",
        "Sameer Kulkarni,+919000000016,yes,Pune,Marathi",
        "Priya Shah,+919000000001,yes,Mumbai,Hindi",
      ].join("\n"),
    ),
  });
  await expect(wizard.getByRole("status")).toContainText(
    "2 eligible of 6 rows",
  );
  await expect(wizard.getByRole("status")).toContainText(
    "1 new contacts · 1 matched in CRM",
  );
  await expect(wizard.getByRole("status")).toContainText(
    "1 duplicates · 1 invalid · 2 excluded by consent",
  );
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    wizard.getByText("2 opted-in customers", { exact: true }),
  ).toBeVisible();
  await wizard
    .getByRole("button", { name: "Save campaign draft", exact: true })
    .click();

  await expect(
    page.getByRole("heading", {
      name: "Verified imported audience",
      exact: true,
    }),
  ).toBeVisible();
  const table = page.getByRole("table");
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table.getByText("Ayesha Test", { exact: true })).toBeVisible();
  await expect(table.getByText("Priya Shah", { exact: true })).toBeVisible();
  await expect(
    table.getByText("Sameer Kulkarni", { exact: true }),
  ).not.toBeVisible();
  await expect(
    table.getByText("Unknown consent", { exact: true }),
  ).not.toBeVisible();
  const saved = await workspace(page);
  const importedCampaign = saved.campaigns.find(
    (campaign) => campaign.name === "Verified imported audience",
  )!;
  const priyaLead = importedCampaign.leads.find(
    (lead) => lead.contactId === "contact-1",
  )!;
  expect(priyaLead.applicationId).toBeTruthy();
  expect(
    before.applications.some(
      (application) => application.id === priyaLead.applicationId,
    ),
  ).toBe(false);
  expect(
    saved.applications.find(
      (application) => application.id === "application-17",
    ),
  ).toEqual(
    before.applications.find(
      (application) => application.id === "application-17",
    ),
  );
  await table
    .getByRole("button", { name: "Open WhatsApp conversation with Priya Shah" })
    .click();
  await expect(
    page
      .getByRole("dialog", { name: "Priya Shah conversation" })
      .getByLabel("Active lead"),
  ).toHaveValue(priyaLead.applicationId!);
});
