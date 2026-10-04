import { describe, expect, it } from "vitest";
import { loadLoanWorkerConfig } from "./worker-config.js";

describe("loan worker configuration", () => {
  it("keeps production parallelism opt-in with bounded defaults", () => {
    expect(loadLoanWorkerConfig({})).toEqual({
      role: "combined",
      responseConcurrency: 1,
      pollMs: 1000,
      launchBatchSize: 10,
      aiRequestsPerMinute: 60,
      aiTokensPerMinute: 600000,
      sendsPerSecond: 5,
    });
  });
  it.each(["combined", "api", "messaging-worker", "document-worker"])(
    "supports explicit %s process role",
    (role) => {
      expect(loadLoanWorkerConfig({ LOAN_PROCESS_ROLE: role }).role).toBe(role);
    },
  );
  it("accepts a bounded local parallel worker configuration", () => {
    expect(
      loadLoanWorkerConfig({
        LOAN_PROCESS_ROLE: "messaging-worker",
        LOAN_RESPONSE_CONCURRENCY: "4",
        LOAN_WORKER_POLL_MS: "250",
        LOAN_LAUNCH_BATCH_SIZE: "3",
        LOAN_AI_REQUESTS_PER_MINUTE: "100",
        LOAN_AI_TOKENS_PER_MINUTE: "800000",
        LOAN_SENDS_PER_SECOND: "1",
      }),
    ).toMatchObject({
      responseConcurrency: 4,
      pollMs: 250,
      launchBatchSize: 3,
      aiRequestsPerMinute: 100,
      aiTokensPerMinute: 800000,
      sendsPerSecond: 1,
    });
  });
  it.each([
    { LOAN_PROCESS_ROLE: "worker" },
    { LOAN_RESPONSE_CONCURRENCY: "0" },
    { LOAN_RESPONSE_CONCURRENCY: "33" },
    { LOAN_RESPONSE_CONCURRENCY: "1.5" },
    { LOAN_WORKER_POLL_MS: "99" },
    { LOAN_WORKER_POLL_MS: "30001" },
    { LOAN_LAUNCH_BATCH_SIZE: "11" },
    { LOAN_AI_REQUESTS_PER_MINUTE: "1e3" },
    { LOAN_AI_TOKENS_PER_MINUTE: "16383" },
    { LOAN_SENDS_PER_SECOND: "NaN" },
  ])("rejects invalid settings %j", (env) => {
    expect(() => loadLoanWorkerConfig(env)).toThrow(/^Invalid LOAN_/);
  });
});
