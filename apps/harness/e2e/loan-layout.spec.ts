import { expect, test } from "@playwright/test";

for (const width of [320, 390]) {
  test(`loan workspace contains its layout at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    for (const route of [
      "dashboard",
      "daily-work",
      "inbox",
      "crm",
      "campaigns",
      "funnels",
      "ai-agents",
      "templates",
      "library",
      "ai-insights",
    ]) {
      await page.goto(`/#${route}`);
      await expect(page.locator(".ln-page-header h1")).toBeVisible();
      const bodyWidth = await page.evaluate(
        () => document.documentElement.scrollWidth,
      );
      expect(
        bodyWidth,
        `${route} must scroll tables inside their containers`,
      ).toBeLessThanOrEqual(width);
    }
    await page
      .getByRole("button", { name: "Open navigation", exact: true })
      .click();
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "Campaigns", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Create campaign", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Create a little momentum.",
    });
    await expect(dialog).toBeVisible();
    const dimensions = await dialog.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      content: element.scrollWidth,
    }));
    expect(dimensions.width).toBeLessThanOrEqual(width);
    expect(dimensions.content).toBeLessThanOrEqual(dimensions.width);
    await expect(
      dialog.getByRole("button", { name: "Continue", exact: true }),
    ).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });
}
