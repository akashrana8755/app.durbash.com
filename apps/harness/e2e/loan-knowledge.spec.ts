import { expect, test } from "@playwright/test";

for (const tokenKey of [
  "durbash.knowledge.token",
  "durbash.loan-access-token",
]) {
  test(`demo knowledge does not use a persisted ${tokenKey} credential`, async ({
    page,
  }) => {
    await page.addInitScript((key) => {
      sessionStorage.removeItem("durbash.loan-access-token");
      sessionStorage.removeItem("durbash.knowledge.token");
      sessionStorage.setItem(key, "stale-unrelated-session");
    }, tokenKey);
    const requests: string[] = [];
    await page.route("**/api/v1/knowledge/**", async (route) => {
      requests.push(route.request().url());
      await route.abort();
    });
    await page.goto("/#database");
    await expect(
      page.getByRole("heading", { name: "Your source of trusted answers" }),
    ).toBeVisible();
    await expect(
      page.getByText("Connect to your workspace to get started", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Create collection", exact: true }),
    ).toBeDisabled();
    expect(requests).toEqual([]);
  });
}
