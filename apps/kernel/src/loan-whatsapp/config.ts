export interface WhapReceivingAccount {
  readonly accountId: string;
  readonly workspaceId: string;
}

export interface LoanWhatsappConfig {
  readonly enabled: true;
  readonly provider: "whap";
  readonly baseUrl: string;
  /** Private local Whap UI document bridge; no production provider URL. */
  readonly documentBaseUrl?: string;
  readonly webhookSecret: string;
  readonly accounts: readonly WhapReceivingAccount[];
  readonly requestTimeoutMs: number;
}

/** No public hostnames, redirects, credentials, or provider API endpoints. */
export function localWhapBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("WHAP_BASE_URL must be an HTTP loopback URL");
  }
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error(
      "WHAP_BASE_URL must be an HTTP loopback origin without credentials, query, or path",
    );
  }
  // Avoid resolving a hostname at request time.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

export function loadLoanWhatsappConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LoanWhatsappConfig | undefined {
  const enabled = env["LOAN_WHATSAPP_ENABLED"];
  if (enabled === undefined || enabled === "false") return undefined;
  if (enabled !== "true")
    throw new Error("LOAN_WHATSAPP_ENABLED must be true or false");
  if (env["NODE_ENV"] === "production")
    throw new Error("Whap simulator cannot run in production");
  if (env["LOAN_WHATSAPP_PROVIDER"] !== "whap") {
    throw new Error("LOAN_WHATSAPP_PROVIDER must explicitly be whap");
  }
  const baseUrl = localWhapBaseUrl(
    env["WHAP_BASE_URL"] ?? "http://127.0.0.1:3010",
  );
  const webhookSecret = env["WHAP_WEBHOOK_SECRET"] ?? "";
  if (
    Buffer.byteLength(webhookSecret, "utf8") < 32 ||
    Buffer.byteLength(webhookSecret, "utf8") > 1024
  ) {
    throw new Error("WHAP_WEBHOOK_SECRET must contain 32–1024 bytes");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(env["WHAP_ACCOUNTS_JSON"] ?? "null");
  } catch {
    throw new Error(
      "WHAP_ACCOUNTS_JSON must be a JSON array of receiving accounts",
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 20) {
    throw new Error("WHAP_ACCOUNTS_JSON must contain 1–20 receiving accounts");
  }
  const accountIds = new Set<string>();
  const accounts = parsed.map((candidate: unknown): WhapReceivingAccount => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error("Invalid Whap receiving account");
    }
    const row = candidate as Record<string, unknown>;
    const accountId = row["accountId"];
    const workspaceId = row["workspaceId"];
    if (
      typeof accountId !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/u.test(accountId) ||
      typeof workspaceId !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/u.test(workspaceId) ||
      accountIds.has(accountId)
    ) {
      throw new Error(
        "Whap accounts require valid IDs and a unique account-to-workspace mapping",
      );
    }
    accountIds.add(accountId);
    return Object.freeze({ accountId, workspaceId });
  });
  const timeout = env["WHAP_REQUEST_TIMEOUT_MS"] ?? "3000";
  if (
    !/^\d+$/u.test(timeout) ||
    Number(timeout) < 100 ||
    Number(timeout) > 10_000
  ) {
    throw new Error(
      "WHAP_REQUEST_TIMEOUT_MS must be an integer between 100 and 10000",
    );
  }
  return Object.freeze({
    enabled: true,
    provider: "whap",
    baseUrl,
    ...(env["WHAP_DOCUMENT_BASE_URL"]
      ? { documentBaseUrl: localWhapBaseUrl(env["WHAP_DOCUMENT_BASE_URL"]) }
      : {}),
    webhookSecret,
    accounts: Object.freeze(accounts),
    requestTimeoutMs: Number(timeout),
  });
}
