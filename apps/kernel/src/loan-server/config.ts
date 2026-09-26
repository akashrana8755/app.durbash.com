import { principalId, workspaceId } from "@durbash/shared";

export interface LoanServerConfig {
  readonly host: "127.0.0.1" | "::1" | "0.0.0.0";
  readonly port: number;
  readonly databaseUrl: string;
  readonly workspaceId: ReturnType<typeof workspaceId>;
  readonly principalId: ReturnType<typeof principalId>;
  readonly tokenSha256: string;
  readonly tokenExpiresAt: number;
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
  const tokenSha256 = required(env, "LOAN_ACCESS_TOKEN_SHA256");
  if (!/^[a-f0-9]{64}$/.test(tokenSha256)) {
    throw new Error("LOAN_ACCESS_TOKEN_SHA256 must be a SHA-256 hex digest");
  }
  const expiration = required(env, "LOAN_ACCESS_TOKEN_EXPIRES_AT");
  const tokenExpiresAt = Date.parse(expiration);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiration) ||
    !Number.isFinite(tokenExpiresAt) ||
    tokenExpiresAt <= now ||
    tokenExpiresAt > now + maximumTokenLifetimeMs
  ) {
    throw new Error(
      "LOAN_ACCESS_TOKEN_EXPIRES_AT must be a future UTC timestamp within 90 days",
    );
  }
  return Object.freeze({
    host: host as LoanServerConfig["host"],
    port,
    databaseUrl,
    workspaceId: workspaceId(required(env, "LOAN_WORKSPACE_ID")),
    principalId: principalId(required(env, "LOAN_PRINCIPAL_ID")),
    tokenSha256,
    tokenExpiresAt,
  });
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value || value.trim() !== value) throw new Error(`${name} is required`);
  return value;
}
