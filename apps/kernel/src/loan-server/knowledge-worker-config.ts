import { principalId, workspaceId } from "@durbash/shared";

export interface LoanKnowledgeWorkerConfig {
  readonly databaseUrl: string;
  readonly workspaceId: ReturnType<typeof workspaceId>;
  readonly principalId: ReturnType<typeof principalId>;
  readonly pollIntervalMs: number;
}

export function loadLoanKnowledgeWorkerConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanKnowledgeWorkerConfig {
  if (env["NODE_ENV"] !== "production") {
    throw new Error(
      "The knowledge publication worker requires production mode",
    );
  }
  const databaseUrl = required(env, "WORKER_DATABASE_URL");
  try {
    const parsed = new URL(databaseUrl);
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      decodeURIComponent(parsed.username) !== "durbash_worker" ||
      !parsed.hostname ||
      parsed.pathname.length < 2
    )
      throw new Error("invalid");
  } catch {
    throw new Error("WORKER_DATABASE_URL must use the durbash_worker role");
  }
  const interval = env["LOAN_KNOWLEDGE_POLL_INTERVAL_MS"] ?? "1000";
  const pollIntervalMs = Number(interval);
  if (
    !/^\d+$/.test(interval) ||
    !Number.isSafeInteger(pollIntervalMs) ||
    pollIntervalMs < 250 ||
    pollIntervalMs > 30_000
  ) {
    throw new Error(
      "Knowledge polling must be between 250 and 30000 milliseconds",
    );
  }
  return {
    databaseUrl,
    workspaceId: workspaceId(required(env, "LOAN_WORKSPACE_ID")),
    principalId: principalId(
      required(env, "LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID"),
    ),
    pollIntervalMs,
  };
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value || value.trim() !== value) throw new Error(`${key} is required`);
  return value;
}
