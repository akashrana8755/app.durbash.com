import { describe, expect, it } from "vitest";
import { loadLoanDocumentExtractionConfig } from "./extraction-config.js";

const openai = {
  LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
  LOAN_DOCUMENT_OCR_PROVIDER: "openai",
  ALLOW_LIVE_LLM: "true",
  OPENAI_API_KEY: "test-placeholder-key-not-a-real-credential",
};
describe("explicit document extraction configuration", () => {
  it("keeps cloud processing disabled by default and supports native PDF only", () => {
    expect(loadLoanDocumentExtractionConfig({})).toBeUndefined();
    expect(
      loadLoanDocumentExtractionConfig({
        LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
      }),
    ).toEqual({});
  });
  it("reuses the private OpenAI key with a pinned model and bounded timeout", () => {
    expect(loadLoanDocumentExtractionConfig(openai)).toEqual({
      openai: {
        apiKey: openai.OPENAI_API_KEY,
        model: "gpt-4.1-mini-2025-04-14",
        timeoutMs: 60000,
      },
    });
    expect(
      loadLoanDocumentExtractionConfig({
        ...openai,
        LOAN_DOCUMENT_OCR_MODEL: "gpt-4.1-2025-04-14",
        LOAN_DOCUMENT_OCR_TIMEOUT_MS: "45000",
      })?.openai,
    ).toMatchObject({ model: "gpt-4.1-2025-04-14", timeoutMs: 45000 });
  });
  it.each([
    { LOAN_DOCUMENT_EXTRACTION_ENABLED: "yes" },
    { LOAN_DOCUMENT_EXTRACTION_ENABLED: "false" },
    { LOAN_DOCUMENT_OCR_PROVIDER: "unknown" },
    { ALLOW_LIVE_LLM: "false" },
    { OPENAI_API_KEY: "" },
    { OPENAI_API_KEY: "contains whitespace and invalid key" },
    { LOAN_DOCUMENT_OCR_MODEL: "unapproved-model" },
    { LOAN_DOCUMENT_OCR_TIMEOUT_MS: "10x" },
    { LOAN_DOCUMENT_OCR_TIMEOUT_MS: "120001" },
  ])("rejects incomplete or unsafe configuration %j", (patch) => {
    expect(() =>
      loadLoanDocumentExtractionConfig({ ...openai, ...patch }),
    ).toThrow();
  });
});
