export interface LoanWhatsappCloudConfig {
  readonly encryptionKey?: Buffer;
  readonly graphVersion: string;
  readonly publicWebhookBaseUrl?: string;
  readonly allowLive: boolean;
  readonly runtimeAvailable?: boolean;
}
export const LOAN_WHATSAPP_CLOUD_WEBHOOK_PATH = "/webhooks/loan-whatsapp/cloud";
export function validMetaId(value: string): boolean {
  return /^[0-9]{1,32}$/u.test(value);
}
export function validCloudSecret(value: string): boolean {
  return /^[^\s]{16,4096}$/u.test(value);
}
export function loadLoanWhatsappCloudConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanWhatsappCloudConfig {
  const encoded =
    env["LOAN_WHATSAPP_CLOUD_ENCRYPTION_KEY"] ||
    env["LOAN_AI_PROVIDER_ENCRYPTION_KEY"] ||
    undefined;
  const encryptionKey = encoded ? Buffer.from(encoded, "base64") : undefined;
  if (
    encoded &&
    (!encryptionKey ||
      encryptionKey.length !== 32 ||
      encryptionKey.toString("base64") !== encoded)
  )
    throw new Error(
      "WhatsApp Cloud encryption key must be a canonical base64-encoded 32-byte secret",
    );
  const graphVersion = env["LOAN_WHATSAPP_CLOUD_GRAPH_VERSION"] ?? "v23.0";
  if (!/^v[0-9]{2}\.0$/u.test(graphVersion))
    throw new Error(
      "LOAN_WHATSAPP_CLOUD_GRAPH_VERSION must be a version such as v23.0",
    );
  const base = env["LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL"] || undefined;
  let publicWebhookBaseUrl: string | undefined;
  if (base) {
    try {
      const url = new URL(base);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/"
      )
        throw new Error();
      publicWebhookBaseUrl = url.origin;
    } catch {
      throw new Error(
        "LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL must be a public HTTPS origin without credentials or path",
      );
    }
  }
  const live = env["LOAN_WHATSAPP_CLOUD_ALLOW_LIVE"];
  if (live !== undefined && live !== "true" && live !== "false")
    throw new Error("LOAN_WHATSAPP_CLOUD_ALLOW_LIVE must be true or false");
  return {
    ...(encryptionKey ? { encryptionKey } : {}),
    graphVersion,
    ...(publicWebhookBaseUrl ? { publicWebhookBaseUrl } : {}),
    allowLive: live === "true",
  };
}
