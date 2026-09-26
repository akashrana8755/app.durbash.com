import { describe, expect, it } from "vitest";
import { loadLoanKnowledgeWorkerConfig } from "./knowledge-worker-config.js";

const env = {
  NODE_ENV: "production",
  WORKER_DATABASE_URL: "postgres://durbash_worker:private@postgres/loans",
  LOAN_WORKSPACE_ID: "f1234567-1234-4234-8234-123456789012",
  LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID: "f1234567-1234-4234-8234-123456789013",
};
describe("dedicated knowledge publication config", () => {
  it("needs only a worker connection and scoped service identity", () => {
    expect(loadLoanKnowledgeWorkerConfig(env)).toMatchObject({
      pollIntervalMs: 1000,
      workspaceId: env.LOAN_WORKSPACE_ID,
      principalId: env.LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID,
    });
  });
  it("rejects development mode, privileged connections and unbounded polling", () => {
    expect(() =>
      loadLoanKnowledgeWorkerConfig({ ...env, NODE_ENV: "development" }),
    ).toThrow();
    expect(() =>
      loadLoanKnowledgeWorkerConfig({
        ...env,
        WORKER_DATABASE_URL: "postgres://durbash_owner@postgres/loans",
      }),
    ).toThrow();
    expect(() =>
      loadLoanKnowledgeWorkerConfig({
        ...env,
        LOAN_KNOWLEDGE_POLL_INTERVAL_MS: "0",
      }),
    ).toThrow();
    expect(() =>
      loadLoanKnowledgeWorkerConfig({
        ...env,
        LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID: "",
      }),
    ).toThrow();
  });
});
