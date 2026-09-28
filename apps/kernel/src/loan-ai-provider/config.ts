import { OPENAI_STATELESS_RESPONSES_MODELS } from "@durbash/llm";
export interface LoanAiProviderConfig {
  readonly encryptionKey?: Buffer;
  readonly fallbackApiKey?: string;
  readonly fallbackConversationModel: string;
  readonly fallbackDocumentModel: string;
  readonly allowLive: boolean;
}
export function validApiKey(value: string): boolean {
  return /^[^\s]{20,4096}$/u.test(value);
}
export function validModel(value: string): boolean {
  return (OPENAI_STATELESS_RESPONSES_MODELS as readonly string[]).includes(
    value,
  );
}
export function loadLoanAiProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanAiProviderConfig {
  const encoded = env["LOAN_AI_PROVIDER_ENCRYPTION_KEY"] || undefined;
  const encryptionKey = encoded ? Buffer.from(encoded, "base64") : undefined;
  if (
    encoded !== undefined &&
    (!encryptionKey ||
      encryptionKey.length !== 32 ||
      encryptionKey.toString("base64") !== encoded)
  )
    throw new Error(
      "LOAN_AI_PROVIDER_ENCRYPTION_KEY must be a canonical base64-encoded 32-byte secret",
    );
  const fallbackApiKey = env["OPENAI_API_KEY"] || undefined;
  const fallbackConversationModel =
    env["LOAN_RESPONSE_MODEL"] ?? "gpt-4.1-mini-2025-04-14";
  const fallbackDocumentModel =
    env["LOAN_DOCUMENT_OCR_MODEL"] ?? "gpt-4.1-mini-2025-04-14";
  if (
    (fallbackApiKey && !validApiKey(fallbackApiKey)) ||
    !validModel(fallbackConversationModel) ||
    !validModel(fallbackDocumentModel)
  )
    throw new Error("Invalid OpenAI provider fallback configuration");
  return {
    ...(encryptionKey ? { encryptionKey } : {}),
    ...(fallbackApiKey ? { fallbackApiKey } : {}),
    fallbackConversationModel,
    fallbackDocumentModel,
    allowLive: env["ALLOW_LIVE_LLM"] === "true",
  };
}
