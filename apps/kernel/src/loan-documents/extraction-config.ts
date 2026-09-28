import { OPENAI_STATELESS_RESPONSES_MODELS } from "@durbash/llm";

export interface LoanDocumentExtractionConfig {
  readonly managedOpenai?: { readonly timeoutMs: number };
  readonly openai?: {
    readonly apiKey: string;
    readonly model: string;
    readonly timeoutMs: number;
  };
}

/** OCR is an explicit opt-in. Readable PDFs do not require a cloud provider. */
export function loadLoanDocumentExtractionConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanDocumentExtractionConfig | undefined {
  const enabled = env["LOAN_DOCUMENT_EXTRACTION_ENABLED"];
  if (enabled !== undefined && enabled !== "true" && enabled !== "false")
    throw new Error("LOAN_DOCUMENT_EXTRACTION_ENABLED must be true or false");
  const provider = env["LOAN_DOCUMENT_OCR_PROVIDER"] ?? "disabled";
  if (provider !== "disabled" && provider !== "openai")
    throw new Error("Unsupported loan document OCR provider");
  if (enabled !== "true") {
    if (provider !== "disabled")
      throw new Error("Enable document extraction before configuring OCR");
    return undefined;
  }
  if (provider === "disabled") return Object.freeze({});
  if (env["ALLOW_LIVE_LLM"] !== "true")
    throw new Error("OpenAI document extraction requires ALLOW_LIVE_LLM=true");
  const apiKey = env["OPENAI_API_KEY"] ?? "";
  const managed =
    env["LOAN_STAFF_ENABLED"] === "true" &&
    Boolean(env["LOAN_AI_PROVIDER_ENCRYPTION_KEY"]);
  const model = env["LOAN_DOCUMENT_OCR_MODEL"] ?? "gpt-4.1-mini-2025-04-14";
  const timeout = env["LOAN_DOCUMENT_OCR_TIMEOUT_MS"] ?? "60000";
  if (
    (!managed && !/^[^\s]{20,4096}$/u.test(apiKey)) ||
    !(OPENAI_STATELESS_RESPONSES_MODELS as readonly string[]).includes(model) ||
    !/^\d+$/u.test(timeout) ||
    Number(timeout) < 1000 ||
    Number(timeout) > 120000
  )
    throw new Error(
      "OpenAI extraction requires an API key, an approved pinned model and a timeout between 1000 and 120000ms",
    );
  if (managed)
    return Object.freeze({
      managedOpenai: Object.freeze({ timeoutMs: Number(timeout) }),
    });
  return Object.freeze({
    openai: Object.freeze({ apiKey, model, timeoutMs: Number(timeout) }),
  });
}
