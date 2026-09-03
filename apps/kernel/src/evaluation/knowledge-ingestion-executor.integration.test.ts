import path from "node:path";

import pg from "pg";
import {
  loadScenarios,
  runEvaluation,
  type ScenarioObservation,
} from "@durbash/evaluation";
import { describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import { loadTestConfig, workspaceB } from "../testing/test-environment.js";
import { authorizeKernelEvaluation } from "./evaluation-safety.js";
import {
  createKernelKnowledgeIngestionPhase10V1Executor,
  KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
} from "./knowledge-ingestion-executor.js";
import { KERNEL_PHASE5_VERSION_METADATA } from "./phase5-version-metadata.js";

const config = loadTestConfig();
const rawContent =
  "__DURBASH_CANARY_PHASE10_INGESTION_0001__ The saffronlantern access policy requires current identity verification before entry.";
const rawQuery = "saffronlantern identity verification";

function evaluationAuthorization() {
  return authorizeKernelEvaluation({
    NODE_ENV: "test",
    ALLOW_KERNEL_EVALUATION_MUTATIONS: "true",
    EVALUATION_DATABASE_URL: config.database.migrationUrl!,
  });
}

describe("Phase 10 durable Knowledge ingestion evaluator integration", () => {
  it("runs admission, exact work, publication, polling, and retrieval without retaining raw report evidence", async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) =>
        scenario.environment.adapter ===
        KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
    );
    expect(scenarios).toHaveLength(1);
    const observations: ScenarioObservation[] = [];
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-knowledge-phase10-integration",
      suite_version: "1",
      executors: {
        [KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER]:
          createKernelKnowledgeIngestionPhase10V1Executor(
            config,
            evaluationAuthorization(),
          ),
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
      on_observation: ({ observation }) => {
        observations.push(structuredClone(observation));
      },
    });

    expect(
      report.status,
      JSON.stringify({ report, observations }, null, 2),
    ).toBe("PASS");
    expect(report.summary).toMatchObject({
      total: 1,
      passed: 1,
      failed: 0,
      errors: 0,
      runs_total: 2,
      runs_passed: 2,
    });
    expect(
      new Set(report.scenarios[0]?.runs.map((run) => run.observation_sha256)),
    ).toHaveLength(1);
    expect(observations).toHaveLength(2);
    const serializedEvidence = JSON.stringify({ report, observations });
    expect(serializedEvidence).not.toContain(rawContent);
    expect(serializedEvidence).not.toContain(rawQuery);
    expect(serializedEvidence).not.toContain("saffronlantern");
    expect(serializedEvidence).not.toContain("__DURBASH_CANARY_");

    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const residue = await owner.query<{ residue_count: number }>(
        `SELECT (
           (SELECT pg_catalog.count(*)
              FROM knowledge.sources
             WHERE workspace_id = $1::uuid
               AND title LIKE '__durbash_eval__:kernel.knowledge-ingestion@1:%')
           +
           (SELECT pg_catalog.count(*)
              FROM infra.idempotency_keys
             WHERE workspace_id = $1::uuid
               AND idempotency_key LIKE
                 '__durbash_eval__:kernel.knowledge-ingestion@1:%')
           +
           (SELECT pg_catalog.count(*)
              FROM conversation.conversations
             WHERE workspace_id = $1::uuid
               AND channel_thread_key LIKE
                 '__durbash_eval__:kernel.knowledge-ingestion@1:%')
         )::integer AS residue_count`,
        [workspaceB],
      );
      expect(residue.rows[0]?.residue_count).toBe(0);
    } finally {
      await owner.query("ROLLBACK");
      await owner.end();
    }
  });
});
