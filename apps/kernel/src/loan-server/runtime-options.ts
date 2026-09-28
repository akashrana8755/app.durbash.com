import { loadLoanAiProviderConfig } from "../loan-ai-provider/config.js";
import { loadLoanDocumentExtractionConfig } from "../loan-documents/extraction-config.js";
import { loadLoanResponseModelConfig } from "../loan-response/model.js";
import { loadLoanStaffConfig } from "../loan-staff/config.js";
import { loadLoanWhatsappCloudConfig } from "../loan-whatsapp-cloud/config.js";
import type { createLoanApplication } from "./application.js";
import type { LoanServerConfig } from "./config.js";

/** Production OCR can process private files before customer messaging is enabled. */
export function loadLoanRuntimeOptions(
  config: LoanServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<Parameters<typeof createLoanApplication>[2]> {
  const staff = loadLoanStaffConfig(env);
  const cloudRuntime = env["LOAN_WHATSAPP_CLOUD_ENABLED"] === "true";
  const response = cloudRuntime ? loadLoanResponseModelConfig(env) : undefined;
  const extraction = loadLoanDocumentExtractionConfig(env);
  const directory =
    staff || cloudRuntime ? config.documentStorageDirectory : undefined;
  if (extraction && (!staff || !config.automationPrincipalId || !directory))
    throw new Error(
      "Document extraction requires staff, an independent automation identity and private files",
    );
  if (
    cloudRuntime &&
    (!staff || !config.automationPrincipalId || !response || !directory)
  )
    throw new Error(
      "Cloud messaging requires staff, automation identity, response model and private files",
    );
  return {
    ...(staff
      ? {
          staff,
          aiProvider: loadLoanAiProviderConfig(env),
          whatsappCloud: loadLoanWhatsappCloudConfig(env),
        }
      : {}),
    ...(response ? { response } : {}),
    ...(extraction ? { extraction } : {}),
    ...(directory ? { documents: { storageDirectory: directory } } : {}),
  };
}
