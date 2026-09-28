import { expect, test, type Page } from "@playwright/test";
import { applicationStages, type LoanData } from "../src/loan/types";

const storageKey = "durbash.loan-workspace.v1";

async function workspace(page: Page): Promise<LoanData> {
  return page.evaluate((key) => {
    const value = window.localStorage.getItem(key);
    if (!value) throw new Error("Workspace has not been saved");
    return JSON.parse(value) as LoanData;
  }, storageKey);
}

async function setWorkspace(page: Page, data: LoanData) {
  await page.evaluate(
    ({ key, value }) => window.localStorage.setItem(key, JSON.stringify(value)),
    { key: storageKey, value: data },
  );
  await page.reload();
}

async function createForm(page: Page) {
  await page
    .getByRole("button", { name: "Create funnel", exact: true })
    .click();
  return page.getByRole("form", { name: "Create funnel", exact: true });
}

test.beforeEach(async ({ page }) => {
  await page.goto("/#funnels");
  await expect(
    page.getByRole("heading", { name: "Funnels", exact: true }),
  ).toBeVisible();
});

test("marks one advisor stage, persists it, and clears the marker when that stage is removed", async ({
  page,
}) => {
  const form = await createForm(page);
  await form
    .getByRole("textbox", { name: "Funnel name", exact: true })
    .fill("Advisor handover test");
  const ready = form.getByRole("group", {
    name: "Ready for advisor",
    exact: true,
  });
  await expect(
    ready.getByRole("checkbox", { name: "Mark Closed as ready for advisor" }),
  ).toHaveCount(0);
  await expect(
    ready.getByRole("checkbox", {
      name: "Mark Disbursed as ready for advisor",
    }),
  ).toHaveCount(0);
  await ready
    .getByRole("checkbox", {
      name: "Mark Documents pending as ready for advisor",
      exact: true,
    })
    .check();
  await ready
    .getByRole("checkbox", {
      name: "Mark Under review as ready for advisor",
      exact: true,
    })
    .check();
  await expect(
    ready.getByRole("checkbox", {
      name: "Mark Documents pending as ready for advisor",
      exact: true,
    }),
  ).not.toBeChecked();
  await form
    .getByRole("button", { name: "Create funnel", exact: true })
    .click();
  let saved = (await workspace(page)).funnels.find(
    (funnel) => funnel.name === "Advisor handover test",
  )!;
  expect(saved.readyForAdvisorStage).toBe("Under review");
  await page.reload();
  const card = page.locator("article").filter({
    has: page.getByRole("heading", {
      name: "Advisor handover test",
      exact: true,
    }),
  });
  await expect(
    card.getByText("Ready for advisor", { exact: true }),
  ).toBeVisible();
  await card.getByRole("button", { name: "Edit stages", exact: true }).click();
  const editor = page.getByRole("form", { name: "Edit funnel", exact: true });
  const current = await workspace(page);
  const unused = saved.stages.find(
    (stage) =>
      !["Closed", "Disbursed"].includes(stage) &&
      !current.applications.some(
        (lead) => lead.product === saved.product && lead.stage === stage,
      ),
  )!;
  await editor
    .getByRole("group", { name: "Ready for advisor", exact: true })
    .getByRole("checkbox", {
      name: `Mark ${unused} as ready for advisor`,
      exact: true,
    })
    .check();
  await editor.getByRole("checkbox", { name: unused, exact: true }).uncheck();
  await editor
    .getByRole("button", { name: "Save funnel", exact: true })
    .click();
  saved = (await workspace(page)).funnels.find(
    (funnel) => funnel.id === saved.id,
  )!;
  expect(saved.readyForAdvisorStage).toBeUndefined();
});

test("creates a separate funnel with chosen stage order, persists it, and uses it in a campaign", async ({
  page,
}) => {
  const before = await workspace(page);
  const name = "Business loan · Repeat customers";
  const form = await createForm(page);
  await form
    .getByRole("textbox", { name: "Funnel name", exact: true })
    .fill(name);
  await form
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Business loan");
  for (const stage of applicationStages.slice(3)) {
    await form.getByRole("checkbox", { name: stage, exact: true }).uncheck();
  }
  await form
    .getByRole("button", {
      name: "Move Documents pending earlier",
      exact: true,
    })
    .click();
  await form
    .getByRole("button", { name: "Create funnel", exact: true })
    .click();
  await expect(form).not.toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Filter by loan product", exact: true }),
  ).toHaveValue("Business loan");
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const saved = await workspace(page);
  expect(saved.funnels.slice(0, before.funnels.length)).toEqual(before.funnels);
  expect(saved.funnels).toHaveLength(before.funnels.length + 1);
  const created = saved.funnels.find((funnel) => funnel.name === name)!;
  expect(created.stages).toEqual([
    "New enquiry",
    "Documents pending",
    "Interested",
  ]);
  expect(created.followUps).toEqual({});
  await page.reload();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  expect(
    (await workspace(page)).funnels.find((funnel) => funnel.id === created.id),
  ).toEqual(created);

  await page.goto("/#campaigns");
  await page
    .getByRole("button", { name: "Create campaign", exact: true })
    .click();
  const wizard = page.getByRole("dialog", {
    name: "Create a little momentum.",
  });
  await wizard
    .getByLabel("Campaign name", { exact: true })
    .fill("Repeat customer campaign");
  await wizard
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Business loan");
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await wizard
    .getByRole("combobox", { name: "Customer group", exact: true })
    .selectOption("Business enquiries");
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  const funnelSelect = wizard.getByRole("combobox", {
    name: "Sales funnel",
    exact: true,
  });
  await expect(
    funnelSelect.getByRole("option", { name, exact: true }),
  ).toHaveCount(1);
  await expect(
    funnelSelect.getByRole("option", {
      name: "Business loan journey",
      exact: true,
    }),
  ).toHaveCount(1);
  await funnelSelect.selectOption(created.id);
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(wizard.getByText(name, { exact: true })).toBeVisible();
  await wizard
    .getByRole("button", { name: "Save campaign draft", exact: true })
    .click();
  const withCampaign = await workspace(page);
  const createdCampaign = withCampaign.campaigns.find(
    (campaign) => campaign.name === "Repeat customer campaign",
  )!;
  expect(createdCampaign.funnelId).toBe(created.id);
  const priyaLead = createdCampaign.leads.find(
    (lead) => lead.contactId === "contact-1",
  )!;
  expect(priyaLead.applicationId).not.toBe("application-1");
  expect(
    before.applications.some(
      (application) => application.id === priyaLead.applicationId,
    ),
  ).toBe(false);
  expect(
    withCampaign.applications.find(
      (application) => application.id === "application-1",
    ),
  ).toEqual(
    before.applications.find(
      (application) => application.id === "application-1",
    ),
  );
  expect(
    withCampaign.campaigns.filter((campaign) =>
      campaign.leads.some(
        (lead) => lead.applicationId === priyaLead.applicationId,
      ),
    ),
  ).toHaveLength(1);
  await page
    .getByRole("button", {
      name: "Open WhatsApp conversation with Priya Shah",
      exact: true,
    })
    .click();
  const conversation = page.getByRole("dialog", {
    name: "Priya Shah conversation",
  });
  await expect(conversation.getByLabel("Active lead")).toHaveValue(
    priyaLead.applicationId!,
  );
  await expect(conversation).toContainText(name);
  await expect(
    conversation.locator(".ln-application-followups"),
  ).not.toContainText("linked to multiple campaign funnels");
});

test("rejects blank or duplicate names and empty stages, and cancelling leaves saved funnels unchanged", async ({
  page,
}) => {
  const before = await workspace(page);
  const form = await createForm(page);
  const submit = form.getByRole("button", {
    name: "Create funnel",
    exact: true,
  });
  const name = form.getByRole("textbox", { name: "Funnel name", exact: true });
  await expect(submit).toBeDisabled();
  await name.fill("  HOME LOAN JOURNEY  ");
  await expect(form.getByRole("alert")).toContainText("already exists");
  await expect(submit).toBeDisabled();
  await name.fill("Unused funnel draft");
  await expect(submit).toBeEnabled();
  for (const stage of applicationStages) {
    await form.getByRole("checkbox", { name: stage, exact: true }).uncheck();
  }
  await expect(submit).toBeDisabled();
  await expect(
    form.getByText("Select at least one stage.", { exact: true }),
  ).toBeVisible();
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(form).not.toBeVisible();
  await page.reload();
  expect(await workspace(page)).toEqual(before);
});

test("conversation follow-ups use the linked custom funnel and do not guess when assignments conflict", async ({
  page,
}) => {
  const data = await workspace(page);
  const original = data.funnels.find(
    (funnel) => funnel.product === "Business loan",
  )!;
  const customId = "custom-business-funnel";
  data.funnels.push({
    ...original,
    id: customId,
    name: "Business follow-up alternative",
    followUps: {
      "Documents pending": {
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
      },
    },
  });
  for (const campaign of data.campaigns) {
    if (campaign.leads.some((lead) => lead.applicationId === "application-1")) {
      campaign.funnelId = customId;
    }
  }
  await setWorkspace(page, data);
  await page.goto("/#inbox");
  await page.getByLabel("Search conversations", { exact: true }).fill("Priya");
  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Priya Shah" })
    .click();
  const summary = page.locator(".ln-application-followups");
  await expect(summary).toContainText("2 messages configured");
  await expect(summary).not.toContainText("Follow-ups are off");

  const linkedCampaign = data.campaigns.find((campaign) =>
    campaign.leads.some((lead) => lead.applicationId === "application-1"),
  )!;
  data.campaigns.push({
    ...linkedCampaign,
    id: "conflicting-campaign",
    funnelId: original.id,
  });
  await setWorkspace(page, data);
  await expect(summary).toContainText("linked to multiple campaign funnels");
  await expect(summary).not.toContainText("messages configured");
  data.campaigns = data.campaigns.map((campaign) => ({
    ...campaign,
    leads: campaign.leads.filter(
      (lead) => lead.applicationId !== "application-1",
    ),
  }));
  await setWorkspace(page, data);
  await expect(summary).toContainText(
    "No campaign funnel is assigned to this lead",
  );
});
