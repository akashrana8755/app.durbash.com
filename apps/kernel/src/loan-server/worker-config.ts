export type LoanProcessRole =
  "combined" | "api" | "messaging-worker" | "document-worker";
export interface LoanWorkerConfig {
  role: LoanProcessRole;
  responseConcurrency: number;
  pollMs: number;
  launchBatchSize: number;
  aiRequestsPerMinute: number;
  aiTokensPerMinute: number;
  sendsPerSecond: number;
}
export function loadLoanWorkerConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanWorkerConfig {
  const role = env["LOAN_PROCESS_ROLE"] ?? "combined";
  if (
    !["combined", "api", "messaging-worker", "document-worker"].includes(role)
  )
    throw new Error("Invalid LOAN_PROCESS_ROLE");
  const integer = (
    name: string,
    fallback: number,
    min: number,
    max: number,
  ) => {
    const raw = env[name] ?? String(fallback);
    const value = Number(raw);
    if (
      !/^\d+$/u.test(raw) ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      throw new Error(`Invalid ${name}`);
    return value;
  };
  return {
    role: role as LoanProcessRole,
    // Multiple workers remain opt-in until dependency/dispatch races are tested.
    responseConcurrency: integer("LOAN_RESPONSE_CONCURRENCY", 1, 1, 32),
    pollMs: integer("LOAN_WORKER_POLL_MS", 1000, 100, 30000),
    launchBatchSize: integer("LOAN_LAUNCH_BATCH_SIZE", 10, 1, 10),
    aiRequestsPerMinute: integer("LOAN_AI_REQUESTS_PER_MINUTE", 60, 1, 100000),
    aiTokensPerMinute: integer(
      "LOAN_AI_TOKENS_PER_MINUTE",
      600000,
      16384,
      1000000000,
    ),
    sendsPerSecond: integer("LOAN_SENDS_PER_SECOND", 5, 1, 1000),
  };
}
