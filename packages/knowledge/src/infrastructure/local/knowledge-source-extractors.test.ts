import { isApplicationFailure } from "@durbash/shared";
import { describe, expect, it, vi } from "vitest";

import {
  MAX_KNOWLEDGE_PDF_PAGES,
  type KnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import { encodeManualFaqArtifact } from "../../domain/knowledge-ingestion-rules.js";
import { ManualFaqKnowledgeSourceExtractor } from "./manual-faq-knowledge-source-extractor.js";
import { MarkdownKnowledgeSourceExtractor } from "./markdown-knowledge-source-extractor.js";
import { PdfKnowledgeSourceExtractor } from "./pdf-knowledge-source-extractor.js";
import { TextKnowledgeSourceExtractor } from "./text-knowledge-source-extractor.js";

describe("local Knowledge source extractors", () => {
  it("extracts text paragraphs with line provenance", async () => {
    const result = await new TextKnowledgeSourceExtractor().extract(
      artifact(
        "TEXT",
        "text/plain",
        "First line\ncontinued\n\nSecond paragraph",
      ),
    );
    expect(result.sections).toEqual([
      {
        sectionIndex: 0,
        kind: "PARAGRAPH",
        content: "First line\ncontinued",
        location: { kind: "TEXT", startLine: 1, endLine: 2 },
      },
      {
        sectionIndex: 1,
        kind: "PARAGRAPH",
        content: "Second paragraph",
        location: { kind: "TEXT", startLine: 4, endLine: 4 },
      },
    ]);
  });

  it("extracts Markdown structure and heading paths", async () => {
    const markdown = [
      "# Policies",
      "",
      "Opening paragraph.",
      "",
      "## Visits",
      "- Confirm availability",
      "- Offer approved slots",
      "",
      "```text",
      "Untrusted code content",
      "```",
    ].join("\n");
    const result = await new MarkdownKnowledgeSourceExtractor().extract(
      artifact("MARKDOWN", "text/markdown", markdown),
    );
    expect(result.sections.map((section) => section.kind)).toEqual([
      "HEADING",
      "PARAGRAPH",
      "HEADING",
      "LIST",
      "CODE",
    ]);
    expect(result.sections[3]?.location).toEqual({
      kind: "MARKDOWN",
      startLine: 6,
      endLine: 7,
      headingPath: ["Policies", "Visits"],
    });
  });

  it("handles skipped Markdown heading levels without sparse provenance", async () => {
    const result = await new MarkdownKnowledgeSourceExtractor().extract(
      artifact(
        "MARKDOWN",
        "text/markdown",
        "### Deep heading\n\nBody\n\n#### Child heading\n\nChild body",
      ),
    );
    expect(result.sections[1]?.location).toMatchObject({
      headingPath: ["Deep heading"],
    });
    expect(result.sections[3]?.location).toMatchObject({
      headingPath: ["Deep heading", "Child heading"],
    });
  });

  it("extracts structured FAQs with one-based entry provenance", async () => {
    const bytes = encodeManualFaqArtifact([
      { question: "When can I visit?", answer: "After confirmation." },
    ]);
    const result = await new ManualFaqKnowledgeSourceExtractor().extract({
      sourceType: "MANUAL_FAQ",
      mediaType: "application/json",
      bytes,
    });
    expect(result.sections).toEqual([
      {
        sectionIndex: 0,
        kind: "FAQ",
        content: "Question: When can I visit?\nAnswer: After confirmation.",
        location: { kind: "MANUAL_FAQ", entryNumber: 1 },
      },
    ]);
  });

  it("extracts text-bearing PDF pages without network resources", async () => {
    const result = await new PdfKnowledgeSourceExtractor().extract({
      sourceType: "PDF",
      mediaType: "application/pdf",
      bytes: buildPdf(["Page one policy", "Page two evidence"]),
    });
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0]).toMatchObject({
      kind: "PAGE",
      content: "Page one policy",
      location: { kind: "PDF", pageNumber: 1 },
    });
    expect(result.sections[1]).toMatchObject({
      content: "Page two evidence",
      location: { kind: "PDF", pageNumber: 2 },
    });
  });

  it("maps malformed, OCR-only, and over-page-limit PDFs to safe codes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expectFailureCode(
        new PdfKnowledgeSourceExtractor().extract({
          sourceType: "PDF",
          mediaType: "application/pdf",
          bytes: new TextEncoder().encode("%PDF-not-valid raw secret"),
        }),
        "KNOWLEDGE_PDF_INVALID",
      );
      await expectFailureCode(
        new PdfKnowledgeSourceExtractor().extract({
          sourceType: "PDF",
          mediaType: "application/pdf",
          bytes: buildPdf([""]),
        }),
        "KNOWLEDGE_PDF_HAS_NO_EXTRACTABLE_TEXT",
      );
      await expectFailureCode(
        new PdfKnowledgeSourceExtractor().extract({
          sourceType: "PDF",
          mediaType: "application/pdf",
          bytes: buildPdf(
            Array.from({ length: MAX_KNOWLEDGE_PDF_PAGES + 1 }, () => "x"),
          ),
        }),
        "KNOWLEDGE_PDF_PAGE_LIMIT_EXCEEDED",
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

function artifact(
  sourceType: "TEXT" | "MARKDOWN",
  mediaType: "text/plain" | "text/markdown",
  value: string,
): KnowledgeArtifact {
  return { sourceType, mediaType, bytes: new TextEncoder().encode(value) };
}

async function expectFailureCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await promise;
    throw new Error("Expected an ApplicationFailure");
  } catch (error) {
    expect(isApplicationFailure(error)).toBe(true);
    if (isApplicationFailure(error)) {
      expect(error.code).toBe(code);
      expect(error.safeMessage).not.toContain("raw secret");
      expect(JSON.stringify(error.details ?? {})).not.toContain("raw secret");
    }
  }
}

function buildPdf(pageTexts: readonly string[]): Uint8Array {
  const pageObjectNumbers = pageTexts.map((_, index) => 3 + index * 2);
  const fontObjectNumber = 3 + pageTexts.length * 2;
  const objects = new Map<number, string>();
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objects.set(
    2,
    `<< /Type /Pages /Kids [${pageObjectNumbers.map((value) => `${String(value)} 0 R`).join(" ")}] /Count ${String(pageTexts.length)} >>`,
  );
  for (const [index, text] of pageTexts.entries()) {
    const pageObject = pageObjectNumbers[index] ?? 3;
    const streamObject = pageObject + 1;
    const stream =
      text.length === 0
        ? ""
        : `BT /F1 12 Tf 72 720 Td (${escapePdfText(text)}) Tj ET`;
    objects.set(
      pageObject,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${String(fontObjectNumber)} 0 R >> >> /Contents ${String(streamObject)} 0 R >>`,
    );
    objects.set(
      streamObject,
      `<< /Length ${String(new TextEncoder().encode(stream).byteLength)} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.set(
    fontObjectNumber,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  );

  let pdf = "%PDF-1.4\n";
  const offsets = new Map<number, number>();
  for (
    let objectNumber = 1;
    objectNumber <= fontObjectNumber;
    objectNumber += 1
  ) {
    offsets.set(objectNumber, new TextEncoder().encode(pdf).byteLength);
    pdf += `${String(objectNumber)} 0 obj\n${objects.get(objectNumber) ?? ""}\nendobj\n`;
  }
  const xrefOffset = new TextEncoder().encode(pdf).byteLength;
  pdf += `xref\n0 ${String(fontObjectNumber + 1)}\n`;
  pdf += "0000000000 65535 f \n";
  for (
    let objectNumber = 1;
    objectNumber <= fontObjectNumber;
    objectNumber += 1
  ) {
    pdf += `${String(offsets.get(objectNumber) ?? 0).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${String(fontObjectNumber + 1)} /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

function escapePdfText(value: string): string {
  return value.replace(/([\\()])/gu, "\\$1");
}
