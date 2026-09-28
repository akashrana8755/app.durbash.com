import { expect, test, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";

async function openDocuments(
  page: Page,
  assignmentStatus = 200,
  staff = false,
) {
  const data = { ...createSeedData(), messages: [] };
  const lead = data.applications.find(
    (item) => item.contactId === "contact-1",
  )!;
  const otherLead = data.applications.find(
    (item) => item.contactId === "contact-1" && item.id !== lead.id,
  )!;
  const attachments = [
    {
      id: "received-file",
      fileName: "salary.pdf",
      mimeType: "application/pdf",
      leadId: lead.id,
      status: "READY",
      documentType: "Income proof",
      checklistItem: null,
      byteSize: 1024,
      verified: false,
    },
    {
      id: "pending-file",
      fileName: "unassigned.png",
      mimeType: "image/png",
      leadId: null as string | null,
      status: "PENDING_ASSIGNMENT",
      documentType: null,
      checklistItem: null,
      byteSize: 512,
      verified: false,
    },
    {
      id: "other-file",
      fileName: "other-loan.pdf",
      mimeType: "application/pdf",
      leadId: otherLead.id,
      status: "READY",
      documentType: null,
      checklistItem: null,
      byteSize: 2000,
      verified: false,
    },
  ];
  const assignments: Record<string, unknown>[] = [];
  let workspaceWrites = 0;
  if (staff) {
    await page.addInitScript(() =>
      sessionStorage.setItem(
        "durbash.loan-access-token",
        "stale-must-not-be-used",
      ),
    );
    await page.context().addCookies([
      {
        name: "staff-fixture-session",
        value: "authenticated-cookie",
        url: "http://127.0.0.1:4174",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const user = {
      principalId: "files-owner",
      displayName: "Files Owner",
      email: "owner@example.com",
      role: "OWNER",
      status: "ACTIVE",
    };
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      expect(route.request().headers().authorization).toBeUndefined();
      expect(route.request().headers().cookie).toContain(
        "staff-fixture-session=authenticated-cookie",
      );
      const json =
        path === "/api/v1/loan-auth/config"
          ? { enabled: true }
          : path === "/api/v1/loan-auth/session"
            ? { user, expiresAt: "2027-01-01T00:00:00Z" }
            : path === "/api/v1/loan-staff/assignments"
              ? { assignments: [] }
              : path === "/api/v1/loan-team/members"
                ? { members: [user] }
                : null;
      return route.fulfill({
        status: json ? 200 : 404,
        json: json ?? { error: { message: "Not configured" } },
      });
    });
  }
  await page.route("**/api/v1/loan-workspace", async (route) => {
    if (route.request().method() !== "GET") workspaceWrites++;
    await route.fulfill({ json: { revision: 1, data, messageSummaries: [] } });
  });
  await page.route("**/api/v1/loan-documents/**", async (route) => {
    expect(route.request().headers()["authorization"]).toBe(
      staff ? undefined : "Bearer files-session",
    );
    if (staff) {
      expect(route.request().headers().cookie).toContain(
        "staff-fixture-session=authenticated-cookie",
      );
      if (route.request().method() !== "GET")
        expect(route.request().headers()["x-durbash-csrf"]).toBe("1");
    }
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/download")) {
      await route.fulfill({
        contentType: "application/octet-stream",
        body: "%PDF-1.7\nprivate salary file",
      });
    } else if (path.endsWith("/assign")) {
      expect(route.request().method()).toBe("POST");
      assignments.push(
        route.request().postDataJSON() as Record<string, unknown>,
      );
      if (assignmentStatus === 200) {
        attachments[1]!.leadId = lead.id;
        attachments[1]!.status = "READY";
      }
      await route.fulfill({ status: assignmentStatus, json: {} });
    } else {
      expect(path).toBe("/api/v1/loan-documents/contacts/contact-1");
      await route.fulfill({
        json: {
          attachments,
          activeBinding: {
            leadId: lead.id,
            campaignId: "campaign-1",
            bindingVersion: "7",
          },
        },
      });
    }
  });
  await page.goto("/#crm");
  if (!staff) {
    await page
      .getByLabel("Workspace access token", { exact: true })
      .fill("files-session");
    await page
      .getByRole("button", { name: "Connect workspace", exact: true })
      .click();
  }
  await page.getByRole("tab", { name: /^Contacts/ }).click();
  await page.getByLabel("Search CRM").fill("Priya Shah");
  await page.getByRole("button", { name: "Priya Shah", exact: true }).click();
  const profile = page.getByRole("region", {
    name: "Priya Shah profile",
    exact: true,
  });
  await profile.getByRole("tab", { name: "Documents", exact: true }).click();
  await profile
    .getByRole("combobox", { name: "Lead", exact: true })
    .selectOption(lead.id);
  const files = profile.getByRole("region", {
    name: "WhatsApp files",
    exact: true,
  });
  await expect(files.getByText("salary.pdf", { exact: true })).toBeVisible();
  return { files, assignments, workspaceWrites: () => workspaceWrites };
}

test("shows private files for the selected lead, downloads with authentication and assigns ambiguous uploads without model-selected targets", async ({
  page,
}) => {
  const state = await openDocuments(page);
  await expect(state.files).not.toContainText("other-loan.pdf");
  await expect(state.files.getByText("Received", { exact: true })).toHaveCount(
    1,
  );
  await expect(
    state.files.getByText("Not verified", { exact: true }),
  ).toHaveCount(2);
  const downloadEvent = page.waitForEvent("download");
  await state.files
    .getByRole("button", { name: "Download", exact: true })
    .first()
    .click();
  expect((await downloadEvent).suggestedFilename()).toBe("salary.pdf");
  await state.files
    .getByRole("button", { name: "Attach to active lead", exact: true })
    .click();
  await expect(
    state.files.getByRole("button", { name: "Confirm attachment" }),
  ).toBeDisabled();
  await state.files
    .getByLabel("Reason for assignment")
    .fill("Customer confirmed this is for the current loan.");
  await state.files.getByRole("button", { name: "Confirm attachment" }).click();
  await expect(
    state.files.getByText("Needs assignment", { exact: true }),
  ).toHaveCount(0);
  await expect(state.files.getByText("Received", { exact: true })).toHaveCount(
    2,
  );
  expect(state.assignments).toEqual([
    {
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      expectedBindingVersion: "7",
      reason: "Customer confirmed this is for the current loan.",
    },
  ]);
  expect(state.workspaceWrites()).toBe(0);
});

test("keeps an ambiguous file pending when its campaign changed during assignment", async ({
  page,
}) => {
  const state = await openDocuments(page, 409);
  await state.files
    .getByRole("button", { name: "Attach to active lead", exact: true })
    .click();
  await state.files
    .getByLabel("Reason for assignment")
    .fill("Confirmed by customer.");
  await state.files.getByRole("button", { name: "Confirm attachment" }).click();
  await expect(state.files.getByRole("alert")).toContainText(
    "This file or extraction changed. Refresh files before trying again.",
  );
  await expect(
    state.files.getByText("Needs assignment", { exact: true }),
  ).toBeVisible();
  expect(state.assignments).toHaveLength(1);
  expect(state.workspaceWrites()).toBe(0);
});

// These compatibility tests exercise the existing access-token mode.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/loan-workspace/outbound/capabilities", (route) =>
    route.fulfill({
      status: 404,
      json: { error: { message: "Sender not configured" } },
    }),
  );
  await page.route("**/api/v1/loan-auth/config", (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
});

test("staff reads, downloads and assigns private files with its cookie session and clears them on expiration", async ({
  page,
}) => {
  const state = await openDocuments(page, 200, true);
  await expect(state.files).not.toContainText("other-loan.pdf");
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("durbash.loan-access-token"),
    ),
  ).toBeNull();
  const downloadEvent = page.waitForEvent("download");
  await state.files
    .getByRole("button", { name: "Download", exact: true })
    .first()
    .click();
  expect((await downloadEvent).suggestedFilename()).toBe("salary.pdf");
  await state.files
    .getByRole("button", { name: "Attach to active lead", exact: true })
    .click();
  await state.files
    .getByLabel("Reason for assignment")
    .fill("Owner confirmed the active loan.");
  await state.files.getByRole("button", { name: "Confirm attachment" }).click();
  await expect(state.files.getByText("Received", { exact: true })).toHaveCount(
    2,
  );
  expect(state.assignments).toEqual([
    {
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      expectedBindingVersion: "7",
      reason: "Owner confirmed the active loan.",
    },
  ]);
  expect(state.workspaceWrites()).toBe(0);
  await page.route("**/api/v1/loan-documents/contacts/contact-1", (route) =>
    route.fulfill({
      status: 401,
      json: { error: { message: "Session expired" } },
    }),
  );
  await state.files
    .getByRole("button", { name: "Refresh files", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Sign in to Durbash", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("salary.pdf", { exact: true })).toHaveCount(0);
});
