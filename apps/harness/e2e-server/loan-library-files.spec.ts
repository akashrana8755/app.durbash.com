import { expect, test, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";
import type { ConversationMessage, LoanData } from "../src/loan/types";
import type {
  LibraryFile,
  LibraryUpload,
} from "../src/loan/library-documents-api";

const bytes = "%PDF-1.4\nHome loan sample brochure\n%%EOF";
const file = (id: string, approved = true): LibraryFile => ({
  id,
  name: `${id} brochure`,
  product: "Home loan",
  purpose: "Customer handout",
  size: "1 KB",
  updatedAt: "2026-09-26",
  fileName: `${id}.pdf`,
  mimeType: "application/pdf",
  byteSize: bytes.length,
  sha256: "a".repeat(64),
  approvedForCustomerSharing: approved,
  createdAt: "2026-09-26T00:00:00Z",
  downloadPath: `/api/v1/loan-workspace/library-documents/${id}/download`,
});

async function setup(page: Page, start = "library", withApproved = false) {
  const data = createSeedData();
  data.messages = [];
  const state = {
    data,
    revision: 1,
    metadataWrites: 0,
    files: [
      file("unapproved", false),
      { ...file("team-reference"), purpose: "Agent reference" as const },
      ...(withApproved ? [file("approved")] : []),
    ],
    uploads: [] as LibraryUpload[],
    sends: [] as Record<string, unknown>[],
    approvals: [] as Record<string, unknown>[],
    uncertain: false,
    messages: [
      {
        id: "incoming",
        contactId: "contact-1",
        text: "Please share the home loan brochure",
        direction: "inbound",
        sender: "Priya",
        at: new Date().toISOString(),
      },
    ] as ConversationMessage[],
  };
  const summary = () => ({
    contactId: "contact-1",
    latestMessage: state.messages.at(-1),
    lastInboundAt: state.messages[0]!.at,
    humanTakeover: true,
    recentOutboundAt: [],
  });
  await page.route("**/api/v1/loan-workspace", async (route) => {
    if (route.request().method() !== "GET") {
      const input = route.request().postDataJSON() as {
        expectedRevision: number;
        data: LoanData;
      };
      expect(input.expectedRevision).toBe(state.revision);
      expect(input.data.messages).toEqual([]);
      Object.assign(data, input.data);
      state.metadataWrites++;
      state.revision++;
    }
    await route.fulfill({
      json: { revision: state.revision, data, messageSummaries: [summary()] },
    });
  });
  await page.route("**/api/v1/loan-workspace/outbound/capabilities", (route) =>
    route.fulfill({
      json: { channel: "whap", campaignLaunch: true, advisorSend: true },
    }),
  );
  await page.route(
    "**/api/v1/loan-workspace/library-documents**",
    async (route) => {
      expect(route.request().headers().authorization).toBe(
        "Bearer library-session",
      );
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/download")) {
        await route.fulfill({ body: bytes, contentType: "application/pdf" });
        return;
      }
      if (path.endsWith("/approval")) {
        const body = route.request().postDataJSON() as {
          approvedForCustomerSharing: boolean;
          expectedSha256: string;
        };
        state.approvals.push(body);
        const document = state.files.find(
          (entry) => entry.id === path.split("/").at(-2),
        )!;
        expect(body.expectedSha256).toBe(document.sha256);
        document.approvedForCustomerSharing = body.approvedForCustomerSharing;
        state.revision++;
        await route.fulfill({ json: { document } });
        return;
      }
      if (route.request().method() === "POST") {
        const input = route.request().postDataJSON() as LibraryUpload;
        state.uploads.push(input);
        const document = {
          ...file(input.documentId ?? input.commandId, false),
          name: input.name,
          product: input.product,
          purpose: input.purpose,
          fileName: input.fileName,
          mimeType: input.mimeType,
          byteSize: Buffer.from(input.contentBase64, "base64").length,
        };
        state.files.push(document);
        data.documents.push({
          id: document.id,
          name: document.name,
          product: document.product,
          purpose: document.purpose,
          size: document.size,
          updatedAt: document.updatedAt,
        });
        state.revision++;
        await route.fulfill({ json: { document } });
        return;
      }
      await route.fulfill({ json: { documents: state.files } });
    },
  );
  await page.route("**/api/v1/loan-workspace/messages?**", (route) =>
    route.fulfill({
      json: { messages: state.messages, nextCursor: null, summary: summary() },
    }),
  );
  await page.route(
    "**/api/v1/loan-workspace/outbound/advisor",
    async (route) => {
      const input = route.request().postDataJSON() as {
        commandId: string;
        contactId: string;
        leadId: string;
        text: string;
        libraryDocumentId: string;
      };
      state.sends.push(input);
      if (state.uncertain) {
        state.uncertain = false;
        await route.fulfill({
          json: {
            commandId: input.commandId,
            contactId: input.contactId,
            status: "UNKNOWN",
          },
        });
        return;
      }
      const document = state.files.find(
        (entry) => entry.id === input.libraryDocumentId,
      )!;
      state.messages.push({
        id: input.commandId,
        contactId: input.contactId,
        direction: "outbound",
        text: input.text || document.fileName,
        sender: "Advisor",
        at: new Date().toISOString(),
        documentAttachment: {
          libraryDocumentId: document.id,
          fileName: document.fileName,
          mimeType: document.mimeType,
          byteSize: document.byteSize,
        },
      });
      await route.fulfill({
        json: {
          commandId: input.commandId,
          contactId: input.contactId,
          status: "SENT",
          messageId: input.commandId,
        },
      });
    },
  );
  await page.goto(`/#${start}`);
  await page
    .getByLabel("Workspace access token", { exact: true })
    .fill("library-session");
  await page
    .getByRole("button", { name: "Connect workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: start === "library" ? "Document library" : "Inbox",
      exact: true,
    }),
  ).toBeVisible();
  return state;
}

async function attach(page: Page, name: string) {
  await page.getByRole("button", { name: "Attach", exact: true }).click();
  await page.getByRole("button", { name: "From Library", exact: true }).click();
  const picker = page.getByRole("region", { name: "Choose from Library" });
  await expect(picker).not.toContainText("unapproved brochure");
  await expect(picker).not.toContainText("team-reference brochure");
  await picker.getByRole("radio", { name: new RegExp(name) }).check();
  await picker
    .getByRole("button", { name: "Attach document", exact: true })
    .click();
}

test("uploads and approves real file bytes, shares a library attachment with a caption, and downloads its saved file card", async ({
  page,
}) => {
  const state = await setup(page);
  await page.getByRole("button", { name: "Add document", exact: true }).click();
  const form = page.getByRole("form", { name: "Upload library document" });
  await form
    .getByLabel("Choose shared product document", { exact: true })
    .setInputFiles({
      name: "Home loan brochure.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(bytes),
    });
  await form
    .getByLabel("Document name", { exact: true })
    .fill("Home loan customer brochure");
  await form
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Home loan");
  await form
    .getByRole("button", { name: "Upload document", exact: true })
    .click();
  const details = page.getByRole("region", { name: "Document details" });
  await expect(
    details.getByRole("heading", {
      name: "Home loan customer brochure",
      exact: true,
    }),
  ).toBeVisible();
  expect(state.uploads).toHaveLength(1);
  expect(
    Buffer.from(state.uploads[0]!.contentBase64, "base64").toString(),
  ).toBe(bytes);
  await details
    .getByRole("button", { name: "Approve customer sharing", exact: true })
    .click();
  await expect(
    details.getByRole("button", { name: "Stop customer sharing", exact: true }),
  ).toBeVisible();
  expect(state.approvals).toHaveLength(1);
  const campaign = state.data.campaigns.find(
    (item) => item.product === "Home loan",
  )!;
  const originalDocuments = [...campaign.documentIds];
  const availability = details.getByRole("group", {
    name: "Campaign availability",
  });
  const assignment = availability.getByRole("checkbox", {
    name: new RegExp(`^${campaign.name}`),
  });
  await expect(availability).not.toContainText(
    state.data.campaigns.find((item) => item.product === "Business loan")!.name,
  );
  await assignment.check();
  await expect.poll(() => state.metadataWrites).toBe(1);
  await expect(assignment).toBeEnabled();
  expect(
    state.data.campaigns.find((item) => item.id === campaign.id)!.documentIds,
  ).toEqual([...originalDocuments, state.uploads[0]!.commandId]);
  await assignment.uncheck();
  await expect.poll(() => state.metadataWrites).toBe(2);
  await expect(assignment).toBeEnabled();
  expect(
    state.data.campaigns.find((item) => item.id === campaign.id)!.documentIds,
  ).toEqual(originalDocuments);
  await assignment.check();
  await expect.poll(() => state.metadataWrites).toBe(3);
  await expect(assignment).toBeChecked();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Inbox", exact: true })
    .click();
  await attach(page, "Home loan customer brochure");
  await page
    .getByLabel("Document caption (optional)", { exact: true })
    .fill("Here is the requested home loan brochure.");
  await page
    .getByRole("button", { name: "Send document", exact: true })
    .click();
  await expect(page.locator(".ln-message-document")).toContainText(
    "Home loan brochure.pdf",
  );
  await expect(page.locator(".ln-message-outbound")).toContainText(
    "Here is the requested home loan brochure.",
  );
  expect(state.sends).toHaveLength(1);
  expect(state.sends[0]).toMatchObject({
    libraryDocumentId: state.uploads[0]!.commandId,
    text: "Here is the requested home loan brochure.",
    leadId: "application-1",
  });
  expect(state.sends[0]).not.toHaveProperty("contentBase64");
  const download = page.waitForEvent("download");
  await page
    .getByRole("button", {
      name: "Download Home loan brochure.pdf",
      exact: true,
    })
    .click();
  expect((await download).suggestedFilename()).toBe("Home loan brochure.pdf");
  expect(state.metadataWrites).toBe(3);
});

test("file-only sends retain the same document and request after uncertain delivery", async ({
  page,
}) => {
  const state = await setup(page, "inbox", true);
  state.uncertain = true;
  await attach(page, "approved brochure");
  await page
    .getByRole("button", { name: "Send document", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("uncertain");
  await expect(page.locator(".ln-message-document")).toHaveCount(0);
  await expect(page.getByLabel("Document caption (optional)")).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Remove attached document", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "Check delivery", exact: true })
    .click();
  await expect(page.locator(".ln-message-document")).toContainText(
    "approved.pdf",
  );
  expect(state.sends).toHaveLength(2);
  expect(state.sends[1]).toEqual(state.sends[0]);
  expect(state.sends[0]).toMatchObject({
    libraryDocumentId: "approved",
    text: "",
  });
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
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
