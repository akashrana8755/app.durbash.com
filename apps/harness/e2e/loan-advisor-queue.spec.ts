import { expect, test, type Page } from "@playwright/test";
import type { LoanData } from "../src/loan/types";

const storageKey = "durbash.loan-workspace.v1";
async function save(page: Page, data: LoanData) {
  await page.evaluate(
    ({ key, value }) => localStorage.setItem(key, JSON.stringify(value)),
    { key: storageKey, value: data },
  );
  await page.reload();
}

test("shows stage-ready leads, sorts waiting time, filters sentiment, and removes leads that advance or close", async ({
  page,
}, testInfo) => {
  await page.goto("/#daily-work?view=advisor");
  await expect(
    page.getByRole("heading", { name: "Daily work", exact: true }),
  ).toBeVisible();
  const data = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!) as LoanData,
    storageKey,
  );
  const funnel = data.funnels.find((item) => item.product === "Home loan")!;
  funnel.readyForAdvisorStage = "Documents pending";
  data.campaigns.forEach((item) => {
    item.status = "Draft";
  });
  const source = data.campaigns.find((item) => item.product === "Home loan")!;
  const createdAt = new Date().toISOString();
  data.campaigns.push({
    ...source,
    id: "advisor-e2e-campaign",
    name: "Advisor queue test",
    status: "Active",
    funnelId: funnel.id,
    createdAt,
    leads: [
      {
        contactId: "advisor-old",
        applicationId: "advisor-old-lead",
        delivery: "Delivered",
        replied: true,
      },
      {
        contactId: "advisor-new",
        applicationId: "advisor-new-lead",
        delivery: "Delivered",
        replied: true,
      },
    ],
  });
  for (const [suffix, hours] of [
    ["old", 48],
    ["new", 1],
  ] as const) {
    data.contacts.push({
      id: `advisor-${suffix}`,
      name: `Advisor test ${suffix}`,
      phone: suffix === "old" ? "+919000009901" : "+919000009902",
      city: "Mumbai",
      language: "English",
      group: "Test",
      consent: "Opted in",
      owner: "Test advisor",
    });
    data.applications.push({
      id: `advisor-${suffix}-lead`,
      contactId: `advisor-${suffix}`,
      product: "Home loan",
      amount: 1000000,
      lender: "",
      documents: [],
      stage: "Documents pending",
      stageEnteredAt: new Date(Date.now() - hours * 3600000).toISOString(),
    });
  }
  await save(page, data);
  const section = page.getByRole("region", { name: /Ready for advisor/ });
  const rows = section.locator("article");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Advisor test old");
  await expect(section).toContainText("Documents pending");
  await section.screenshot({
    path: testInfo.outputPath("advisor-desktop.png"),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(async () =>
      page
        .locator(".ln-sidebar")
        .evaluate((element) => element.getBoundingClientRect().right),
    )
    .toBeLessThanOrEqual(1);
  await expect(rows).toHaveCount(2);
  expect(
    await rows
      .first()
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
  await section.screenshot({ path: testInfo.outputPath("advisor-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await section.getByRole("combobox", { name: /sort/i }).selectOption("newest");
  await expect(rows.first()).toContainText("Advisor test new");
  await section
    .getByRole("combobox", { name: /sentiment/i })
    .selectOption("POSITIVE");
  await expect(rows).toHaveCount(0);
  await section
    .getByRole("combobox", { name: /sentiment/i })
    .selectOption("UNASSESSED");
  await expect(rows).toHaveCount(2);
  await section
    .getByRole("button", { name: /Open WhatsApp for Advisor test old/ })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Advisor test old conversation" }),
  ).toBeVisible();
  await save(page, {
    ...data,
    applications: data.applications.map((item) =>
      item.id === "advisor-old-lead"
        ? { ...item, stage: "Application submitted" }
        : item,
    ),
  });
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Advisor test new");
  data.applications = data.applications.map((item) =>
    item.id.startsWith("advisor-") ? { ...item, stage: "Closed" } : item,
  );
  await save(page, data);
  await expect(rows).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: /Needs a human reply/ }),
  ).toHaveCount(0);
  await page.getByRole("tab", { name: /Human replies/ }).click();
  await expect(
    page.getByRole("heading", { name: /Needs a human reply/ }),
  ).toBeVisible();
});
