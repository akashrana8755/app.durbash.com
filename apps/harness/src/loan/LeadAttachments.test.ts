import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExtractionReview } from "./LeadAttachments";
import type { ExtractionMetadata } from "./lead-attachments-api";

const extraction: ExtractionMetadata = {
  status: "EXTRACTED",
  provider: "native-pdf",
  providerVersion: "native-v1",
  sha256: "a".repeat(64),
  attempts: 1,
  retryable: false,
  errorCode: null,
  completedAt: "2026-09-26T12:00:00Z",
  preview: "Salary document",
  warnings: ["<script>not instructions</script>"],
  pages: [
    {
      pageNumber: 2,
      text: "<img src=x onerror=bad()>Gross salary: 120000",
      confidence: null,
    },
  ],
  fields: [
    { label: "Gross salary", value: "120000", pageNumber: 2, confidence: null },
    { label: "Net salary", value: "98000", pageNumber: 2, confidence: null },
  ],
};
describe("extraction review presentation", () => {
  it("escapes source text, retains gross/net labels, and does not invent scores or verification", () => {
    const html = renderToStaticMarkup(
      createElement(ExtractionReview, { extraction }),
    );
    expect(html).toContain("Extraction is not verification");
    expect(html).toContain("Gross salary");
    expect(html).toContain("Net salary");
    expect(html).toContain("Page 2");
    expect(html).toContain("Native PDF");
    expect(html).toContain("&lt;script&gt;not instructions&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Provider confidence");
    expect(html).not.toContain("%");
    expect(html).not.toContain("Verified");
  });
  it("shows confidence only where a provider supplied it and bounds long text previews", () => {
    const html = renderToStaticMarkup(
      createElement(ExtractionReview, {
        extraction: {
          ...extraction,
          pages: [{ pageNumber: 1, text: "x".repeat(11000), confidence: 0.91 }],
          fields: [
            { ...extraction.fields[0]!, confidence: 0.83 },
            extraction.fields[1]!,
          ],
        },
      }),
    );
    expect(html).toContain("83%");
    expect(html).toContain("91%");
    expect(html).toContain("Not reported");
    expect(html).toContain("Preview shortened");
    expect(html).not.toContain("x".repeat(10001));
  });
});
