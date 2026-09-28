import { describe, expect, it } from "vitest";
import type { LoanContextPackage } from "../loan-context/types.js";
import type {
  LoanCustomerDocumentRead,
  LoanTurnOutput,
} from "../loan-tools/contracts.js";
import { deriveLoanDocumentData } from "../loan-documents/structured-facts.js";
import {
  projectCustomerDocumentRead,
  searchDocumentPages,
  type CustomerDocumentReadSource,
  type CustomerDocumentReadAction,
} from "../composition/postgres-loan-document-read-service.js";
import {
  documentReadEvidenceIds,
  validatedCustomerDocumentReads,
} from "./document-reads.js";
import type { LoanToolExecutionResult } from "./contracts.js";

const pages = [
  {
    pageNumber: 1,
    text: "Salary slip. Employer: Fictional Ltd. Net salary: INR 90000. Gross salary: INR 100000. Pay period: August 2026.",
    confidence: null,
  },
];
function source(
  id = "attachment-1",
  salary = "90000",
): CustomerDocumentReadSource {
  const sourcePages = pages.map((page) => ({
    ...page,
    text: page.text.replaceAll("90000", salary),
  }));
  const documentData = deriveLoanDocumentData(
    {
      sections: [
        {
          documentType: "salary_slip",
          status: "CLASSIFIED",
          pageNumbers: [1],
          classificationEvidence: [
            { pageNumber: 1, excerpt: sourcePages[0]!.text },
          ],
          fields: [
            {
              name: "employerName",
              rawValue: "Fictional Ltd",
              currency: null,
              period: null,
              ambiguous: false,
              evidence: [
                { pageNumber: 1, excerpt: "Employer: Fictional Ltd." },
              ],
            },
            {
              name: "netSalary",
              rawValue: salary,
              evidence: [
                { pageNumber: 1, excerpt: `Net salary: INR ${salary}.` },
              ],
              currency: "INR",
              period: null,
              ambiguous: false,
            },
          ],
        },
      ],
    },
    sourcePages,
  );
  return {
    attachmentId: id,
    sourceSha256: "a".repeat(64),
    documentType: "salary slip",
    extractionStatus: "EXTRACTED",
    legacyText: null,
    result: {
      provider: "fixture",
      providerVersion: "v1",
      pages: sourcePages,
      fields: [],
      warnings: [],
      documentData,
    },
  };
}
const fields: CustomerDocumentReadAction = {
  id: "read",
  tool: "get_customer_document_fields",
  arguments: {
    attachmentId: null,
    documentType: "salary_slip",
    fieldKeys: ["netSalary"],
  },
  evidenceMessageIds: ["message-1"],
  evidenceAttachmentIds: [],
};
const search: CustomerDocumentReadAction = {
  ...fields,
  tool: "search_customer_documents",
  arguments: { attachmentId: null, query: "net salary" },
};
const context = {
  trace: { attachmentEvidenceIds: ["attachment-1"] },
} as unknown as LoanContextPackage;
function effects(read: LoanCustomerDocumentRead): LoanToolExecutionResult {
  return {
    workspaceRevision: "1",
    summaryVersion: null,
    suppressReply: false,
    results: [
      { actionId: "read", tool: read.tool, status: "APPLIED", code: "OK" },
    ],
    documentReads: [read],
  };
}
describe("private document read projection", () => {
  it("does not bypass structured conflicts by reading raw text from an explicit file", () => {
    const sources = [source("file-a", "90000"), source("file-b", "95000")];
    const fieldRead = projectCustomerDocumentRead(
      { ...fields, arguments: { ...fields.arguments, attachmentId: "file-a" } },
      sources,
    );
    const textRead = projectCustomerDocumentRead(
      { ...search, arguments: { ...search.arguments, attachmentId: "file-a" } },
      sources,
    );
    expect(textRead.documents[0]).toMatchObject({
      attachmentId: "file-a",
      extractionStatus: "NEEDS_REVIEW",
    });
    expect(documentReadEvidenceIds([fieldRead, textRead])).toEqual([]);
  });

  it("keeps an explicitly selected file in review when another scoped file conflicts", () => {
    const read = projectCustomerDocumentRead(
      { ...fields, arguments: { ...fields.arguments, attachmentId: "file-a" } },
      [source("file-a", "90000"), source("file-b", "95000")],
    );
    expect(read.documents).toHaveLength(1);
    expect(read.documents[0]).toMatchObject({
      attachmentId: "file-a",
      extractionStatus: "NEEDS_REVIEW",
    });
    expect(documentReadEvidenceIds([read])).toEqual([]);
  });
  it("compares decimal amounts without losing precision or flagging cosmetic trailing zeros", () => {
    const read = projectCustomerDocumentRead(fields, [
      source("file-a", "90000"),
      source("file-b", "90000.00"),
    ]);
    expect(
      read.documents.every(
        (document) => document.extractionStatus === "EXTRACTED",
      ),
    ).toBe(true);
    expect(
      read.documents.flatMap(
        (document) =>
          document.sections?.flatMap((section) =>
            section.fields.map((field) => field.value),
          ) ?? [],
      ),
    ).toEqual(["90000", "90000.00"]);
    expect(documentReadEvidenceIds([read])).toEqual(["file-a", "file-b"]);
  });
  it("retrieves a relevant late-page clause instead of stopping at a generic document heading", () => {
    const page = {
      pageNumber: 1,
      text:
        "Salary slip. Employee record. " +
        "Unrelated ordinary payroll details. ".repeat(80) +
        "Payroll note: Travel receipts must arrive by 5 October. Reimbursement code TRV-0926.",
    };
    const results = searchDocumentPages(
      [page],
      "salary slip travel receipts deadline reimbursement code",
    );
    expect(results[0]?.excerpt).toContain("Reimbursement code TRV-0926");
    expect(results[0]?.excerpt).toContain("5 October");
    expect(results[0]?.excerpt.length).toBeLessThanOrEqual(640);
  });

  it("does not allow an ordinary field to make conflicting financial observations CRM eligible", () => {
    const read = projectCustomerDocumentRead(
      {
        ...fields,
        arguments: {
          ...fields.arguments,
          fieldKeys: ["netSalary", "employerName"],
        },
      },
      [source("file-a", "90000"), source("file-b", "95000")],
    );
    expect(
      read.documents.every(
        (document) => document.extractionStatus === "NEEDS_REVIEW",
      ),
    ).toBe(true);
    expect(
      read.documents.every(
        (document) => document.sections?.[0]?.status === "NEEDS_REVIEW",
      ),
    ).toBe(true);
    expect(
      read.documents[0]?.sections?.[0]?.fields.map((field) => field.status),
    ).toEqual(["EXTRACTED", "CONFLICT"]);
    expect(documentReadEvidenceIds([read])).toEqual([]);
    const narrow = projectCustomerDocumentRead(
      {
        ...fields,
        arguments: { ...fields.arguments, fieldKeys: ["employerName"] },
      },
      [source("file-a", "90000"), source("file-b", "95000")],
    );
    expect(documentReadEvidenceIds([narrow])).toEqual([]);
  });

  it("does not re-include classification prose when returning selected fields", () => {
    const read = projectCustomerDocumentRead(fields, [source()]);
    expect(read.documents[0]?.sections?.[0]?.classificationEvidence).toEqual(
      [],
    );
  });

  it("marks inconsistent observations from matching documents as conflicts before selecting results", () => {
    const read = projectCustomerDocumentRead(fields, [
      source("file-a", "90000"),
      source("file-b", "95000"),
    ]);
    expect(
      read.documents.flatMap(
        (document) =>
          document.sections?.flatMap((section) =>
            section.fields.map((field) => field.status),
          ) ?? [],
      ),
    ).toEqual(["CONFLICT", "CONFLICT"]);
    expect(documentReadEvidenceIds([read])).toEqual([]);
  });

  it("returns validated exact typed values and source evidence without the full page", () => {
    const result = projectCustomerDocumentRead(fields, [source()]);
    expect(result).toMatchObject({
      status: "FOUND",
      truncated: false,
      documents: [
        {
          attachmentId: "attachment-1",
          verificationStatus: "UNVERIFIED",
          sections: [
            {
              fields: [{ name: "netSalary", value: "90000", currency: "INR" }],
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("Gross salary: INR 100000");
    expect(
      validatedCustomerDocumentReads(
        context,
        { proposedActions: [fields] } as unknown as LoanTurnOutput,
        effects(result),
      ),
    ).toEqual([result]);
  });
  it("keeps source periods separate and reveals result truncation", () => {
    const result = projectCustomerDocumentRead(
      fields,
      Array.from({ length: 12 }, (_, i) => source(`attachment-${i}`)),
    );
    expect(result.documents).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(
      Buffer.byteLength(JSON.stringify(result), "utf8"),
    ).toBeLessThanOrEqual(4096);
  });
  it("filters only requested attachment/type, with no fallback to another customer file", () => {
    expect(
      projectCustomerDocumentRead(
        {
          ...fields,
          arguments: { ...fields.arguments, attachmentId: "missing" },
        },
        [source()],
      ),
    ).toMatchObject({ status: "EMPTY", documents: [] });
    expect(
      projectCustomerDocumentRead(
        {
          ...fields,
          arguments: { ...fields.arguments, documentType: "bank_statement" },
        },
        [source()],
      ),
    ).toMatchObject({ status: "EMPTY", documents: [] });
  });
  it("retains missing field information instead of inventing a requested value", () => {
    const result = projectCustomerDocumentRead(
      {
        ...fields,
        arguments: { ...fields.arguments, fieldKeys: ["employeeName"] },
      },
      [source()],
    );
    expect(result.documents[0]?.sections?.[0]?.fields).toEqual([]);
    expect(result.documents[0]?.sections?.[0]?.missingFields).toContain(
      "employeeName",
    );
  });
  it("searches text only on request and returns exact page excerpts", () => {
    expect(projectCustomerDocumentRead(search, [source()])).toMatchObject({
      status: "FOUND",
      documents: [{ snippets: [{ pageNumber: 1, excerpt: pages[0]!.text }] }],
    });
    expect(searchDocumentPages(pages, "mortgage penalty clause")).toEqual([]);
    expect(searchDocumentPages(pages, "the my what is")).toEqual([]);
  });
  it("does not treat review extraction as CRM evidence", () => {
    const read = projectCustomerDocumentRead(search, [
      { ...source(), extractionStatus: "NEEDS_REVIEW" },
    ]);
    expect(documentReadEvidenceIds([read])).toEqual([]);
    expect(
      documentReadEvidenceIds([
        projectCustomerDocumentRead(search, [source()]),
      ]),
    ).toEqual(["attachment-1"]);
  });
  it("fails closed on forged, uncorrelated, oversized or missing read results", () => {
    const read = projectCustomerDocumentRead(search, [source()]);
    const prior = { proposedActions: [search] } as unknown as LoanTurnOutput;
    for (const changed of [
      { ...read, actionId: "other" },
      {
        ...read,
        documents: [{ ...read.documents[0]!, attachmentId: "other-lead" }],
      },
      {
        ...read,
        documents: [{ ...read.documents[0]!, sourceSha256: "not-a-hash" }],
      },
      {
        ...read,
        documents: [
          {
            ...read.documents[0]!,
            snippets: [{ pageNumber: 1, excerpt: "x".repeat(5000) }],
          },
        ],
      },
    ])
      expect(() =>
        validatedCustomerDocumentReads(context, prior, {
          ...effects(read),
          documentReads: [changed],
        }),
      ).toThrow();
    expect(() =>
      validatedCustomerDocumentReads(context, prior, {
        ...effects(read),
        documentReads: [],
      }),
    ).toThrow();
    expect(() =>
      validatedCustomerDocumentReads(context, prior, {
        ...effects(read),
        results: [
          {
            actionId: "read",
            tool: read.tool,
            status: "REJECTED",
            code: "DENIED",
          },
        ],
      }),
    ).toThrow();
  });
});
