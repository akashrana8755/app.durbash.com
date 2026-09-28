import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExtractionReview } from "./LeadAttachments";
import {
  parseExtractedDocumentData,
  parseExtractionMetadata,
  type ExtractedDocumentData,
  type ExtractionMetadata,
} from "./lead-attachments-api";

const documentData: ExtractedDocumentData = {
  schemaVersion: "loan-document-data-v1",
  status: "NEEDS_REVIEW",
  sections: [
    {
      id: "section-1",
      documentType: "salary_slip",
      status: "CLASSIFIED",
      pageNumbers: [1, 2],
      classificationEvidence: [
        { pageNumber: 1, excerpt: "Salary slip — September 2026" },
      ],
      fields: [
        {
          name: "grossSalary",
          valueType: "amount",
          value: "120000.50",
          rawValue: "Rs. 1,20,000.50",
          currency: "INR",
          period: "2026-09",
          status: "EXTRACTED",
          confidence: null,
          evidence: [
            { pageNumber: 1, excerpt: "Gross salary: Rs. 1,20,000.50" },
          ],
        },
        {
          name: "net_salary",
          valueType: "amount",
          value: "98000",
          rawValue: "98,000",
          currency: "INR",
          period: "2026-09",
          status: "CONFLICT",
          confidence: null,
          evidence: [
            { pageNumber: 1, excerpt: "Net salary: 98,000" },
            { pageNumber: 2, excerpt: "Net salary: 99,000" },
          ],
        },
      ],
      missingFields: ["employeeName"],
      warnings: ["Net salary differs between pages."],
    },
    {
      id: "section-2",
      documentType: "other",
      status: "NEEDS_REVIEW",
      pageNumbers: [3],
      classificationEvidence: [],
      fields: [
        {
          name: "documentDate",
          valueType: "date",
          value: "09/10/2026",
          rawValue: "09/10/2026",
          currency: null,
          period: null,
          status: "AMBIGUOUS",
          confidence: null,
          evidence: [{ pageNumber: 3, excerpt: "<script>09/10/2026</script>" }],
        },
      ],
      missingFields: [],
      warnings: [],
    },
  ],
  warnings: ["Several document types are present."],
};
const extraction: ExtractionMetadata = {
  status: "NEEDS_REVIEW",
  provider: "openai",
  providerVersion: "test-v2",
  sha256: "a".repeat(64),
  attempts: 1,
  retryable: false,
  errorCode: null,
  completedAt: "2026-09-27T12:00:00Z",
  preview: "Salary document",
  warnings: [],
  pages: [
    { pageNumber: 1, text: "Full privately stored OCR text", confidence: null },
  ],
  fields: [
    {
      label: "Legacy duplicate gross salary",
      value: "120000.50",
      pageNumber: 1,
      confidence: null,
    },
  ],
  documentData,
};

describe("structured customer document information", () => {
  it("keeps typed decimal values, source evidence and review statuses at the API boundary", () => {
    const parsed = parseExtractionMetadata(extraction);
    expect(parsed.documentData).toEqual(documentData);
    expect(parsed.documentData?.sections[0]?.fields[0]?.value).toBe(
      "120000.50",
    );
    expect(parsed.documentData?.sections[0]?.fields[1]?.status).toBe(
      "CONFLICT",
    );
  });

  it.each([
    { schemaVersion: "loan-document-data-v2" },
    { status: "VERIFIED" },
    {
      sections: [{ ...documentData.sections[0], documentType: "made-up-type" }],
    },
    { sections: [{ ...documentData.sections[0], pageNumbers: [0] }] },
    {
      sections: [
        {
          ...documentData.sections[0],
          classificationEvidence: [{ pageNumber: 1, excerpt: { html: "bad" } }],
        },
      ],
    },
    {
      sections: [
        {
          ...documentData.sections[0],
          fields: [{ ...documentData.sections[0]!.fields[0], value: 120000 }],
        },
      ],
    },
    {
      sections: [
        {
          ...documentData.sections[0],
          fields: [
            { ...documentData.sections[0]!.fields[0], status: "VERIFIED" },
          ],
        },
      ],
    },
    {
      sections: [
        {
          ...documentData.sections[0],
          fields: [{ ...documentData.sections[0]!.fields[0], confidence: 0.9 }],
        },
      ],
    },
    {
      sections: [
        {
          ...documentData.sections[0],
          fields: [
            {
              ...documentData.sections[0]!.fields[0],
              evidence: [{ pageNumber: -1, excerpt: "bad" }],
            },
          ],
        },
      ],
    },
    { sections: [{ ...documentData.sections[0], missingFields: [null] }] },
  ])(
    "rejects malformed structured data before displaying observations: %j",
    (change) => {
      expect(() =>
        parseExtractedDocumentData({ ...documentData, ...change }),
      ).toThrow("invalid document details");
      expect(() =>
        parseExtractionMetadata({
          ...extraction,
          documentData: { ...documentData, ...change },
        }),
      ).toThrow("invalid document details");
    },
  );

  it("shows each section, amount period, uncertainty and evidence while keeping full text accessible", () => {
    const html = renderToStaticMarkup(
      createElement(ExtractionReview, { extraction }),
    );
    expect(html).toContain("Salary slip");
    expect(html).toContain("Other / unrecognized document");
    expect(html).toContain("Unverified observations");
    expect(html).toContain("Section needs review");
    expect(html).toContain("Gross Salary");
    expect(html).toContain("Net salary");
    expect(html).toContain("INR 120000.50");
    expect(html).toContain("Period: 2026-09");
    expect(html).toContain("As written: Rs. 1,20,000.50");
    expect(html).toContain("Conflicting values · needs review");
    expect(html).toContain("Ambiguous · needs review");
    expect(html).toContain("Employee Name");
    expect(html).toContain("These values remain unknown.");
    expect(html).toContain("Page 2");
    expect(html).toContain("Net salary: 99,000");
    expect(html).toContain("Full privately stored OCR text");
    expect(html).not.toContain("Legacy duplicate gross salary");
    expect(html).not.toContain("Provider confidence");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;09/10/2026&lt;/script&gt;");
    expect(html).not.toContain("Verified");
  });
});
