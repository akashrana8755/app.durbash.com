import { principalId, workspaceId } from "@durbash/shared";
import { isAbsolute, normalize } from "node:path";

export interface LoanServerConfig {
  readonly host: "127.0.0.1" | "::1" | "0.0.0.0";
  readonly port: number;
  readonly databaseUrl: string;
  readonly workspaceId: ReturnType<typeof workspaceId>;
  readonly principalId: ReturnType<typeof principalId>;
  readonly tokenSha256?: string;
  readonly tokenExpiresAt?: number;
  readonly staffEnabled?: boolean;
  readonly automationPrincipalId?: ReturnType<typeof principalId>;
  readonly documentStorageDirectory?: string;
}

const maximumTokenLifetimeMs = 90 * 24 * 60 * 60 * 1000;

/** Dedicated single-workspace deployment; never relaxes kernel startup guards. */
export function loadLoanServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): LoanServerConfig {
  if (env["NODE_ENV"] !== "production") {
    throw new Error("The loan server requires NODE_ENV=production");
  }
  if ((env["KNOWLEDGE_QA_PROVIDER"] ?? "extractive") !== "extractive") {
    throw new Error(
      "The production loan server supports local extractive knowledge drafts only",
    );
  }
  const host = env["HOST"] ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "0.0.0.0"].includes(host)) {
    throw new Error("HOST must be loopback or the private container listener");
  }
  const rawPort = env["PORT"] ?? "3000";
  const port = Number(rawPort);
  if (
    !/^\d+$/.test(rawPort) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  const databaseUrl = required(env, "DATABASE_URL");
  try {
    const parsed = new URL(databaseUrl);
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      decodeURIComponent(parsed.username) !== "durbash_app" ||
      parsed.hostname.length === 0 ||
      parsed.pathname.length < 2
    )
      throw new Error("invalid");
  } catch {
    throw new Error(
      "DATABASE_URL must identify a PostgreSQL database using durbash_app",
    );
  }
  if (![undefined, "false", "true"].includes(env["LOAN_STAFF_ENABLED"]))
    throw new Error("LOAN_STAFF_ENABLED must be true or false");
  const staffEnabled = env["LOAN_STAFF_ENABLED"] === "true";
  const tokenSha256 = staffEnabled
    ? undefined
    : required(env, "LOAN_ACCESS_TOKEN_SHA256");
  if (tokenSha256 !== undefined && !/^[a-f0-9]{64}$/.test(tokenSha256)) {
    throw new Error("LOAN_ACCESS_TOKEN_SHA256 must be a SHA-256 hex digest");
  }
  const expiration = staffEnabled
    ? undefined
    : required(env, "LOAN_ACCESS_TOKEN_EXPIRES_AT");
  const tokenExpiresAt =
    expiration === undefined ? undefined : Date.parse(expiration);
  if (
    expiration !== undefined &&
    tokenExpiresAt !== undefined &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiration) ||
      !Number.isFinite(tokenExpiresAt) ||
      tokenExpiresAt <= now ||
      tokenExpiresAt > now + maximumTokenLifetimeMs)
  ) {
    throw new Error(
      "LOAN_ACCESS_TOKEN_EXPIRES_AT must be a future UTC timestamp within 90 days",
    );
  }
  const configuredPrincipalId = principalId(required(env, "LOAN_PRINCIPAL_ID"));
  const automationPrincipalId = env["LOAN_AUTOMATION_PRINCIPAL_ID"]
    ? principalId(required(env, "LOAN_AUTOMATION_PRINCIPAL_ID"))
    : undefined;
  if (automationPrincipalId === configuredPrincipalId)
    throw new Error(
      "The automation identity must be separate from the staff owner",
    );
  const documentStorageDirectory = env["LOAN_DOCUMENT_STORAGE_DIR"];
  if (
    documentStorageDirectory !== undefined &&
    (!isAbsolute(documentStorageDirectory) ||
      /(?:^|\/)(?:public|static)(?:\/|$)/u.test(
        normalize(documentStorageDirectory),
      ))
  )
    throw new Error("Loan files require an absolute private storage directory");
  return Object.freeze({
    host: host as LoanServerConfig["host"],
    port,
    databaseUrl,
    workspaceId: workspaceId(required(env, "LOAN_WORKSPACE_ID")),
    principalId: configuredPrincipalId,
    ...(staffEnabled ? { staffEnabled: true } : {}),
    ...(tokenSha256 === undefined ? {} : { tokenSha256 }),
    ...(tokenExpiresAt === undefined ? {} : { tokenExpiresAt }),
    ...(automationPrincipalId === undefined ? {} : { automationPrincipalId }),
    ...(documentStorageDirectory === undefined
      ? {}
      : { documentStorageDirectory }),
  });
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value || value.trim() !== value) throw new Error(`${name} is required`);
  return value;
}
