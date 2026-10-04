import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { createHash } from "node:crypto";
import type { LoanDocumentExtractionConfig } from "./extraction-config.js";
import { NativePdfLoanDocumentExtractor } from "./extraction-native.js";
import { OpenAiLoanDocumentExtractor } from "./extraction-openai.js";
import { unclassifiedLoanDocumentData } from "./structured-facts.js";
import {
  LoanDocumentExtractionError,
  validateExtractionInput,
  type LoanDocumentExtractor,
} from "./extraction-types.js";

export * from "./extraction-types.js";
export { NativePdfLoanDocumentExtractor } from "./extraction-native.js";
export { OpenAiLoanDocumentExtractor } from "./extraction-openai.js";

/** Readable PDFs keep native transcription and use one optional text-only classification
 * request. Scans combine OCR/classification. No public URL or Files API upload is used. */
export function createLoanDocumentExtractor(
  config: LoanDocumentExtractionConfig = {},
  dependencies: {
    readonly fetch?: typeof globalThis.fetch;
    readonly telemetry?: LoanTelemetrySink;
  } = {},
): LoanDocumentExtractor {
  if (config.managedOpenai)
    throw new Error(
      "Managed OpenAI extraction requires the workspace credential resolver",
    );
  const native = new NativePdfLoanDocumentExtractor();
  const cloud = config.openai
    ? new OpenAiLoanDocumentExtractor(config.openai, dependencies)
    : undefined;
  const version = createHash("sha256")
    .update(`${native.version}:${cloud?.version ?? "disabled"}`)
    .digest("hex")
    .slice(0, 24);
  return {
    provider: cloud ? "native-pdf-openai" : native.provider,
    version: `loan-extraction-v2:${version}`,
    documentDataSchemaVersion: "loan-document-data-v1",
    async structureExisting(result) {
      if (cloud) return cloud.structureExisting(result);
      return {
        ...result,
        documentData: unclassifiedLoanDocumentData(result.pages),
        needsReview: true,
      };
    },
    async extract(input) {
      validateExtractionInput(input);
      let expectedPages = 1;
      if (input.mimeType === "application/pdf") {
        const inspection = await native.inspect(input);
        if (!inspection.requiresOcr) {
          if (cloud)
            return cloud.structureExisting(
              inspection.result,
              "document-classification",
            );
          return {
            ...inspection.result,
            documentData: unclassifiedLoanDocumentData(inspection.result.pages),
            needsReview: true,
          };
        }
        expectedPages = inspection.result.pages.length;
      }
      if (!cloud)
        throw new LoanDocumentExtractionError(
          "EXTRACTION_PROVIDER_NOT_CONFIGURED",
        );
      return cloud.extract(input, expectedPages);
    },
  };
}
