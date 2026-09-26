import { createHash } from "node:crypto";
import type { LoanDocumentExtractionConfig } from "./extraction-config.js";
import { NativePdfLoanDocumentExtractor } from "./extraction-native.js";
import { OpenAiLoanDocumentExtractor } from "./extraction-openai.js";
import {
  LoanDocumentExtractionError,
  validateExtractionInput,
  type LoanDocumentExtractor,
} from "./extraction-types.js";

export * from "./extraction-types.js";
export { NativePdfLoanDocumentExtractor } from "./extraction-native.js";
export { OpenAiLoanDocumentExtractor } from "./extraction-openai.js";

/** No cloud request is made for a fully readable PDF. Source bytes never leave this
 * adapter through a URL, a Files API upload, logging, or a tool invocation. */
export function createLoanDocumentExtractor(
  config: LoanDocumentExtractionConfig = {},
  dependencies: { readonly fetch?: typeof globalThis.fetch } = {},
): LoanDocumentExtractor {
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
    version: `loan-extraction-v1:${version}`,
    async extract(input) {
      validateExtractionInput(input);
      let expectedPages = 1;
      if (input.mimeType === "application/pdf") {
        const inspection = await native.inspect(input);
        if (!inspection.requiresOcr) return inspection.result;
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
