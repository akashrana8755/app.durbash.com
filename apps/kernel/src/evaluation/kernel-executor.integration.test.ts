import { randomUUID } from "node:crypto";
import path from "node:path";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadScenarios, runEvaluation } from "@durbash/evaluation";

import { repositoryRoot } from "../database/paths.js";
import {
  createKernelToolPhase4V1Executor,
  KERNEL_TOOL_PHASE4_ADAPTER,
} from "./action-executor.js";
import {
  createKernelContextPhase2V1Executor,
  KERNEL_CONTEXT_PHASE2_ADAPTER,
} from "./context-executor.js";
import {
  createKernelChannelPhase12V1Executor,
  KERNEL_CHANNEL_PHASE12_ADAPTER,
} from "./channel-executor.js";
import {
  loadTestConfig,
  principalA,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";
import { authorizeKernelEvaluation } from "./evaluation-safety.js";
import {
  createKernelPhase0V1Executor,
  KERNEL_PHASE0_ADAPTER,
} from "./kernel-executor.js";
import {
  createKernelKnowledgePhase9V1Executor,
  KERNEL_KNOWLEDGE_PHASE9_ADAPTER,
} from "./knowledge-executor.js";
import {
  createKernelKnowledgeIngestionPhase10V1Executor,
  KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
} from "./knowledge-ingestion-executor.js";
import {
  createKernelPhase5V1Executor,
  KERNEL_PHASE5_ADAPTER,
} from "./phase5-executor.js";
import {
  KERNEL_TRACE_EVIDENCE_JUDGE,
  kernelTraceEvidenceJudge,
} from "./phase5-judge.js";
import { KERNEL_PHASE5_VERSION_METADATA } from "./phase5-version-metadata.js";
import {
  createKernelStatePhase3V1Executor,
  KERNEL_STATE_PHASE3_ADAPTER,
} from "./state-executor.js";
import { clearFoundationProbeEvaluationState } from "../testing/evaluation-database.js";

const config = loadTestConfig();
const migrationUrl = config.database.migrationUrl!;
const unrelatedJobId = "00000000-0000-7000-8000-000000000860";
const unrelatedEventId = "00000000-0000-7000-8000-000000000861";

function evaluationAuthorization() {
  return authorizeKernelEvaluation({
    NODE_ENV: "test",
    ALLOW_KERNEL_EVALUATION_MUTATIONS: "true",
    EVALUATION_DATABASE_URL: migrationUrl,
  });
}

async function removeCanaries(): Promise<void> {
  const owner = new pg.Client({ connectionString: migrationUrl });
  await owner.connect();
  try {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    await owner.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1 AND event_id = $2::uuid`,
      [workspaceA, unrelatedEventId],
    );
    await owner.query(
      `DELETE FROM infra.jobs
        WHERE workspace_id = $1 AND job_id = $2::uuid`,
      [workspaceA, unrelatedJobId],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  } finally {
    await owner.end();
  }
}

describe("kernel evaluation database isolation", () => {
  beforeAll(removeCanaries);
  afterAll(removeCanaries);

  it("processes exact evaluation IDs without mutating concurrent unrelated work", async () => {
    const app = new pg.Client({ connectionString: config.database.url });
    await app.connect();
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await app.query(
        `INSERT INTO infra.jobs (
           workspace_id, job_id, queue_name, partition_key, job_type,
           payload_version, payload, max_attempts
         ) VALUES ($1, $2, 'foundation', 'evaluation-isolation-canary',
                   'foundation.noop', 1,
                   '{"requestHash":"0000000000000000000000000000000000000000000000000000000000000000"}'::jsonb,
                   3)`,
        [workspaceA, unrelatedJobId],
      );
      await app.query(
        `INSERT INTO infra.outbox_events (
           workspace_id, event_id, event_version, event_type,
           aggregate_type, aggregate_id, aggregate_version, payload,
           trace_id, correlation_id, max_attempts
         ) VALUES ($1, $2, 1, 'foundation.probe.accepted',
                   'foundation_probe', $3, 1,
                   pg_catalog.jsonb_build_object('jobId', $3::text),
                   $2::uuid::text, 'evaluation-isolation-canary', 3)`,
        [workspaceA, unrelatedEventId, unrelatedJobId],
      );
      await app.query("COMMIT");
    } finally {
      await app.end();
    }

    const authorization = evaluationAuthorization();
    const scenarios = await loadScenarios(
      path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
    );
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-isolation-integration",
      suite_version: "1",
      executors: {
        [KERNEL_PHASE0_ADAPTER]: createKernelPhase0V1Executor(
          config,
          authorization,
        ),
        [KERNEL_KNOWLEDGE_PHASE9_ADAPTER]:
          createKernelKnowledgePhase9V1Executor(),
        [KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER]:
          createKernelKnowledgeIngestionPhase10V1Executor(
            config,
            authorization,
          ),
        [KERNEL_CHANNEL_PHASE12_ADAPTER]: createKernelChannelPhase12V1Executor(
          config,
          authorization,
        ),
        [KERNEL_CONTEXT_PHASE2_ADAPTER]: createKernelContextPhase2V1Executor(),
        [KERNEL_STATE_PHASE3_ADAPTER]: createKernelStatePhase3V1Executor(),
        [KERNEL_TOOL_PHASE4_ADAPTER]: createKernelToolPhase4V1Executor(),
        [KERNEL_PHASE5_ADAPTER]: createKernelPhase5V1Executor(),
      },
      judges: {
        [KERNEL_TRACE_EVIDENCE_JUDGE]: kernelTraceEvidenceJudge,
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
    });
    expect(report.status).toBe("PASS");

    const phaseZeroScenario = scenarios.find(
      (scenario) => scenario.environment.adapter === KERNEL_PHASE0_ADAPTER,
    );
    if (phaseZeroScenario === undefined) {
      throw new Error("Kernel Phase 0 evaluation scenario is missing");
    }
    const repeatedPhaseZero = await runEvaluation([phaseZeroScenario], {
      suite_id: "kernel-isolation-integration",
      suite_version: "1",
      executors: {
        [KERNEL_PHASE0_ADAPTER]: createKernelPhase0V1Executor(
          config,
          authorization,
        ),
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
    });
    const initialPhaseZero = report.scenarios.find(
      (scenario) => scenario.scenario_id === phaseZeroScenario.scenario_id,
    );
    expect(repeatedPhaseZero.status).toBe("PASS");
    expect(repeatedPhaseZero.scenarios[0]?.runs[0]?.observation_sha256).toBe(
      initialPhaseZero?.runs[0]?.observation_sha256,
    );

    const owner = new pg.Client({ connectionString: migrationUrl });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const canaries = await owner.query<{
        attempt_count: number;
        id: string;
        lease_owner: string | null;
        status: string;
      }>(
        `SELECT job_id::text AS id, status, attempt_count, lease_owner
           FROM infra.jobs
          WHERE workspace_id = $1 AND job_id = $2::uuid
          UNION ALL
         SELECT event_id::text AS id, status, attempt_count, lease_owner
           FROM infra.outbox_events
          WHERE workspace_id = $1 AND event_id = $3::uuid
          ORDER BY id`,
        [workspaceA, unrelatedJobId, unrelatedEventId],
      );
      const residue = await owner.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM infra.idempotency_keys
          WHERE workspace_id = $1
            AND idempotency_key LIKE '__durbash_eval__:%'`,
        [workspaceB],
      );
      await owner.query("COMMIT");
      expect(canaries.rows).toEqual([
        {
          id: unrelatedJobId,
          status: "QUEUED",
          attempt_count: 0,
          lease_owner: null,
        },
        {
          id: unrelatedEventId,
          status: "PENDING",
          attempt_count: 0,
          lease_owner: null,
        },
      ]);
      expect(residue.rows[0]?.count).toBe("0");
    } finally {
      await owner.end();
    }
  });

  it("refuses an arbitrary cleanup selector and preserves its row", async () => {
    const idempotencyKey = "customer-collision-canary";
    const requestHash = "1".repeat(64);
    const owner = new pg.Client({ connectionString: migrationUrl });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `INSERT INTO infra.idempotency_keys (
           workspace_id, scope, idempotency_key, request_hash, status,
           completed_at, expires_at
         ) VALUES ($1, 'foundation.probe@1', $2, $3, 'SUCCEEDED',
                   pg_catalog.clock_timestamp(),
                   pg_catalog.clock_timestamp() + interval '1 day')`,
        [workspaceB, idempotencyKey, requestHash],
      );
      await owner.query("COMMIT");

      await expect(
        clearFoundationProbeEvaluationState(evaluationAuthorization(), {
          workspaceId: workspaceB,
          principalId: "00000000-0000-7000-8000-000000000102",
          idempotencyKey,
          requestHash,
          inboxConsumerName: "durbash-kernel-local@1",
          workerId: `durbash-eval:${randomUUID()}`,
        }),
      ).rejects.toThrow(/ownership descriptor is invalid/);

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const preserved = await owner.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM infra.idempotency_keys
          WHERE workspace_id = $1
            AND scope = 'foundation.probe@1'
            AND idempotency_key = $2`,
        [workspaceB, idempotencyKey],
      );
      await owner.query("COMMIT");
      expect(preserved.rows[0]?.count).toBe("1");
    } finally {
      await owner.query("ROLLBACK");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `DELETE FROM infra.idempotency_keys
          WHERE workspace_id = $1
            AND scope = 'foundation.probe@1'
            AND idempotency_key = $2`,
        [workspaceB, idempotencyKey],
      );
      await owner.query("COMMIT");
      await owner.end();
    }
  });

  it("rolls back cleanup when an evaluator-shaped graph is tampered", async () => {
    const nonce = randomUUID();
    const idempotencyKey = `__durbash_eval__:kernel.foundation-reliability@1:${nonce}`;
    const requestHash = "2".repeat(64);
    const jobId = "00000000-0000-7000-8000-000000000862";
    const owner = new pg.Client({ connectionString: migrationUrl });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `INSERT INTO infra.idempotency_keys (
           workspace_id, scope, idempotency_key, request_hash, status,
           result_reference, completed_at, expires_at
         ) VALUES ($1, 'foundation.probe@1', $2, $3, 'SUCCEEDED', $4,
                   pg_catalog.clock_timestamp(),
                   pg_catalog.clock_timestamp() + interval '1 day')`,
        [workspaceB, idempotencyKey, requestHash, jobId],
      );
      await owner.query(
        `INSERT INTO infra.jobs (
           workspace_id, job_id, queue_name, partition_key, job_type,
           payload_version, payload, dedupe_key
         ) VALUES ($1, $2::uuid, 'foundation', 'foundation-probe',
                   'foundation.noop', 1,
                   '{"requestHash":"tampered"}'::jsonb,
                   'foundation.probe@1:' || $2::uuid::text)`,
        [workspaceB, jobId],
      );
      await owner.query("COMMIT");

      await expect(
        clearFoundationProbeEvaluationState(evaluationAuthorization(), {
          workspaceId: workspaceB,
          principalId: "00000000-0000-7000-8000-000000000102",
          idempotencyKey,
          requestHash,
          inboxConsumerName: "durbash-kernel-local@1",
          workerId: `durbash-eval:${nonce}`,
        }),
      ).rejects.toThrow(/job ownership proof failed/);

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const preserved = await owner.query<{ count: string }>(
        `SELECT (
                  SELECT count(*)
                    FROM infra.idempotency_keys
                   WHERE workspace_id = $1
                     AND idempotency_key = $2
                ) + (
                  SELECT count(*)
                    FROM infra.jobs
                   WHERE workspace_id = $1 AND job_id = $3::uuid
                ) AS count`,
        [workspaceB, idempotencyKey, jobId],
      );
      await owner.query("COMMIT");
      expect(preserved.rows[0]?.count).toBe("2");
    } finally {
      await owner.query("ROLLBACK");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        "DELETE FROM infra.jobs WHERE workspace_id = $1 AND job_id = $2::uuid",
        [workspaceB, jobId],
      );
      await owner.query(
        `DELETE FROM infra.idempotency_keys
          WHERE workspace_id = $1
            AND scope = 'foundation.probe@1'
            AND idempotency_key = $2`,
        [workspaceB, idempotencyKey],
      );
      await owner.query("COMMIT");
      await owner.end();
    }
  });
});
