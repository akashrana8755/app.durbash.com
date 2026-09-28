import { expect, test, type Page } from "@playwright/test";
import type { LoanData } from "../src/loan/types";

const original: LoanData = {
  version: 1,
  contacts: [
    {
      id: "customer-a",
      name: "Assigned Customer",
      phone: "+919000000101",
      city: "Delhi",
      language: "Hindi",
      group: "Home loan",
      consent: "Opted in",
      owner: "Legacy advisor label",
    },
  ],
  applications: [
    {
      id: "lead-a",
      contactId: "customer-a",
      product: "Home loan",
      amount: 2500000,
      stage: "Interested",
      lender: "",
      documents: [],
    },
  ],
  campaigns: [],
  agents: [],
  templates: [],
  documents: [],
  funnels: [],
  tasks: [],
  messages: [],
};
const member = {
  principalId: "staff-owner",
  displayName: "Agency Owner",
  email: "owner@example.com",
  role: "OWNER",
  status: "ACTIVE",
  lastLoginAt: "2026-09-27T10:00:00Z",
};
const advisor = {
  ...member,
  principalId: "staff-advisor",
  displayName: "Asha Advisor",
  email: "asha@example.com",
  role: "ADVISOR",
};
async function server(page: Page, role: "OWNER" | "ADVISOR", signedIn = true) {
  let data = structuredClone(original);
  let revision = 1;
  let authenticated = signedIn;
  let currentMember = { ...(role === "OWNER" ? member : advisor) };
  let profileFailure = false;
  let profileGate: Promise<void> | undefined;
  let releaseProfile = () => {};
  const requests: {
    path: string;
    method: string;
    body: Record<string, unknown> | null;
  }[] = [];
  await page.addInitScript(() =>
    sessionStorage.setItem("durbash.loan-access-token", "must-not-be-used"),
  );
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    expect(req.headers().authorization).toBeUndefined();
    if (method !== "GET") expect(req.headers()["x-durbash-csrf"]).toBe("1");
    const body = req.postData()
      ? (req.postDataJSON() as Record<string, unknown>)
      : null;
    requests.push({ path, method, body });
    let json: unknown;
    if (path.endsWith("loan-auth/config")) json = { enabled: true };
    else if (path.endsWith("loan-auth/session")) {
      if (!authenticated)
        return route.fulfill({
          status: 401,
          json: { error: { message: "Sign in" } },
        });
      json = {
        user: currentMember,
        expiresAt: "2027-01-01T00:00:00Z",
      };
    } else if (path.endsWith("loan-auth/profile")) {
      expect(method).toBe("PATCH");
      if (profileFailure)
        return route.fulfill({
          status: 400,
          json: {
            error: { message: "The name could not be saved. Try again." },
          },
        });
      if (profileGate) await profileGate;
      currentMember = {
        ...currentMember,
        displayName: String(body?.displayName),
      };
      json = { user: currentMember };
    } else if (path.endsWith("loan-auth/logout")) {
      authenticated = false;
      json = { ok: true };
    } else if (path.endsWith("loan-auth/login"))
      json = { authorizationUrl: "http://127.0.0.1:4174/mock-provider" };
    else if (path.endsWith("loan-team/members"))
      json = {
        members: [member, advisor].map((person) =>
          person.principalId === currentMember.principalId
            ? currentMember
            : person,
        ),
      };
    else if (path.endsWith("loan-team/invitations"))
      json =
        method === "POST"
          ? {
              invitation: {
                id: "invite-a",
                email: body?.email,
                role: body?.role,
                status: "PENDING",
                createdAt: "2026-09-27",
                expiresAt: "2026-10-01",
              },
              invitationUrl:
                "https://app.example.com/#invite=private-invitation",
            }
          : { invitations: [] };
    else if (path.endsWith("loan-team/audit")) json = { events: [] };
    else if (
      path.endsWith("loan-staff/assignments") ||
      path.endsWith("/assignment")
    )
      json = {
        assignments: [
          {
            leadId: "lead-a",
            principalId: "staff-advisor",
            assignedAt: "2026-09-27",
            assignedByPrincipalId: "staff-owner",
          },
        ],
      };
    else if (path.endsWith("loan-staff/leads/lead-a") && method === "PATCH") {
      Object.assign(data.contacts[0]!, body?.contact);
      revision++;
      json = { revision, data, messageSummaries: [] };
    } else if (path.endsWith("loan-workspace")) {
      expect(method).toBe("GET");
      json = { revision, data, messageSummaries: [] };
    } else if (path.endsWith("/capabilities"))
      json = {
        channel: "whap",
        advisorSend: true,
        campaignLaunch: role === "OWNER",
        followUps: true,
      };
    else
      return route.fulfill({
        status: 404,
        json: { error: { message: "Not configured" } },
      });
    await route.fulfill({ json });
  });
  return {
    requests,
    failProfile: (failed = true) => {
      profileFailure = failed;
    },
    setMemberName: (displayName: string) => {
      currentMember = { ...currentMember, displayName };
    },
    deferProfile: () => {
      profileGate = new Promise<void>((resolve) => {
        releaseProfile = resolve;
      });
    },
    releaseProfile: () => releaseProfile(),
    removeScope: () => {
      data = { ...data, contacts: [], applications: [] };
      revision++;
    },
  };
}

for (const invited of [true, false]) {
  test(`staff ${invited ? "invitation acceptance" : "sign-in"} is directly accessible and sends only the expected login data`, async ({
    page,
  }) => {
    const setup = await server(page, "OWNER", false);
    await page.goto(invited ? "/#invite=private-invite" : "/");
    const signIn = page.getByRole("button", {
      name: invited ? "Accept invitation" : "Sign in",
      exact: true,
    });
    await expect(signIn).toBeVisible();
    await expect(
      page.getByLabel("Workspace access token", { exact: true }),
    ).toHaveCount(0);
    expect(page.url()).not.toContain("private-invite");
    expect(setup.requests.some((req) => req.body?.invitationToken)).toBe(false);

    await page
      .getByRole("button", { name: "Account menu", exact: true })
      .click();
    await expect(
      page.getByRole("menuitem", { name: "Profile", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("menuitem", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await signIn.click();
    await expect(page).toHaveURL(/mock-provider/);
    expect(setup.requests.filter((req) => req.path.endsWith("/login"))).toEqual(
      [
        {
          path: "/api/v1/loan-auth/login",
          method: "POST",
          body: invited ? { invitationToken: "private-invite" } : {},
        },
      ],
    );
    expect(
      setup.requests.filter((req) => req.body?.invitationToken).length,
    ).toBe(invited ? 1 : 0);
  });
}

test("owner creates a private staff invitation and assigns leads by principal ID", async ({
  page,
}, testInfo) => {
  const setup = await server(page, "OWNER");
  await page.goto("/#dashboard");
  const account = page.getByRole("button", {
    name: "Account menu",
    exact: true,
  });
  await expect(
    page
      .getByRole("complementary")
      .getByRole("button", { name: "Settings", exact: true }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole("complementary")
      .getByRole("button", { name: "Agency Owner Owner", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("menuitem", { name: "Sign out", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toHaveCount(0);
  await account.focus();
  await account.press("Enter");
  await expect(account).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("menuitem", { name: "Profile", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#profile$/);
  await expect(
    page.getByRole("heading", { name: "Profile", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("main")).toContainText("Agency Owner");
  await expect(page.getByRole("main")).toContainText("owner@example.com");
  await expect(page.getByRole("main")).toContainText("Owner");
  await expect(page.getByRole("main")).toContainText("Active");
  await expect(
    page
      .getByRole("region", { name: "Sign-in activity" })
      .locator('time[datetime="2026-09-27T10:00:00.000Z"]'),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Sign-in activity" })
      .locator('time[datetime="2027-01-01T00:00:00.000Z"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Display name", exact: true }),
  ).toHaveValue("Agency Owner");
  await expect(
    page.getByRole("textbox", { name: "Email address", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("textbox", { name: "Display name", exact: true })
    .fill("  Akash Rana  ");
  const workspaceLoads = setup.requests.filter((request) =>
    request.path.endsWith("loan-workspace"),
  ).length;
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Your name has been updated." }),
  ).toBeVisible();
  await expect(account).toHaveAttribute("title", "Akash Rana · Owner");
  await expect(
    page.getByRole("textbox", { name: "Display name", exact: true }),
  ).toHaveValue("Akash Rana");
  expect(
    setup.requests.find((request) => request.path.endsWith("loan-auth/profile"))
      ?.body,
  ).toEqual({ displayName: "Akash Rana" });
  expect(
    setup.requests.filter((request) => request.path.endsWith("loan-workspace")),
  ).toHaveLength(workspaceLoads);
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Display name", exact: true }),
  ).toHaveValue("Akash Rana");
  await expect(
    page.getByRole("link", { name: "Manage team", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("main").getByText("Akash Rana", { exact: true }),
  ).toBeVisible();
  await expect(account).toHaveAttribute("aria-expanded", "false");
  await account.press("Enter");
  await page.keyboard.press("Escape");
  await expect(account).toHaveAttribute("aria-expanded", "false");
  await expect(account).toBeFocused();
  await expect(
    page.getByRole("menuitem", { name: "Team", exact: true }),
  ).toHaveCount(0);
  await account.press("ArrowDown");
  await expect(
    page.getByRole("menuitem", { name: "Profile", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("menuitem", { name: "Team", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("menuitem", { name: "AI Provider", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(
    page.getByRole("menuitem", { name: "Team", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#settings$/);
  await expect(account).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("heading", { name: "Team", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("staff-team.png"),
    fullPage: true,
  });
  await page
    .getByLabel("Email address", { exact: true })
    .fill("new.advisor@example.com");
  await page
    .getByRole("button", { name: "Create invitation", exact: true })
    .click();
  await expect(page.getByLabel("Invitation link", { exact: true })).toHaveValue(
    "https://app.example.com/#invite=private-invitation",
  );
  expect(
    setup.requests.find(
      (req) => req.path.endsWith("/invitations") && req.method === "POST",
    )?.body,
  ).toEqual({ email: "new.advisor@example.com", role: "ADVISOR" });
  await page.getByRole("button", { name: "CRM", exact: true }).click();
  await page
    .getByLabel("Assigned staff advisor", { exact: true })
    .selectOption("staff-owner");
  await expect(
    page
      .getByLabel("Assigned staff advisor", { exact: true })
      .locator('option[value="staff-owner"]'),
  ).toHaveText("Akash Rana · Owner");
  await expect
    .poll(() =>
      setup.requests.some(
        (req) =>
          req.path.endsWith("/assignment") &&
          req.body?.principalId === "staff-owner",
      ),
    )
    .toBe(true);
});

test("advisor gets restricted navigation, targeted CRM writes and data clearing after reassignment and logout", async ({
  page,
}, testInfo) => {
  const setup = await server(page, "ADVISOR");
  await page.goto("/#crm");
  await expect(
    page.getByRole("heading", { name: "CRM", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Campaigns", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Team", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "New lead", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("staff-advisor-crm.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Assigned Customer", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Edit customer details", exact: true })
    .click();
  await page.getByLabel("City", { exact: true }).fill("Pune");
  await page
    .getByRole("button", { name: "Save customer details", exact: true })
    .click();
  await expect
    .poll(() =>
      setup.requests.some(
        (req) =>
          req.path.endsWith("loan-staff/leads/lead-a") &&
          req.method === "PATCH",
      ),
    )
    .toBe(true);
  expect(
    setup.requests.find((req) => req.method === "PATCH")?.body,
  ).toMatchObject({ contact: { city: "Pune" }, expectedRevision: 1 });
  setup.removeScope();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByText("Assigned Customer", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await expect(
    page.getByRole("menuitem", { name: "Team", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("menuitem", { name: "AI Provider", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await expect(
    page.getByRole("menuitem", { name: "Sign in", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("durbash.loan-access-token"),
    ),
  ).toBeNull();
});

test("profile failure retains the draft through session refresh and saves only the user's name", async ({
  page,
}) => {
  const setup = await server(page, "ADVISOR");
  setup.failProfile();
  await page.goto("/#profile");
  const name = page.getByRole("textbox", { name: "Display name", exact: true });
  await name.fill("Asha Verma");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "The name could not be saved. Try again.",
  );
  await expect(name).toHaveValue("Asha Verma");
  setup.setMemberName("Asha from another session");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByRole("button", { name: "Account menu", exact: true }),
  ).toHaveAttribute("title", "Asha from another session · Advisor");
  await expect(name).toHaveValue("Asha Verma");
  setup.failProfile(false);
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Your name has been updated." }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Account menu", exact: true }),
  ).toHaveAttribute("title", "Asha Verma · Advisor");
  const mutations = setup.requests.filter((request) =>
    request.path.endsWith("loan-auth/profile"),
  );
  expect(mutations.map((request) => request.body)).toEqual([
    { displayName: "Asha Verma" },
    { displayName: "Asha Verma" },
  ]);
  await expect(page.getByRole("main")).toContainText("asha@example.com");
});

test("a delayed profile save cannot restore a signed-out staff session", async ({
  page,
}) => {
  const setup = await server(page, "OWNER");
  setup.deferProfile();
  await page.goto("/#profile");
  await page
    .getByRole("textbox", { name: "Display name", exact: true })
    .fill("Delayed name");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect
    .poll(() =>
      setup.requests.some((request) =>
        request.path.endsWith("loan-auth/profile"),
      ),
    )
    .toBe(true);
  const response = page.waitForResponse((result) =>
    result.url().endsWith("/loan-auth/profile"),
  );
  try {
    await page
      .getByRole("button", { name: "Account menu", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Profile", exact: true }),
    ).toHaveCount(0);
  } finally {
    setup.releaseProfile();
  }
  await response;
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await expect(
    page.getByRole("menuitem", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Profile", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText("Delayed name", { exact: true })).toHaveCount(0);
});
