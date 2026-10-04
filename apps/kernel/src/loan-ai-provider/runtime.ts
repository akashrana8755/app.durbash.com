import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { applicationFailure } from "@durbash/shared";
import type { LoanResponseModel } from "../loan-response/contracts.js";
import { OpenAiLoanResponseModel } from "../loan-response/model.js";
import { createLoanDocumentExtractor } from "../loan-documents/extraction.js";
import type { LoanDocumentExtractionEngine } from "../loan-documents/contracts.js";
import type { LoanAiRuntimeCredentials } from "./contracts.js";

export type LoanAiCredentialResolver = () => Promise<
  LoanAiRuntimeCredentials | undefined
>;

/** Capture one immutable credential snapshot for a model round, including repair.
 * Subsequent rounds see committed owner changes without restarting the server. */
export function createManagedLoanResponseModel(
  resolve: LoanAiCredentialResolver,
  timeoutMs: number,
  dependencies: {
    fetch?: typeof globalThis.fetch;
    telemetry?: LoanTelemetrySink;
  } = {},
): LoanResponseModel {
  return {
    async generate(context, continuation) {
      const settings = await resolve();
      if (!settings)
        throw applicationFailure({
          code: "LOAN_RESPONSE_PROVIDER_NOT_CONFIGURED",
          category: "DEPENDENCY",
          retryable: false,
          safeMessage:
            "An Owner must configure the AI provider before automated replies can run.",
        });
      return new OpenAiLoanResponseModel({
        apiKey: settings.apiKey,
        model: settings.conversationModel,
        timeoutMs,
        ...dependencies,
      }).generate(context, continuation);
    },
  };
}

/** Called once per extraction worker batch. Its recipe/version and credential
 * remain consistent through claim, extraction and result publication. */
export function createManagedLoanDocumentExtractor(
  settings: LoanAiRuntimeCredentials | undefined,
  timeoutMs: number,
  dependencies: {
    fetch?: typeof globalThis.fetch;
    telemetry?: LoanTelemetrySink;
  } = {},
): LoanDocumentExtractionEngine {
  return createLoanDocumentExtractor(
    settings
      ? {
          openai: {
            apiKey: settings.apiKey,
            model: settings.documentModel,
            timeoutMs,
          },
        }
      : {},
    dependencies,
  );
}
