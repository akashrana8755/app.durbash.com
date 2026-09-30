import { expect, test, type Page } from "@playwright/test";
import { createSeedData } from "../src/loan/data";
import type {
  CuratedKnowledgeDocument,
  CuratedKnowledgeVersion,
} from "@durbash/knowledge";

const collectionId = "01900000-0000-7000-8000-000000000001";
const documentId = "01900000-0000-7000-8000-000000000002";
const versionId = "01900000-0000-7000-8000-000000000003";
const qaId = "01900000-0000-7000-8000-000000000004";
const agentId = "01900000-0000-7000-8000-000000000005";
const createdAt = "2026-09-20T12:00:00.000Z";
const metadata = {
  loanProduct: "Home loan",
  lender: "Example bank",
  language: "English",
  effectiveFrom: null,
  effectiveUntil: null,
};
const evidence = [
  {
    chunkIndex: 0,
    quote: "Salaried applicants need three months of salary slips.",
    locations: [{ kind: "TEXT" as const, startLine: 1, endLine: 1 }],
  },
];

function fixture(): CuratedKnowledgeDocument {
  return {
    id: documentId,
    collectionId,
    title: "Home loan guide",
    currentVersionId: versionId,
    publishedVersionId: null,
    createdAt,
    versions: [
      {
        id: versionId,
        number: 1,
        status: "REVIEW",
        sourceType: "TEXT",
        fileName: null,
        artifactHash: "a".repeat(64),
        metadata,
        generation: {
          mode: "EXTRACTIVE",
          provider: "local",
          model: null,
          promptVersion: "v1",
        },
        failureCode: null,
        ingestionId: null,
        publicationStatus: null,
        qas: [
          {
            id: qaId,
            question: "What documents do salaried applicants need?",
            answer: evidence[0]!.quote,
            status: "DRAFT",
            evidence,
            revision: 1,
            reviewedAt: null,
          },
        ],
        qaCount: 1,
        approvedCount: 0,
        chunks: [
          {
            chunkIndex: 0,
            content: evidence[0]!.quote,
            locations: evidence[0]!.locations,
          },
        ],
        createdAt,
      },
    ],
  };
}

async function mockKnowledge(
  page: Page,
  options: {
    empty?: boolean;
    failed?: boolean;
    unauthorized?: boolean;
    failUploadOnce?: boolean;
    staffRole?: "OWNER" | "MANAGER";
    emptyCollection?: boolean;
  } = {},
) {
  let document: CuratedKnowledgeDocument | undefined = options.empty
    ? undefined
    : fixture();
  if (document && options.failed)
    document = {
      ...document,
      versions: [
        {
          ...document.versions[0]!,
          status: "FAILED",
          qas: [],
          qaCount: 0,
          failureCode: "KNOWLEDGE_PDF_HAS_NO_EXTRACTABLE_TEXT",
        },
      ],
    };
  const requests: {
    path: string;
    body: Record<string, unknown>;
    key?: string;
  }[] = [];
  let assigned = false;
  let collection = options.emptyCollection
    ? undefined
    : {
        id: collectionId,
        name: "Home loan knowledge",
        description: "Eligibility and application documents",
        documentCount: document ? 1 : 0,
        createdAt,
      };
  const member = {
    principalId: "knowledge-staff",
    displayName: "Knowledge staff",
    email: "knowledge@example.com",
    role: options.staffRole ?? "OWNER",
    status: "ACTIVE",
  };
  if (options.staffRole) {
    await page.context().addCookies([
      {
        name: "staff-fixture-session",
        value: "authenticated-cookie",
        url: "http://127.0.0.1:4174",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
  }
  await page.addInitScript(() => {
    sessionStorage.setItem("durbash.loan-access-token", "test-token");
  });
  const data = { ...createSeedData(), messages: [] };
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const reply = (value: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(value),
      });
    if (path === "/api/v1/loan-auth/config")
      return reply({ enabled: Boolean(options.staffRole) });
    expect(route.request().headers()["authorization"]).toBe(
      options.staffRole ? undefined : "Bearer test-token",
    );
    if (options.staffRole) {
      expect(route.request().headers()["cookie"]).toContain(
        "staff-fixture-session=authenticated-cookie",
      );
      if (path === "/api/v1/loan-auth/session")
        return reply({ user: member, expiresAt: "2027-01-01T00:00:00Z" });
      if (path === "/api/v1/loan-staff/assignments")
        return reply({ assignments: [] });
      if (path === "/api/v1/loan-team/members")
        return reply({ members: [member] });
    }
    expect(route.request().method()).toBe("GET");
    if (path === "/api/v1/loan-workspace")
      return reply({ revision: 1, data, messageSummaries: [] });
    if (path === "/api/v1/loan-workspace/outbound/capabilities")
      return reply({
        channel: "whap",
        campaignLaunch: true,
        advisorSend: true,
        followUps: true,
      });
    if (path === "/api/v1/loan-workspace/library-documents")
      return reply({
        documents: [
          {
            ...data.documents[0]!,
            fileName: "Business loan overview.pdf",
            mimeType: "application/pdf",
            byteSize: 253952,
            sha256: "b".repeat(64),
            approvedForCustomerSharing: true,
            createdAt,
            downloadPath:
              "/api/v1/loan-workspace/library-documents/document-1/download",
          },
        ],
      });
    return reply(
      {
        error: { code: "NOT_FOUND", message: "No fixture for this endpoint." },
      },
      404,
    );
  });
  await page.route("**/api/v1/knowledge/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(
      "/api/v1/knowledge",
      "",
    );
    expect(request.headers()["authorization"]).toBe(
      options.staffRole ? undefined : "Bearer test-token",
    );
    const method = request.method();
    if (options.staffRole) {
      expect(request.headers()["cookie"]).toContain(
        "staff-fixture-session=authenticated-cookie",
      );
      if (method !== "GET")
        expect(request.headers()["x-durbash-csrf"]).toBe("1");
    }
    const body = request.postData()
      ? (request.postDataJSON() as Record<string, unknown>)
      : {};
    if (method !== "GET")
      requests.push({ path, body, key: request.headers()["idempotency-key"] });
    const reply = (value: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(value),
      });
    if (options.unauthorized)
      return reply(
        { error: { code: "UNAUTHENTICATED", message: "Invalid token." } },
        401,
      );
    if (path === "/collections" && method === "GET")
      return reply({
        collections: collection
          ? [{ ...collection, documentCount: document ? 1 : 0 }]
          : [],
      });
    if (path === "/collections" && method === "POST") {
      collection = {
        id: collectionId,
        name: String(body.name),
        description: String(body.description),
        documentCount: 0,
        createdAt,
      };
      return reply({ collection }, 201);
    }
    if (path === `/collections/${collectionId}/documents` && method === "GET")
      return reply({
        documents: document
          ? [
              {
                ...document,
                versions: document.versions.map((version) => ({
                  ...version,
                  qas: [],
                  chunks: [],
                })),
              },
            ]
          : [],
      });
    if (
      path === `/collections/${collectionId}/documents` &&
      method === "POST"
    ) {
      if (options.failUploadOnce) {
        options.failUploadOnce = false;
        return route.abort("connectionfailed");
      }
      document = fixture();
      return reply({ document }, 201);
    }
    if (path === `/documents/${documentId}` && method === "GET")
      return reply({ document });
    if (path.endsWith(`/qas/${qaId}`) && document) {
      const version = document.versions[0]!;
      const qa = version.qas[0]!;
      if (body.expectedRevision !== qa.revision)
        return reply(
          {
            error: {
              code: "STALE_REVISION",
              message: "This answer was updated by another reviewer.",
            },
          },
          409,
        );
      document = {
        ...document,
        versions: [
          {
            ...version,
            approvedCount: body.status === "APPROVED" ? 1 : 0,
            qas: [
              {
                ...qa,
                question: String(body.question),
                answer: String(body.answer),
                status: body.status as "DRAFT" | "APPROVED" | "REJECTED",
                revision: qa.revision + 1,
              },
            ],
          },
        ],
      };
      return reply({ document });
    }
    if (path.endsWith("/publish") && document) {
      document = {
        ...document,
        publishedVersionId: versionId,
        versions: [
          {
            ...document.versions[0]!,
            status: "PUBLISHED",
            publicationStatus: "READY",
          },
        ],
      };
      return reply({ document }, 202);
    }
    if (path.endsWith("/retry")) {
      document = fixture();
      return reply({ document });
    }
    if (path === `/documents/${documentId}/versions` && document) {
      const next: CuratedKnowledgeVersion = {
        ...fixture().versions[0]!,
        id: "01900000-0000-7000-8000-000000000006",
        number: 2,
      };
      document = {
        ...document,
        currentVersionId: next.id,
        versions: [next, ...document.versions],
      };
      return reply({ document }, 201);
    }
    if (path === `/collections/${collectionId}/test`) {
      if (String(body.query).includes("conflict"))
        return reply({ kind: "KNOWLEDGE_CONFLICT", answer: null, matches: [] });
      if (
        !document?.publishedVersionId ||
        String(body.query).includes("unknown")
      )
        return reply({
          kind: "NO_RELIABLE_EVIDENCE",
          answer: null,
          matches: [],
        });
      const qa = document.versions[0]!.qas[0]!;
      return reply({
        kind: "FOUND",
        answer: qa.answer,
        matches: [
          {
            documentId,
            versionId,
            qaId,
            title: document.title,
            question: qa.question,
            answer: qa.answer,
            score: 0.9,
            evidence,
            metadata,
          },
        ],
      });
    }
    if (path === "/agents")
      return reply({
        agents: [
          {
            id: agentId,
            name: "Home loan assistant",
            status: "ACTIVE",
            collectionIds: assigned ? [collectionId] : [],
          },
        ],
      });
    if (path === `/agents/${agentId}/collections`) {
      assigned = (body.collectionIds as string[]).includes(collectionId);
      return reply({
        agent: {
          id: agentId,
          name: "Home loan assistant",
          status: "ACTIVE",
          collectionIds: assigned ? [collectionId] : [],
        },
      });
    }
    return reply(
      { error: { message: `Unhandled mock route: ${method} ${path}` } },
      404,
    );
  });
  return requests;
}

test("document upload, evidence review, publication, and knowledge test use the server", async ({
  page,
}, testInfo) => {
  const requests = await mockKnowledge(page, { empty: true });
  await page.goto("/#database");
  await expect(
    page.getByRole("heading", { name: "Knowledge database", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Add source", exact: true }).click();
  await page.getByLabel("Source document", { exact: true }).setInputFiles({
    name: "Home loan guide.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(evidence[0]!.quote),
  });
  await page
    .getByRole("combobox", { name: "Loan product", exact: true })
    .selectOption("Home loan");
  await page.getByLabel("Lender Optional").fill("Example bank");
  await page
    .getByRole("button", { name: "Generate Q&A drafts", exact: true })
    .click();
  await expect(
    page.getByText("Extracted from source passages", { exact: false }),
  ).toBeVisible();
  const upload = requests.find(
    (request) => request.path === `/collections/${collectionId}/documents`,
  );
  expect(upload?.body.content).toEqual({
    sourceType: "TEXT",
    text: evidence[0]!.quote,
  });
  expect(upload?.key).toBeTruthy();
  await expect(
    page.getByRole("button", { name: "Publish approved answers" }),
  ).toBeDisabled();
  await page.getByText("View source evidence").click();
  await expect(
    page.getByText("Lines 1–1", { exact: true }).first(),
  ).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: testInfo.outputPath("knowledge-desktop.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Edit Q&A" }).click();
  await page
    .getByLabel("Question", { exact: true })
    .fill("Which salary slips are required?");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(
    page.getByRole("heading", { name: "Which salary slips are required?" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Approve answer", exact: true })
    .click();
  await page.getByRole("button", { name: "Publish approved answers" }).click();
  await expect(
    page.getByRole("combobox", { name: "Version", exact: true }),
  ).toContainText("Published");
  await expect(page.getByRole("button", { name: "Edit Q&A" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Test knowledge", exact: true }).click();
  await page
    .getByLabel("Your question")
    .fill("Which salary slips are required?");
  await page
    .getByRole("button", { name: "Test question", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Answer with evidence" }),
  ).toBeVisible();
  await expect(page.locator(".kn-test-answer")).toHaveText(evidence[0]!.quote);
  await page.reload();
  await expect(
    page.getByRole("button", { name: /Home loan guide/ }),
  ).toContainText("Published");
  await page.getByRole("button", { name: "Assign agents" }).click();
  await page.getByRole("checkbox", { name: /Home loan assistant/ }).click();
  await expect(
    page.getByRole("checkbox", { name: /Home loan assistant/ }),
  ).toBeChecked();
  expect(
    requests.find(
      (request) => request.path === `/agents/${agentId}/collections`,
    )?.body,
  ).toEqual({ collectionIds: [collectionId] });
});

test("drafts do not answer test questions and missing or conflicting evidence is explicit", async ({
  page,
}) => {
  await mockKnowledge(page);
  await page.goto("/#database");
  await page.getByRole("tab", { name: "Test knowledge", exact: true }).click();
  await page.getByLabel("Your question").fill("What documents are needed?");
  await page
    .getByRole("button", { name: "Test question", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "No reliable answer found" }),
  ).toBeVisible();
  await page.getByLabel("Your question").fill("conflict between sources");
  await page
    .getByRole("button", { name: "Test question", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Conflicting knowledge found" }),
  ).toBeVisible();
});

test("failed generation can be retried and replacement preserves source metadata", async ({
  page,
}) => {
  const requests = await mockKnowledge(page, { failed: true });
  await page.goto("/#database");
  await page.getByRole("button", { name: /Home loan guide/ }).click();
  await expect(page.getByRole("alert")).toContainText("no extractable text");
  await page
    .getByRole("button", { name: "Retry processing", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Approve answer", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Replace source", exact: true })
    .click();
  await expect(
    page.getByLabel("Source title", { exact: true }),
  ).toHaveAttribute("readonly", "");
  await expect(
    page.getByRole("combobox", { name: "Loan product", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Paste text", exact: true }).click();
  await page
    .getByLabel("Reference text")
    .fill("Updated document requirements.");
  await page
    .getByRole("button", { name: "Generate Q&A drafts", exact: true })
    .click();
  expect(
    requests.find(
      (request) => request.path === `/documents/${documentId}/versions`,
    )?.body.metadata,
  ).toEqual(metadata);
  await expect(
    page.getByRole("combobox", { name: "Version", exact: true }),
  ).toContainText("Version 2");
});

test("invalid authentication is actionable and no demo knowledge is substituted", async ({
  page,
}) => {
  await mockKnowledge(page, { unauthorized: true });
  await page.goto("/#database");
  await expect(page.getByRole("alert")).toContainText("token is invalid");
  await expect(page.getByRole("alert")).toContainText("workspace connection");
  await expect(page.getByLabel("Workspace access token")).toHaveCount(0);
  await expect(page.locator(".kn-source-row")).toHaveCount(0);
});

test("knowledge uses the shared workspace session and keeps document handouts accessible", async ({
  page,
}) => {
  await mockKnowledge(page);
  await page.goto("/#database");
  await expect(
    page.getByRole("button", { name: /Home loan guide/ }),
  ).toBeVisible();
  await expect(page.getByLabel("Workspace access token")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Document library", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Document library", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Business loan overview.pdf", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Knowledge database", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Knowledge database", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Home loan guide/ }),
  ).toBeVisible();
});

for (const width of [320, 390]) {
  test(`knowledge review and test fit a ${width}px viewport`, async ({
    page,
  }, testInfo) => {
    await mockKnowledge(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#database");
    await page.getByRole("button", { name: /Home loan guide/ }).click();
    await expect(
      page.getByRole("button", { name: "Approve answer", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: testInfo.outputPath(`knowledge-mobile-${width}.png`),
      fullPage: true,
    });
    await page
      .getByRole("tab", { name: "Test knowledge", exact: true })
      .click();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test("a failed manual FAQ upload retries with the same command key", async ({
  page,
}) => {
  const requests = await mockKnowledge(page, {
    empty: true,
    failUploadOnce: true,
  });
  await page.goto("/#database");
  await page.getByRole("button", { name: "Add source", exact: true }).click();
  await page.getByRole("button", { name: "Manual FAQ", exact: true }).click();
  await page
    .getByLabel("Source title", { exact: true })
    .fill("Salary documents");
  await page
    .getByLabel("Question 1", { exact: true })
    .fill("Which salary slips are required?");
  await page.getByLabel("Answer 1", { exact: true }).fill(evidence[0]!.quote);
  await page
    .getByRole("button", { name: "Add FAQ drafts", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("server is unavailable");
  await page
    .getByRole("button", { name: "Add FAQ drafts", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Approve answer", exact: true }),
  ).toBeVisible();
  const uploads = requests.filter(
    (request) => request.path === `/collections/${collectionId}/documents`,
  );
  expect(uploads).toHaveLength(2);
  expect(uploads[0]!.key).toBeTruthy();
  expect(uploads[1]!.key).toBe(uploads[0]!.key);
  expect(uploads[1]!.body.content).toEqual({
    sourceType: "MANUAL_FAQ",
    entries: [
      {
        question: "Which salary slips are required?",
        answer: evidence[0]!.quote,
      },
    ],
  });
});

for (const role of ["OWNER", "MANAGER"] as const) {
  test(`staff ${role} loads, creates and uploads knowledge using the shared cookie session`, async ({
    page,
  }) => {
    const requests = await mockKnowledge(page, {
      staffRole: role,
      empty: true,
      emptyCollection: true,
    });
    await page.goto("/#database");
    await expect(
      page.getByText("Workspace knowledge", { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          sessionStorage.getItem("durbash.loan-access-token"),
        ),
      )
      .toBeNull();
    await page
      .getByRole("button", { name: "Create collection", exact: true })
      .click();
    await page
      .getByLabel("Collection name", { exact: true })
      .fill("Staff home loan knowledge");
    await page
      .getByRole("button", { name: "Save collection", exact: true })
      .click();
    await expect(
      page.getByRole("combobox", { name: "Knowledge collection", exact: true }),
    ).toContainText("Staff home loan knowledge");
    expect(
      requests.find((request) => request.path === "/collections")?.body.name,
    ).toBe("Staff home loan knowledge");
    await page.getByRole("button", { name: "Add source", exact: true }).click();
    await page.getByLabel("Source document", { exact: true }).setInputFiles({
      name: "Staff home loan guide.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(evidence[0]!.quote),
    });
    await page
      .getByRole("button", { name: "Generate Q&A drafts", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Approve answer", exact: true }),
    ).toBeVisible();
    const upload = requests.find(
      (request) => request.path === `/collections/${collectionId}/documents`,
    );
    expect(upload?.body.content).toEqual({
      sourceType: "TEXT",
      text: evidence[0]!.quote,
    });
    expect(upload?.key).toBeTruthy();
    await page.reload();
    await expect(
      page.getByRole("button", { name: /Home loan guide/ }),
    ).toBeVisible();
    await expect(page.getByLabel("Workspace access token")).toHaveCount(0);
  });
}

test("expired staff knowledge requests clear the loaded private database", async ({
  page,
}) => {
  const options: { staffRole: "OWNER"; unauthorized?: boolean } = {
    staffRole: "OWNER",
  };
  await mockKnowledge(page, options);
  await page.goto("/#database");
  await expect(
    page.getByRole("button", { name: /Home loan guide/ }),
  ).toBeVisible();
  options.unauthorized = true;
  await page
    .getByRole("button", { name: "Refresh knowledge", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Sign in to Durbash", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Home loan guide/ }),
  ).toHaveCount(0);
});
