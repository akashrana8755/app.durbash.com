import pino from "pino";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  PostgresWorkQueue,
} from "@durbash/infra/postgres";
import { ResolveActor } from "@durbash/iam";
import { PostgresMembershipRepository } from "@durbash/iam/postgres";
import { FakeClock, SequenceIdGenerator } from "@durbash/testkit";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createApplication,
  type KernelApplication,
} from "../composition/index.js";
import { clearReliabilityFixtures } from "../testing/database-fixtures.js";
import {
  agentA,
  agentB,
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";
import { FoundationProbeOutboxHandler, Phase0Worker } from "../worker/index.js";

const config = loadTestConfig();
let application: KernelApplication;
let tokenA: string;
let tokenB: string;

function createIntegrationWorker(workerId: string, idSeed: number) {
  const connection = new PostgresConnection({
    url: config.database.workerUrl,
    poolMin: 0,
    poolMax: 2,
    applicationName: `durbash-${workerId}`,
    statementTimeoutMs: 5000,
    lockTimeoutMs: 2000,
  });
  const unitOfWork = new PostgresTenantUnitOfWork(connection);
  return {
    connection,
    worker: new Phase0Worker(
      config,
      workerId,
      new PostgresWorkQueue(connection),
      unitOfWork,
      new ResolveActor(unitOfWork, new PostgresMembershipRepository()),
      [new FoundationProbeOutboxHandler()],
      new FakeClock("2026-01-01T00:00:00.000Z"),
      new SequenceIdGenerator(idSeed),
      pino({ level: "silent" }),
    ),
  };
}

describe("Phase 0 kernel API", () => {
  beforeAll(async () => {
    await clearReliabilityFixtures(config.database.migrationUrl!, workspaceA);
    application = await createApplication(config);
    tokenA = await signDevelopmentToken({
      auth: config.auth,
      workspaceId: workspaceA,
      principalId: principalA,
      principalType: "HUMAN",
    });
    tokenB = await signDevelopmentToken({
      auth: config.auth,
      workspaceId: workspaceB,
      principalId: principalB,
      principalType: "HUMAN",
    });
  });

  afterAll(async () => {
    await application.close();
    await clearReliabilityFixtures(config.database.migrationUrl!, workspaceA);
  });

  it("reports live and database-backed readiness", async () => {
    const live = await application.http.inject({
      method: "GET",
      url: "/health/live",
    });
    const ready = await application.http.inject({
      method: "GET",
      url: "/health/ready",
    });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toMatchObject({ status: "live" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({
      status: "ready",
      runtimeRoleSafe: true,
    });
  });

  it("derives workspace identity from the verified credential", async () => {
    const response = await application.http.inject({
      method: "GET",
      url: "/internal/whoami",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      workspaceId: workspaceA,
      principalId: principalA,
      membershipRole: "OWNER",
    });
  });

  it("lists only the authenticated workspace and hides known foreign IDs", async () => {
    const listA = await application.http.inject({
      method: "GET",
      url: "/internal/agents",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const listB = await application.http.inject({
      method: "GET",
      url: "/internal/agents",
      headers: { authorization: `Bearer ${tokenB}` },
    });
    const probe = await application.http.inject({
      method: "GET",
      url: `/internal/agents/${agentB}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });

    expect(listA.json()).toMatchObject({ agents: [{ agentId: agentA }] });
    expect(listB.json()).toMatchObject({ agents: [{ agentId: agentB }] });
    expect(probe.statusCode).toBe(404);
    expect(probe.body).not.toContain(agentB);
  });

  it("atomically deduplicates a command, job, and outbox event", async () => {
    const request = {
      method: "POST" as const,
      url: "/internal/foundation/probe",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      payload: {
        idempotencyKey: "api-integration-probe",
        value: "same-value",
      },
    };
    const first = await application.http.inject(request);
    const replay = await application.http.inject(request);
    const conflict = await application.http.inject({
      ...request,
      payload: {
        idempotencyKey: "api-integration-probe",
        value: "changed-value",
      },
    });

    const firstBody = first.json<{
      resultReference: string;
      replayed: boolean;
    }>();
    expect(first.statusCode).toBe(200);
    expect(firstBody).toMatchObject({ replayed: false });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({
      resultReference: firstBody.resultReference,
      replayed: true,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      error: { code: "IDEMPOTENCY_CONFLICT", retryable: false },
    });

    const samePayloadWithDistinctKey = await application.http.inject({
      ...request,
      payload: {
        idempotencyKey: "api-integration-probe-distinct-key",
        value: "same-value",
      },
    });
    expect(samePayloadWithDistinctKey.statusCode).toBe(200);
    expect(samePayloadWithDistinctKey.json()).toMatchObject({
      replayed: false,
    });
    expect(
      samePayloadWithDistinctKey.json<{ resultReference: string }>()
        .resultReference,
    ).not.toBe(firstBody.resultReference);

    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const atomicState = await owner.query<{
        audit_count: number;
        actor_principal_id: string;
        actor_type: string;
        idempotency_count: number;
        job_count: number;
        outbox_count: number;
      }>(
        `SELECT
           (SELECT count(*)::integer
              FROM infra.idempotency_keys
             WHERE workspace_id = $1
               AND scope = 'foundation.probe@1'
               AND idempotency_key = 'api-integration-probe')
             AS idempotency_count,
           (SELECT count(*)::integer
              FROM infra.jobs
             WHERE workspace_id = $1 AND job_id = $2::uuid) AS job_count,
           (SELECT count(*)::integer
              FROM infra.outbox_events
             WHERE workspace_id = $1 AND aggregate_id = $2::uuid::text)
             AS outbox_count,
           (SELECT count(*)::integer
              FROM audit.audit_events
             WHERE workspace_id = $1
               AND action = 'foundation.probe.accepted'
               AND target_id = $2::uuid::text) AS audit_count,
           (SELECT actor_type
              FROM audit.audit_events
             WHERE workspace_id = $1
               AND action = 'foundation.probe.accepted'
               AND target_id = $2::uuid::text) AS actor_type,
           (SELECT actor_principal_id::text
              FROM audit.audit_events
             WHERE workspace_id = $1
               AND action = 'foundation.probe.accepted'
               AND target_id = $2::uuid::text) AS actor_principal_id`,
        [workspaceA, firstBody.resultReference],
      );
      await owner.query("COMMIT");
      expect(atomicState.rows[0]).toEqual({
        idempotency_count: 1,
        job_count: 1,
        outbox_count: 1,
        audit_count: 1,
        actor_type: "HUMAN",
        actor_principal_id: principalA,
      });
    } finally {
      await owner.end();
    }
  });

  it("reuses an idempotency key only after its retention window expires", async () => {
    const first = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      payload: {
        idempotencyKey: "expired-integration-probe",
        value: "first-generation",
      },
    });
    expect(first.statusCode).toBe(200);

    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE infra.idempotency_keys
            SET created_at = clock_timestamp() - interval '8 days',
                expires_at = clock_timestamp() - interval '1 second'
          WHERE workspace_id = $1
            AND scope = 'foundation.probe@1'
            AND idempotency_key = 'expired-integration-probe'`,
        [workspaceA],
      );
      await owner.query("COMMIT");
    } finally {
      await owner.end();
    }

    const nextGeneration = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      payload: {
        idempotencyKey: "expired-integration-probe",
        value: "second-generation",
      },
    });
    expect(nextGeneration.statusCode).toBe(200);
    expect(nextGeneration.json()).toMatchObject({ replayed: false });
    expect(
      nextGeneration.json<{ resultReference: string }>().resultReference,
    ).not.toBe(first.json<{ resultReference: string }>().resultReference);
  });

  it("rejects a body that attempts to inject tenant authority", async () => {
    const response = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      payload: {
        idempotencyKey: "tenant-spoof-probe",
        value: "ignored",
        workspaceId: workspaceB,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: "VALIDATION_FAILED" },
    });
  });

  it("maps malformed, oversized, and unsupported payloads to safe 4xx errors", async () => {
    const commonHeaders = { authorization: `Bearer ${tokenA}` };
    const malformed = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: {
        ...commonHeaders,
        "content-type": "application/json",
      },
      payload: '{"idempotencyKey":',
    });
    const unsupported = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: { ...commonHeaders, "content-type": "application/xml" },
      payload: "<probe />",
    });
    const oversized = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: {
        ...commonHeaders,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        idempotencyKey: "oversized",
        value: "x".repeat(1_048_576),
      }),
    });

    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.json()).toMatchObject({
      error: { code: "UNSUPPORTED_MEDIA_TYPE" },
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
  });

  it("requires a write permission for the side-effecting probe", async () => {
    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE iam.workspace_memberships
            SET permissions = array_remove(permissions, 'foundation:probe')
          WHERE workspace_id = $1 AND principal_id = $2`,
        [workspaceA, principalA],
      );
      await owner.query("COMMIT");

      const denied = await application.http.inject({
        method: "POST",
        url: "/internal/foundation/probe",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json",
        },
        payload: { idempotencyKey: "permission-denied", value: "denied" },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({
        error: { code: "PERMISSION_DENIED" },
      });
    } finally {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE iam.workspace_memberships
            SET permissions = array_append(permissions, 'foundation:probe')
          WHERE workspace_id = $1
            AND principal_id = $2
            AND NOT (permissions @> ARRAY['foundation:probe'])`,
        [workspaceA, principalA],
      );
      await owner.query("COMMIT");
      await owner.end();
    }
  });

  it("allows only one winner for concurrent duplicate commands", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        application.http.inject({
          method: "POST",
          url: "/internal/foundation/probe",
          headers: {
            authorization: `Bearer ${tokenA}`,
            "content-type": "application/json",
          },
          payload: {
            idempotencyKey: "concurrent-integration-probe",
            value: "one-logical-effect",
          },
        }),
      ),
    );
    const bodies = responses.map((response) =>
      response.json<{ resultReference: string; replayed: boolean }>(),
    );
    const references = new Set(
      bodies.map((body: { resultReference: string }) => body.resultReference),
    );

    expect(responses.every((response) => response.statusCode === 200)).toBe(
      true,
    );
    expect(
      bodies.filter((body: { replayed: boolean }) => !body.replayed),
    ).toHaveLength(1);
    expect(references.size).toBe(1);
  });

  it("processes the durable job and outbox through fenced transitions", async () => {
    const { connection, worker } = createIntegrationWorker(
      "integration-worker",
      950,
    );

    try {
      const tick = await worker.pollOnce();
      expect(tick).toEqual({
        jobsClaimed: 5,
        jobsCompleted: 5,
        outboxClaimed: 5,
        outboxCompleted: 5,
      });
    } finally {
      await connection.destroy();
    }

    const status = await application.http.inject({
      method: "GET",
      url: "/internal/foundation/status",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      queuedJobs: 0,
      runningJobs: 0,
      pendingOutboxEvents: 0,
    });
  });

  it("dead-letters malformed work instead of acknowledging it", async () => {
    const malformedJobId = "00000000-0000-7000-8000-000000000810";
    const malformedEventId = "00000000-0000-7000-8000-000000000811";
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
         ) VALUES ($1, $2, 'foundation', 'malformed', 'foundation.noop',
                   2, '{"unexpected":true}'::jsonb, 1)`,
        [workspaceA, malformedJobId],
      );
      await app.query(
        `INSERT INTO infra.outbox_events (
           workspace_id, event_id, event_version, event_type,
           aggregate_type, aggregate_id, aggregate_version, payload,
           trace_id, correlation_id, max_attempts
         ) VALUES ($1, $2, 1, 'foundation.probe.accepted',
                   'foundation_probe', 'not-a-job-id', 1,
                   '{"jobId":"not-a-job-id"}'::jsonb,
                   $2::uuid::text, 'malformed-integration-test', 1)`,
        [workspaceA, malformedEventId],
      );
      await app.query("COMMIT");
    } finally {
      await app.end();
    }

    const { connection, worker } = createIntegrationWorker(
      "malformed-worker",
      960,
    );
    try {
      await expect(worker.pollOnce()).resolves.toEqual({
        jobsClaimed: 1,
        jobsCompleted: 0,
        outboxClaimed: 1,
        outboxCompleted: 0,
      });
    } finally {
      await connection.destroy();
    }

    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const result = await owner.query<{
        error_code: string;
        kind: string;
        status: string;
      }>(
        `SELECT 'job' AS kind, status, last_error->>'code' AS error_code
           FROM infra.jobs
          WHERE workspace_id = $1 AND job_id = $2
          UNION ALL
         SELECT 'outbox' AS kind, status, last_error->>'code' AS error_code
           FROM infra.outbox_events
          WHERE workspace_id = $1 AND event_id = $3
          ORDER BY kind`,
        [workspaceA, malformedJobId, malformedEventId],
      );
      await owner.query("COMMIT");
      expect(result.rows).toEqual([
        {
          kind: "job",
          status: "DEAD_LETTER",
          error_code: "JOB_PAYLOAD_INVALID",
        },
        {
          kind: "outbox",
          status: "DEAD_LETTER",
          error_code: "OUTBOX_PAYLOAD_INVALID",
        },
      ]);
    } finally {
      await owner.end();
    }
  });

  it("honors service-membership revocation before worker effects", async () => {
    const response = await application.http.inject({
      method: "POST",
      url: "/internal/foundation/probe",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      payload: {
        idempotencyKey: "revoked-worker-membership",
        value: "must-not-complete",
      },
    });
    expect(response.statusCode).toBe(200);
    const resultReference = response.json<{ resultReference: string }>()
      .resultReference;

    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE iam.workspace_memberships
            SET status = 'SUSPENDED'
          WHERE workspace_id = $1
            AND principal_id = '00000000-0000-7000-8000-000000000900'`,
        [workspaceA],
      );
      await owner.query("COMMIT");

      const { connection, worker } = createIntegrationWorker(
        "revoked-membership-worker",
        970,
      );
      try {
        await expect(worker.pollOnce()).resolves.toEqual({
          jobsClaimed: 1,
          jobsCompleted: 0,
          outboxClaimed: 1,
          outboxCompleted: 0,
        });
      } finally {
        await connection.destroy();
      }

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const failed = await owner.query<{ codes: string[] }>(
        `SELECT ARRAY[
                  (SELECT last_error->>'code'
                     FROM infra.jobs
                    WHERE workspace_id = $1
                      AND job_id = $2::uuid),
                  (SELECT last_error->>'code'
                    FROM infra.outbox_events
                    WHERE workspace_id = $1
                      AND aggregate_id = $2::uuid::text)
                ] AS codes`,
        [workspaceA, resultReference],
      );
      await owner.query("COMMIT");
      expect(failed.rows[0]?.codes).toEqual([
        "AUTHENTICATION_REQUIRED",
        "AUTHENTICATION_REQUIRED",
      ]);
    } finally {
      await owner.query("ROLLBACK");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE iam.workspace_memberships
            SET status = 'ACTIVE'
          WHERE workspace_id = $1
            AND principal_id = '00000000-0000-7000-8000-000000000900'`,
        [workspaceA],
      );
      await owner.query("COMMIT");
      await owner.end();
    }
  });
});
