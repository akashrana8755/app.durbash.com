import { expect, test } from "@playwright/test";

test("customer replies and internal notes keep separate drafts and persist independently", async ({
  page,
}) => {
  await page.goto("/#inbox");
  await page
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Internal note", exact: true })
    .fill("Private advisor context");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("");
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Hello, I can help with your application.");
  await page
    .getByRole("button", { name: "Save demo reply", exact: true })
    .click();
  await expect(page.locator(".ln-message-outbound").last()).toContainText(
    "Hello, I can help with your application.",
  );
  await page
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Internal note", exact: true }),
  ).toHaveValue("Private advisor context");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await page.reload();
  await expect(page.locator(".ln-chat-note")).toContainText(
    "Private advisor context",
  );
  await expect(
    page
      .locator(".ln-message-outbound")
      .filter({ hasText: "Private advisor context" }),
  ).toHaveCount(0);
});

test("closed reply windows require approved templates and opted-out customers cannot receive demo replies", async ({
  page,
}) => {
  await page.goto("/#inbox");
  await page.getByLabel("Search conversations", { exact: true }).fill("Vikram");
  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Vikram Sethi" })
    .click();
  await expect(
    page.getByText("Reply window closed · template required", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Save demo reply", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("combobox", { name: "Approved template", exact: true })
    .selectOption("template-1");
  await expect(page.locator(".ln-template-preview")).toContainText("Vikram");
  await expect(page.locator(".ln-template-preview")).not.toContainText("{{");
  await page
    .getByRole("button", { name: "Save demo reply", exact: true })
    .click();
  await expect(page.locator(".ln-message-outbound").last()).toContainText(
    "Template",
  );
  await page.getByLabel("Search conversations", { exact: true }).fill("Sameer");
  await page
    .locator(".ln-inbox-contact")
    .filter({ hasText: "Sameer Kulkarni" })
    .click();
  await expect(
    page.getByText("This customer opted out. Outbound messaging is disabled."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save demo reply", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Internal note", exact: true })
    .fill("Respect opt-out; internal note only.");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(page.locator(".ln-chat-note")).toContainText("Respect opt-out");
  await expect(page.locator(".ln-message-outbound")).toHaveCount(0);
});

test("the reply window is checked at submit even between timer updates", async ({
  page,
}) => {
  const start = new Date("2026-09-13T09:00:00+05:30");
  await page.clock.install({ time: start });
  await page.goto("/#inbox");
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Expired-window freeform reply");
  await page.clock.setSystemTime(
    new Date(start.getTime() + 23 * 60 * 60 * 1000),
  );
  await page
    .getByRole("button", { name: "Save demo reply", exact: true })
    .click();
  await expect(
    page.getByRole("combobox", { name: "Approved template", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator(".ln-message-outbound")
      .filter({ hasText: "Expired-window freeform reply" }),
  ).toHaveCount(0);
});
