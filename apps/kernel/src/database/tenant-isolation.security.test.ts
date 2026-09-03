import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import dotenv from "dotenv";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  PostgresWorkQueue,
} from "@durbash/infra/postgres";
import {
  eventId,
  jobId,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import { clearReliabilityFixtures } from "../testing/database-fixtures.js";
import {
  createApplication,
  createWorker,
  PHASE_0_MIGRATION_VERSION,
} from "../composition/index.js";
import { migrate } from "./migrate.js";
import { repositoryRoot, securityDirectory } from "./paths.js";
import {
  agentA,
  agentB,
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const migrationUrl = config.database.migrationUrl!;
const servicePrincipal = "00000000-0000-7000-8000-000000000900";
const phase3ContactId = "10000000-0000-7000-8000-000000000001";
const phase3ConfigA = "00000000-0000-7000-8000-000000000309";
const phase3ConfigB = "00000000-0000-7000-8000-000000000310";

interface Phase3AgentRunFixture {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly agentId: string;
  readonly configVersionId: string;
  readonly conversationId: string;
  readonly inputMessageId: string;
  readonly agentRunId: string;
  readonly outputMessageId?: string;
  readonly statePolicyVersion?: number;
}

async function insertPhase3AgentRunFixture(
  owner: pg.Client,
  fixture: Phase3AgentRunFixture,
): Promise<void> {
  const statePolicyVersion = fixture.statePolicyVersion ?? 1;
  await owner.query(
    `INSERT INTO conversation.conversations (
       workspace_id, conversation_id, contact_id, agent_id,
       version, last_message_sequence, created_by_principal_id
     ) VALUES ($1, $2, $3, $4, 2, 1, $5)`,
    [
      fixture.workspaceId,
      fixture.conversationId,
      phase3ContactId,
      fixture.agentId,
      fixture.principalId,
    ],
  );
  await owner.query(
    `INSERT INTO conversation.messages (
       workspace_id, message_id, conversation_id, sequence_number,
       direction, sender_type, body_text
     ) VALUES ($1, $2, $3, 1, 'INBOUND', 'CUSTOMER',
               'Phase 3 security fixture input')`,
    [fixture.workspaceId, fixture.inputMessageId, fixture.conversationId],
  );
  await owner.query(
    `INSERT INTO agent_runtime.agent_runs (
       workspace_id, agent_run_id, conversation_id, input_message_id,
       agent_id, agent_config_version_id, initiated_by_principal_id,
       status, execution_provider, execution_model,
       tool_registry_version, context_policy_version, limits,
       trace_id, correlation_id, input_sequence_number,
       conversation_version_at_admission, state_policy_version,
       state_processing_status
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       'CREATED', 'fake', 'scripted-phase1', 1, 2,
       '{"maxSteps":8}'::jsonb, $2,
       'phase3-database-security-fixture', 1, 2, $8,
       CASE WHEN $8::integer > 0 THEN 'PENDING' ELSE 'NOT_REQUESTED' END
     )`,
    [
      fixture.workspaceId,
      fixture.agentRunId,
      fixture.conversationId,
      fixture.inputMessageId,
      fixture.agentId,
      fixture.configVersionId,
      fixture.principalId,
      statePolicyVersion,
    ],
  );

  if (fixture.outputMessageId !== undefined) {
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         producer_agent_run_id
       ) VALUES ($1, $2, $3, 2, 'OUTBOUND', 'AGENT', $4,
                 'Phase 3 security fixture output', $5)`,
      [
        fixture.workspaceId,
        fixture.outputMessageId,
        fixture.conversationId,
        fixture.agentId,
        fixture.agentRunId,
      ],
    );
    await owner.query(
      `UPDATE conversation.conversations
          SET version = 3, last_message_sequence = 2
        WHERE workspace_id = $1 AND conversation_id = $2`,
      [fixture.workspaceId, fixture.conversationId],
    );
    await owner.query(
      `UPDATE agent_runtime.agent_runs
          SET status = 'COMPLETED', output_message_id = $3,
              completed_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1 AND agent_run_id = $2`,
      [fixture.workspaceId, fixture.agentRunId, fixture.outputMessageId],
    );
  }
}

async function deletePhase3AgentRunFixtures(
  owner: pg.Client,
  fixtures: readonly Phase3AgentRunFixture[],
): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query("SET LOCAL ROLE durbash_owner");
    for (const fixture of fixtures) {
      await owner.query(
        `DELETE FROM agent_runtime.state_processing_runs
          WHERE workspace_id = $1 AND agent_run_id = $2`,
        [fixture.workspaceId, fixture.agentRunId],
      );
      await owner.query(
        `UPDATE conversation.messages
            SET producer_agent_run_id = NULL
          WHERE workspace_id = $1 AND conversation_id = $2`,
        [fixture.workspaceId, fixture.conversationId],
      );
      await owner.query(
        `DELETE FROM agent_runtime.agent_runs
          WHERE workspace_id = $1 AND agent_run_id = $2`,
        [fixture.workspaceId, fixture.agentRunId],
      );
      await owner.query(
        `DELETE FROM conversation.messages
          WHERE workspace_id = $1 AND conversation_id = $2`,
        [fixture.workspaceId, fixture.conversationId],
      );
      await owner.query(
        `DELETE FROM conversation.conversations
          WHERE workspace_id = $1 AND conversation_id = $2`,
        [fixture.workspaceId, fixture.conversationId],
      );
    }
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

function privilegedDatabaseUrl(): string {
  const envPath = path.join(repositoryRoot, ".env");
  const fileEnvironment = existsSync(envPath)
    ? dotenv.parse(readFileSync(envPath))
    : {};
  const environment = { ...fileEnvironment, ...process.env };
  const configuredUrl =
    environment["POSTGRES_BOOTSTRAP_URL"] ?? environment["POSTGRES_ADMIN_URL"];
  if (configuredUrl !== undefined) {
    const url = new URL(configuredUrl);
    url.pathname = `/${environment["POSTGRES_DB"] ?? "durbash"}`;
    url.search = "";
    url.hash = "";
    return url.toString();
  }

  const user = encodeURIComponent(
    environment["POSTGRES_SUPERUSER"] ?? "postgres",
  );
  const password = encodeURIComponent(
    environment["POSTGRES_ROOT_PASSWORD"] ??
      environment["POSTGRES_PASSWORD"] ??
      "durbash_root_dev",
  );
  const port = environment["POSTGRES_PORT"] ?? "5432";
  const database = encodeURIComponent(environment["POSTGRES_DB"] ?? "durbash");
  return `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
}

function databaseUrlWithStartupRole(role: "durbash_app" | "durbash_worker") {
  const url = new URL(privilegedDatabaseUrl());
  url.searchParams.set("options", `-c role=${role}`);
  return url.toString();
}

describe("tenant database isolation", () => {
  beforeAll(async () => {
    await clearReliabilityFixtures(migrationUrl, workspaceA);
  });

  afterAll(async () => {
    await clearReliabilityFixtures(migrationUrl, workspaceA);
  });

  it("fails closed when tenant context is absent", async () => {
    const client = new pg.Client({ connectionString: config.database.url });
    await client.connect();
    try {
      const rows = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM agent.agents",
      );
      expect(rows.rows[0]?.count).toBe("0");
      await expect(
        client.query(
          `INSERT INTO infra.jobs
             (workspace_id, job_id, queue_name, partition_key, job_type,
              payload_version, payload, max_attempts)
           VALUES ($1, $2, 'foundation', 'missing-scope', 'foundation.noop',
                   1, '{}'::jsonb, 1)`,
          [workspaceA, "00000000-0000-7000-8000-000000000801"],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.end();
    }
  });

  it("isolates reads and clears transaction-local context on pool reuse", async () => {
    const client = new pg.Client({ connectionString: config.database.url });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      const tenantA = await client.query<{ workspace_id: string }>(
        "SELECT workspace_id::text FROM agent.agents",
      );
      await client.query("COMMIT");
      const noScope = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM agent.agents",
      );

      await client.query("BEGIN");
      await client.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceB,
        principalB,
      ]);
      const tenantB = await client.query<{ workspace_id: string }>(
        "SELECT workspace_id::text FROM agent.agents",
      );
      await client.query("COMMIT");

      expect(tenantA.rows).toEqual([{ workspace_id: workspaceA }]);
      expect(noScope.rows[0]?.count).toBe("0");
      expect(tenantB.rows).toEqual([{ workspace_id: workspaceB }]);
    } finally {
      await client.end();
    }
  });

  it("rejects a payload attempting to insert into another workspace", async () => {
    const client = new pg.Client({ connectionString: config.database.url });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await expect(
        client.query(
          `INSERT INTO infra.jobs
             (workspace_id, job_id, queue_name, partition_key, job_type,
              payload_version, payload, max_attempts)
           VALUES ($1, $2, 'foundation', 'spoof', 'foundation.noop',
                   1, '{}'::jsonb, 1)`,
          [workspaceB, "00000000-0000-7000-8000-000000000802"],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });

  it("rejects cross-workspace composite foreign keys", async () => {
    const client = new pg.Client({ connectionString: migrationUrl });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE durbash_owner");
      await expect(
        client.query(
          `INSERT INTO agent.agent_config_versions (
             workspace_id, agent_config_version_id, agent_id, version,
             lifecycle_status, system_prompt, model_provider, model_name,
             created_by_principal_id
           ) VALUES ($1, $2, $3, 99, 'DRAFT', 'test', 'fake', 'fake', $4)`,
          [
            workspaceA,
            "00000000-0000-7000-8000-000000000803",
            agentB,
            principalA,
          ],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });

  it("isolates Phase 3 state-processing runs by workspace", async () => {
    const sharedConversationId = "00000000-0000-7000-8000-000000000860";
    const sharedInputMessageId = "00000000-0000-7000-8000-000000000861";
    const sharedAgentRunId = "00000000-0000-7000-8000-000000000862";
    const sharedStateRunId = "00000000-0000-7000-8000-000000000863";
    const fixtures: readonly Phase3AgentRunFixture[] = [
      {
        workspaceId: workspaceA,
        principalId: principalA,
        agentId: agentA,
        configVersionId: phase3ConfigA,
        conversationId: sharedConversationId,
        inputMessageId: sharedInputMessageId,
        agentRunId: sharedAgentRunId,
      },
      {
        workspaceId: workspaceB,
        principalId: principalB,
        agentId: agentB,
        configVersionId: phase3ConfigB,
        conversationId: sharedConversationId,
        inputMessageId: sharedInputMessageId,
        agentRunId: sharedAgentRunId,
      },
    ];
    const owner = new pg.Client({ connectionString: migrationUrl });
    const app = new pg.Client({ connectionString: config.database.url });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([owner.connect(), app.connect(), worker.connect()]);

    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      for (const fixture of fixtures) {
        await insertPhase3AgentRunFixture(owner, fixture);
        await owner.query(
          `INSERT INTO agent_runtime.state_processing_runs (
             workspace_id, state_processing_run_id, agent_run_id,
             policy_version, extractor_version, status
           ) VALUES ($1, $2, $3, 1,
                     'deterministic-state-extractor-v1', 'RUNNING')`,
          [fixture.workspaceId, sharedStateRunId, fixture.agentRunId],
        );
      }
      await owner.query("COMMIT");

      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      const tenantRows = await app.query<{
        state_processing_run_id: string;
        workspace_id: string;
      }>(
        `SELECT workspace_id::text, state_processing_run_id::text
           FROM agent_runtime.state_processing_runs
          WHERE state_processing_run_id = $1`,
        [sharedStateRunId],
      );
      await app.query("COMMIT");
      expect(tenantRows.rows).toEqual([
        {
          workspace_id: workspaceA,
          state_processing_run_id: sharedStateRunId,
        },
      ]);

      await worker.query("BEGIN");
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      const hiddenUpdate = await worker.query(
        `UPDATE agent_runtime.state_processing_runs
            SET decision_trace = '{"outcome":"SPOOFED"}'::jsonb
          WHERE workspace_id = $1 AND state_processing_run_id = $2
          RETURNING state_processing_run_id`,
        [workspaceB, sharedStateRunId],
      );
      expect(hiddenUpdate.rowCount).toBe(0);
      await expect(
        worker.query(
          `INSERT INTO agent_runtime.state_processing_runs (
             workspace_id, state_processing_run_id, agent_run_id,
             policy_version, extractor_version, status
           ) VALUES ($1, $2, $3, 1,
                     'deterministic-state-extractor-v1', 'RUNNING')`,
          [
            workspaceB,
            "00000000-0000-7000-8000-000000000864",
            "00000000-0000-7000-8000-000000000865",
          ],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await worker.query("ROLLBACK");

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const workspaceBTrace = await owner.query<{ decision_trace: unknown }>(
        `SELECT decision_trace
           FROM agent_runtime.state_processing_runs
          WHERE workspace_id = $1 AND state_processing_run_id = $2`,
        [workspaceB, sharedStateRunId],
      );
      await owner.query("COMMIT");
      expect(workspaceBTrace.rows[0]?.decision_trace).toEqual({});
    } finally {
      await Promise.allSettled([
        app.query("ROLLBACK"),
        worker.query("ROLLBACK"),
        owner.query("ROLLBACK"),
      ]);
      await deletePhase3AgentRunFixtures(owner, fixtures);
      await Promise.all([owner.end(), app.end(), worker.end()]);
    }
  });

  it("runs app and worker through non-owner NOBYPASSRLS roles", async () => {
    for (const connectionString of [
      config.database.url,
      config.database.workerUrl,
    ]) {
      const client = new pg.Client({ connectionString });
      await client.connect();
      try {
        const result = await client.query<{
          rolsuper: boolean;
          rolbypassrls: boolean;
          owns_tenant_table: boolean;
        }>(`
          SELECT role.rolsuper,
                 role.rolbypassrls,
                 pg_catalog.pg_get_userbyid(table_row.relowner) = current_user
                   AS owns_tenant_table
          FROM pg_catalog.pg_roles AS role
          CROSS JOIN pg_catalog.pg_class AS table_row
          WHERE role.rolname = current_user
            AND table_row.oid = 'agent.agents'::regclass
        `);
        expect(result.rows[0]).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          owns_tenant_table: false,
        });
      } finally {
        await client.end();
      }
    }
  });

  it("keeps Phase 4 task writes worker-only and execution events append-only", async () => {
    const owner = new pg.Client({ connectionString: migrationUrl });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([owner.connect(), worker.connect()]);
    try {
      const privileges = await owner.query<{
        app_tasks_select: boolean;
        app_tasks_insert: boolean;
        app_tasks_update: boolean;
        app_tasks_delete: boolean;
        worker_tasks_select: boolean;
        worker_tasks_insert: boolean;
        worker_tasks_update: boolean;
        worker_tasks_delete: boolean;
        app_events_select: boolean;
        app_events_insert: boolean;
        app_events_update: boolean;
        app_events_delete: boolean;
        worker_events_select: boolean;
        worker_events_insert: boolean;
        worker_events_update: boolean;
        worker_events_delete: boolean;
      }>(`
        SELECT
          has_table_privilege('durbash_app', 'crm.tasks', 'SELECT')
            AS app_tasks_select,
          has_table_privilege('durbash_app', 'crm.tasks', 'INSERT')
            AS app_tasks_insert,
          has_table_privilege('durbash_app', 'crm.tasks', 'UPDATE')
            AS app_tasks_update,
          has_table_privilege('durbash_app', 'crm.tasks', 'DELETE')
            AS app_tasks_delete,
          has_table_privilege('durbash_worker', 'crm.tasks', 'SELECT')
            AS worker_tasks_select,
          has_table_privilege('durbash_worker', 'crm.tasks', 'INSERT')
            AS worker_tasks_insert,
          has_table_privilege('durbash_worker', 'crm.tasks', 'UPDATE')
            AS worker_tasks_update,
          has_table_privilege('durbash_worker', 'crm.tasks', 'DELETE')
            AS worker_tasks_delete,
          has_table_privilege(
            'durbash_app', 'tool_runtime.tool_execution_events', 'SELECT'
          ) AS app_events_select,
          has_table_privilege(
            'durbash_app', 'tool_runtime.tool_execution_events', 'INSERT'
          ) AS app_events_insert,
          has_table_privilege(
            'durbash_app', 'tool_runtime.tool_execution_events', 'UPDATE'
          ) AS app_events_update,
          has_table_privilege(
            'durbash_app', 'tool_runtime.tool_execution_events', 'DELETE'
          ) AS app_events_delete,
          has_table_privilege(
            'durbash_worker', 'tool_runtime.tool_execution_events', 'SELECT'
          ) AS worker_events_select,
          has_table_privilege(
            'durbash_worker', 'tool_runtime.tool_execution_events', 'INSERT'
          ) AS worker_events_insert,
          has_table_privilege(
            'durbash_worker', 'tool_runtime.tool_execution_events', 'UPDATE'
          ) AS worker_events_update,
          has_table_privilege(
            'durbash_worker', 'tool_runtime.tool_execution_events', 'DELETE'
          ) AS worker_events_delete
      `);
      expect(privileges.rows[0]).toEqual({
        app_tasks_select: true,
        app_tasks_insert: false,
        app_tasks_update: false,
        app_tasks_delete: false,
        worker_tasks_select: true,
        worker_tasks_insert: true,
        worker_tasks_update: false,
        worker_tasks_delete: false,
        app_events_select: true,
        app_events_insert: false,
        app_events_update: false,
        app_events_delete: false,
        worker_events_select: true,
        worker_events_insert: true,
        worker_events_update: false,
        worker_events_delete: false,
      });

      for (const mutation of [
        `UPDATE tool_runtime.tool_execution_events
            SET detail = detail
          WHERE workspace_id = $1::uuid AND false`,
        `DELETE FROM tool_runtime.tool_execution_events
          WHERE workspace_id = $1::uuid AND false`,
        `DELETE FROM crm.tasks
          WHERE workspace_id = $1::uuid AND false`,
      ]) {
        await worker.query("BEGIN");
        await worker.query("SELECT platform.set_tenant_context($1, $2)", [
          workspaceA,
          servicePrincipal,
        ]);
        await expect(
          worker.query(mutation, [workspaceA]),
        ).rejects.toMatchObject({ code: "42501" });
        await worker.query("ROLLBACK");
      }
    } finally {
      await Promise.allSettled([
        owner.query("ROLLBACK"),
        worker.query("ROLLBACK"),
      ]);
      await Promise.all([owner.end(), worker.end()]);
    }
  });

  it("marks the migrator role unsafe for API readiness", async () => {
    const connection = new PostgresConnection({
      url: migrationUrl,
      poolMin: 0,
      poolMax: 1,
      applicationName: "durbash-readiness-security-test",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 2000,
    });
    try {
      await expect(connection.readiness()).resolves.toMatchObject({
        database: "up",
        databaseRole: "durbash_migrator",
        runtimeRoleSafe: false,
      });
      await expect(
        connection.assertRuntimeRole("durbash_app"),
      ).rejects.toMatchObject({ code: "DATABASE_ROLE_UNSAFE" });
    } finally {
      await connection.destroy();
    }
  });

  it.each([
    {
      processName: "API",
      start: () =>
        createApplication(
          loadTestConfig({
            DATABASE_URL: databaseUrlWithStartupRole("durbash_app"),
          }),
        ),
    },
    {
      processName: "worker",
      start: () =>
        createWorker(
          loadTestConfig({
            WORKER_DATABASE_URL: databaseUrlWithStartupRole("durbash_worker"),
          }),
          { runContinuously: false },
        ),
    },
  ])(
    "rejects a privileged session masquerading as the $processName runtime role",
    async ({ start }) => {
      let error: unknown;
      try {
        const process = await start();
        await process.close();
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: "DATABASE_ROLE_UNSAFE" });
    },
  );

  it("requires the worker schema to match the Phase 0 migration version", async () => {
    const connection = new PostgresConnection({
      url: config.database.workerUrl,
      poolMin: 0,
      poolMax: 1,
      applicationName: "durbash-worker-schema-security-test",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 2000,
    });
    try {
      await expect(
        connection.assertMigrationVersion(PHASE_0_MIGRATION_VERSION),
      ).resolves.toBeUndefined();
      await expect(
        connection.assertMigrationVersion(PHASE_0_MIGRATION_VERSION + 1),
      ).rejects.toMatchObject({ code: "DATABASE_SCHEMA_INCOMPATIBLE" });
    } finally {
      await connection.destroy();
    }
  });

  it("denies unfenced worker and application updates to durable work", async () => {
    for (const connectionString of [
      config.database.url,
      config.database.workerUrl,
    ]) {
      const client = new pg.Client({ connectionString });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT platform.set_tenant_context($1, $2)", [
          workspaceA,
          connectionString === config.database.workerUrl
            ? servicePrincipal
            : principalA,
        ]);
        await expect(
          client.query(
            `UPDATE infra.jobs
                SET status = 'FAILED'
              WHERE workspace_id = $1 AND false`,
            [workspaceA],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("ROLLBACK");
      } finally {
        await client.end();
      }
    }
  });

  it("claims only exact worker targets and leaves unrelated work untouched", async () => {
    const targetJobId = "00000000-0000-7000-8000-000000000820";
    const unrelatedJobId = "00000000-0000-7000-8000-000000000821";
    const targetEventId = "00000000-0000-7000-8000-000000000822";
    const unrelatedEventId = "00000000-0000-7000-8000-000000000823";
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const connection = new PostgresConnection({
      url: config.database.workerUrl,
      poolMin: 0,
      poolMax: 2,
      applicationName: "durbash-exact-claim-security-test",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 2000,
    });
    const queue = new PostgresWorkQueue(connection);
    await Promise.all([app.connect(), owner.connect()]);
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      for (const id of [targetJobId, unrelatedJobId]) {
        await app.query(
          `INSERT INTO infra.jobs (
             workspace_id, job_id, queue_name, partition_key, job_type,
             payload_version, payload, max_attempts
           ) VALUES ($1, $2, 'foundation', 'exact-claim-test',
                     'foundation.noop', 1,
                     '{"requestHash":"0000000000000000000000000000000000000000000000000000000000000000"}'::jsonb,
                     3)`,
          [workspaceA, id],
        );
      }
      for (const [id, aggregateId] of [
        [targetEventId, targetJobId],
        [unrelatedEventId, unrelatedJobId],
      ]) {
        await app.query(
          `INSERT INTO infra.outbox_events (
             workspace_id, event_id, event_version, event_type,
             aggregate_type, aggregate_id, aggregate_version, payload,
             trace_id, correlation_id, max_attempts
           ) VALUES ($1, $2, 1, 'foundation.probe.accepted',
                     'foundation_probe', $3, 1,
                     pg_catalog.jsonb_build_object('jobId', $3::text),
                     $2::uuid::text, 'exact-claim-test', 3)`,
          [workspaceA, id, aggregateId],
        );
      }
      await app.query("COMMIT");

      await expect(
        queue.claimJobById({
          workerId: "exact-worker",
          queueName: "foundation",
          workspaceId: workspaceId(workspaceB),
          jobId: jobId(targetJobId),
          leaseMs: 60_000,
        }),
      ).resolves.toBeNull();
      await expect(
        queue.claimOutboxById({
          workerId: "exact-worker",
          workspaceId: workspaceId(workspaceB),
          eventId: eventId(targetEventId),
          leaseMs: 60_000,
        }),
      ).resolves.toBeNull();

      const claimedJob = await queue.claimJobById({
        workerId: "exact-worker",
        queueName: "foundation",
        workspaceId: workspaceId(workspaceA),
        jobId: jobId(targetJobId),
        leaseMs: 60_000,
      });
      const claimedEvent = await queue.claimOutboxById({
        workerId: "exact-worker",
        workspaceId: workspaceId(workspaceA),
        eventId: eventId(targetEventId),
        leaseMs: 60_000,
      });
      expect(claimedJob?.jobId).toBe(targetJobId);
      expect(claimedEvent?.eventId).toBe(targetEventId);

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const state = await owner.query<{
        attempt_count: number;
        id: string;
        kind: string;
        lease_owner: string | null;
        status: string;
      }>(
        `SELECT job_id::text AS id, 'job' AS kind, status,
                attempt_count, lease_owner
           FROM infra.jobs
          WHERE workspace_id = $1
            AND job_id IN ($2::uuid, $3::uuid)
          UNION ALL
         SELECT event_id::text AS id, 'outbox' AS kind, status,
                attempt_count, lease_owner
           FROM infra.outbox_events
          WHERE workspace_id = $1
            AND event_id IN ($4::uuid, $5::uuid)
          ORDER BY kind, id`,
        [
          workspaceA,
          targetJobId,
          unrelatedJobId,
          targetEventId,
          unrelatedEventId,
        ],
      );
      await owner.query("COMMIT");
      expect(state.rows).toEqual([
        {
          id: targetJobId,
          kind: "job",
          status: "RUNNING",
          attempt_count: 1,
          lease_owner: "exact-worker",
        },
        {
          id: unrelatedJobId,
          kind: "job",
          status: "QUEUED",
          attempt_count: 0,
          lease_owner: null,
        },
        {
          id: targetEventId,
          kind: "outbox",
          status: "PROCESSING",
          attempt_count: 1,
          lease_owner: "exact-worker",
        },
        {
          id: unrelatedEventId,
          kind: "outbox",
          status: "PENDING",
          attempt_count: 0,
          lease_owner: null,
        },
      ]);

      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await expect(
        app.query(
          "SELECT * FROM infra.claim_job_by_id('app', 'foundation', $1, $2, interval '1 minute')",
          [workspaceA, targetJobId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await app.query("ROLLBACK");
    } finally {
      await owner.query("ROLLBACK");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `DELETE FROM infra.outbox_events
          WHERE workspace_id = $1
            AND event_id IN ($2::uuid, $3::uuid)`,
        [workspaceA, targetEventId, unrelatedEventId],
      );
      await owner.query(
        `DELETE FROM infra.jobs
          WHERE workspace_id = $1
            AND job_id IN ($2::uuid, $3::uuid)`,
        [workspaceA, targetJobId, unrelatedJobId],
      );
      await owner.query("COMMIT");
      await Promise.all([app.end(), owner.end(), connection.destroy()]);
    }
  });

  it("rejects a stale job completion fence after reclaim", async () => {
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([app.connect(), owner.connect(), worker.connect()]);
    const jobId = "00000000-0000-7000-8000-000000000804";
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await app.query(
        `INSERT INTO infra.jobs
           (workspace_id, job_id, queue_name, partition_key, job_type,
            payload_version, payload, max_attempts)
         VALUES ($1, $2, 'foundation', 'fence-test', 'foundation.noop',
                 1, '{}'::jsonb, 3)`,
        [workspaceA, jobId],
      );
      await app.query("COMMIT");

      const first = await worker.query<{ lease_version: string }>(
        "SELECT lease_version::text FROM infra.claim_jobs($1, 'foundation', 1, interval '1 minute')",
        ["worker-one"],
      );

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        "UPDATE infra.jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE workspace_id = $1 AND job_id = $2",
        [workspaceA, jobId],
      );
      await owner.query("COMMIT");

      const second = await worker.query<{ lease_version: string }>(
        "SELECT lease_version::text FROM infra.claim_jobs($1, 'foundation', 1, interval '1 minute')",
        ["worker-two"],
      );

      await worker.query("BEGIN");
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      const stale = await worker.query<{ completed: boolean }>(
        "SELECT infra.complete_job($1, $2, $3, $4, '{}'::jsonb) AS completed",
        [workspaceA, jobId, "worker-one", first.rows[0]?.lease_version],
      );
      const current = await worker.query<{ completed: boolean }>(
        "SELECT infra.complete_job($1, $2, $3, $4, '{}'::jsonb) AS completed",
        [workspaceA, jobId, "worker-two", second.rows[0]?.lease_version],
      );
      await worker.query("COMMIT");

      expect(stale.rows[0]?.completed).toBe(false);
      expect(current.rows[0]?.completed).toBe(true);
    } finally {
      await Promise.all([app.end(), owner.end(), worker.end()]);
    }
  });

  it("rejects job completion and failure after lease expiry before reclaim", async () => {
    const jobId = "00000000-0000-7000-8000-000000000805";
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([app.connect(), owner.connect(), worker.connect()]);
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await app.query(
        `INSERT INTO infra.jobs
           (workspace_id, job_id, queue_name, partition_key, job_type,
            payload_version, payload, max_attempts)
         VALUES ($1, $2, 'foundation', 'expired-fence-test', 'foundation.noop',
                 1, '{}'::jsonb, 3)`,
        [workspaceA, jobId],
      );
      await app.query("COMMIT");

      const claim = await worker.query<{ lease_version: string }>(
        `SELECT lease_version::text
           FROM infra.claim_job_by_id(
             $1, 'foundation', $2::uuid, $3::uuid, interval '1 minute'
           )`,
        ["expired-fence-worker", workspaceA, jobId],
      );
      expect(claim.rows).toHaveLength(1);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE infra.jobs
            SET lease_until = pg_catalog.clock_timestamp() - interval '1 second'
          WHERE workspace_id = $1 AND job_id = $2`,
        [workspaceA, jobId],
      );
      await owner.query("COMMIT");

      await worker.query("BEGIN");
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      const completed = await worker.query<{ completed: boolean }>(
        "SELECT infra.complete_job($1, $2, $3, $4, '{}'::jsonb) AS completed",
        [
          workspaceA,
          jobId,
          "expired-fence-worker",
          claim.rows[0]?.lease_version,
        ],
      );
      const failed = await worker.query<{ failed: boolean }>(
        "SELECT infra.fail_job($1, $2, $3, $4, 'TEST_FAILURE', clock_timestamp()) AS failed",
        [
          workspaceA,
          jobId,
          "expired-fence-worker",
          claim.rows[0]?.lease_version,
        ],
      );
      await worker.query("COMMIT");

      expect(completed.rows[0]?.completed).toBe(false);
      expect(failed.rows[0]?.failed).toBe(false);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const state = await owner.query<{ status: string }>(
        "SELECT status FROM infra.jobs WHERE workspace_id = $1 AND job_id = $2",
        [workspaceA, jobId],
      );
      await owner.query("COMMIT");
      expect(state.rows).toEqual([{ status: "RUNNING" }]);
    } finally {
      await owner.query("ROLLBACK");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        "DELETE FROM infra.jobs WHERE workspace_id = $1 AND job_id = $2",
        [workspaceA, jobId],
      );
      await owner.query("COMMIT");
      await Promise.all([app.end(), owner.end(), worker.end()]);
    }
  });

  it("linearizes handler transactions against lease expiry and reclaim", async () => {
    const claimedJobId = "00000000-0000-7000-8000-000000000826";
    const queueName = "lease-linearization-test";
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const firstWorker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    const secondWorker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([
      app.connect(),
      owner.connect(),
      firstWorker.connect(),
      secondWorker.connect(),
    ]);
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
         ) VALUES ($1, $2, $3, 'lease-linearization', 'foundation.noop',
                   1, '{}'::jsonb, 3)`,
        [workspaceA, claimedJobId, queueName],
      );
      await app.query("COMMIT");

      const firstClaim = await firstWorker.query<{ lease_version: string }>(
        `SELECT lease_version::text
           FROM infra.claim_job_by_id(
             'linear-worker-one', $1, $2::uuid, $3::uuid,
             interval '1 second'
           )`,
        [queueName, workspaceA, claimedJobId],
      );
      expect(firstClaim.rows).toHaveLength(1);

      await firstWorker.query("BEGIN");
      await firstWorker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      await firstWorker.query("SELECT infra.assert_job_lease($1, $2, $3, $4)", [
        workspaceA,
        claimedJobId,
        "linear-worker-one",
        firstClaim.rows[0]!.lease_version,
      ]);

      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const blockedReclaim = await secondWorker.query(
        `SELECT job_id
           FROM infra.claim_job_by_id(
             'linear-worker-two', $1, $2::uuid, $3::uuid,
             interval '1 minute'
           )`,
        [queueName, workspaceA, claimedJobId],
      );
      expect(blockedReclaim.rows).toHaveLength(0);

      await expect(
        firstWorker.query("SELECT infra.assert_job_lease($1, $2, $3, $4)", [
          workspaceA,
          claimedJobId,
          "linear-worker-one",
          firstClaim.rows[0]!.lease_version,
        ]),
      ).rejects.toMatchObject({ code: "40001" });
      await firstWorker.query("ROLLBACK");

      const reclaimed = await secondWorker.query<{
        job_id: string;
        lease_version: string;
      }>(
        `SELECT job_id::text, lease_version::text
           FROM infra.claim_job_by_id(
             'linear-worker-two', $1, $2::uuid, $3::uuid,
             interval '1 minute'
           )`,
        [queueName, workspaceA, claimedJobId],
      );
      expect(reclaimed.rows).toEqual([
        { job_id: claimedJobId, lease_version: "2" },
      ]);
    } finally {
      await Promise.all([
        app.query("ROLLBACK"),
        firstWorker.query("ROLLBACK"),
        secondWorker.query("ROLLBACK"),
      ]);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        "DELETE FROM infra.jobs WHERE workspace_id = $1 AND job_id = $2",
        [workspaceA, claimedJobId],
      );
      await owner.query("COMMIT");
      await Promise.all([
        app.end(),
        owner.end(),
        firstWorker.end(),
        secondWorker.end(),
      ]);
    }
  });

  it("serializes concurrent claims within one tenant queue partition", async () => {
    const firstJobId = "00000000-0000-7000-8000-000000000824";
    const secondJobId = "00000000-0000-7000-8000-000000000825";
    const queueName = "partition-security-test";
    const partitionKey = "shared-contact";
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const firstWorker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    const secondWorker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([
      app.connect(),
      owner.connect(),
      firstWorker.connect(),
      secondWorker.connect(),
    ]);
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      for (const id of [firstJobId, secondJobId]) {
        await app.query(
          `INSERT INTO infra.jobs (
             workspace_id, job_id, queue_name, partition_key, job_type,
             payload_version, payload, dedupe_key, max_attempts
           ) VALUES ($1, $2, $3, $4, 'foundation.noop', 1,
                     '{}'::jsonb, $2::uuid::text, 3)`,
          [workspaceA, id, queueName, partitionKey],
        );
      }
      await app.query("COMMIT");

      const [firstClaim, secondClaim] = await Promise.all([
        firstWorker.query<{
          job_id: string;
          lease_version: string;
        }>(
          "SELECT job_id::text, lease_version::text FROM infra.claim_jobs($1, $2, 1, interval '1 minute')",
          ["partition-worker-one", queueName],
        ),
        secondWorker.query<{
          job_id: string;
          lease_version: string;
        }>(
          "SELECT job_id::text, lease_version::text FROM infra.claim_jobs($1, $2, 1, interval '1 minute')",
          ["partition-worker-two", queueName],
        ),
      ]);
      const claims = [
        ...firstClaim.rows.map((row) => ({
          ...row,
          workerId: "partition-worker-one",
          client: firstWorker,
        })),
        ...secondClaim.rows.map((row) => ({
          ...row,
          workerId: "partition-worker-two",
          client: secondWorker,
        })),
      ];
      expect(claims).toHaveLength(1);

      const winner = claims[0]!;
      const blockedJobId =
        winner.job_id === firstJobId ? secondJobId : firstJobId;
      const blocked = await secondWorker.query(
        "SELECT * FROM infra.claim_job_by_id($1, $2, $3, $4, interval '1 minute')",
        ["partition-exact-worker", queueName, workspaceA, blockedJobId],
      );
      expect(blocked.rows).toHaveLength(0);

      await winner.client.query("BEGIN");
      await winner.client.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      const completed = await winner.client.query<{ completed: boolean }>(
        "SELECT infra.complete_job($1, $2, $3, $4, '{}'::jsonb) AS completed",
        [workspaceA, winner.job_id, winner.workerId, winner.lease_version],
      );
      await winner.client.query("COMMIT");
      expect(completed.rows[0]?.completed).toBe(true);

      const next = await firstWorker.query<{ job_id: string }>(
        "SELECT job_id::text FROM infra.claim_jobs($1, $2, 1, interval '1 minute')",
        ["partition-next-worker", queueName],
      );
      expect(next.rows).toEqual([{ job_id: blockedJobId }]);
    } finally {
      await Promise.all([
        app.query("ROLLBACK"),
        firstWorker.query("ROLLBACK"),
        secondWorker.query("ROLLBACK"),
      ]);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `DELETE FROM infra.jobs
          WHERE workspace_id = $1
            AND job_id IN ($2::uuid, $3::uuid)`,
        [workspaceA, firstJobId, secondJobId],
      );
      await owner.query("COMMIT");
      await Promise.all([
        app.end(),
        owner.end(),
        firstWorker.end(),
        secondWorker.end(),
      ]);
    }
  });

  it("rolls back an inbox receipt when an outbox completion lease is stale", async () => {
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const connection = new PostgresConnection({
      url: config.database.workerUrl,
      poolMin: 0,
      poolMax: 2,
      applicationName: "durbash-security-worker",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 2000,
    });
    const queue = new PostgresWorkQueue(connection);
    const unitOfWork = new PostgresTenantUnitOfWork(connection);
    const outboxEventId = "00000000-0000-7000-8000-000000000805";
    const actor: ActorContext = Object.freeze({
      requestId: requestId("00000000-0000-7000-8000-000000000806"),
      traceId: traceId("00000000-0000-7000-8000-000000000807"),
      workspaceId: workspaceId(workspaceA),
      principalId: principalId(servicePrincipal),
      principalType: "SERVICE",
      authenticationMethod: "API_KEY",
      membershipRole: "SERVICE",
      grantedPermissions: Object.freeze(["outbox:dispatch"]),
      permissionsVersion: 1,
    });

    await Promise.all([app.connect(), owner.connect()]);
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await app.query(
        `INSERT INTO infra.outbox_events (
           workspace_id, event_id, event_type, aggregate_type,
           aggregate_id, aggregate_version, payload, trace_id,
           correlation_id, max_attempts
         ) VALUES ($1, $2, 'foundation.probe.accepted', 'foundation_probe',
                   'stale-outbox-test', 1, '{}'::jsonb, $2::uuid::text,
                   'stale-outbox-test', 3)`,
        [workspaceA, outboxEventId],
      );
      await app.query("COMMIT");

      const first = await queue.claimOutbox({
        workerId: "worker-one",
        batchSize: 1,
        leaseMs: 60_000,
      });
      expect(first).toHaveLength(1);

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE infra.outbox_events
            SET lease_until = clock_timestamp() - interval '1 second'
          WHERE workspace_id = $1 AND event_id = $2`,
        [workspaceA, outboxEventId],
      );
      await owner.query("COMMIT");

      await expect(
        unitOfWork.withActor(actor, (scope) =>
          queue.completeOutbox(scope, first[0]!, {
            consumerName: "security-test",
            handlerVersion: 1,
            publishReference: "expired-unreclaimed-attempt",
          }),
        ),
      ).rejects.toMatchObject({ code: "OUTBOX_LEASE_LOST" });
      await expect(
        unitOfWork.withActor(actor, (scope) =>
          queue.failOutbox(scope, first[0]!, "EXPIRED_HANDLER", new Date()),
        ),
      ).resolves.toBe(false);

      const second = await queue.claimOutbox({
        workerId: "worker-two",
        batchSize: 1,
        leaseMs: 60_000,
      });
      expect(second).toHaveLength(1);

      await expect(
        unitOfWork.withActor(actor, (scope) =>
          queue.completeOutbox(scope, first[0]!, {
            consumerName: "security-test",
            handlerVersion: 1,
            publishReference: "stale-attempt",
          }),
        ),
      ).rejects.toMatchObject({ code: "OUTBOX_LEASE_LOST" });

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const afterStaleAttempt = await owner.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM infra.inbox_receipts
          WHERE workspace_id = $1 AND message_id = $2`,
        [workspaceA, outboxEventId],
      );
      await owner.query("COMMIT");
      expect(afterStaleAttempt.rows[0]?.count).toBe("0");

      await expect(
        unitOfWork.withActor(actor, (scope) =>
          queue.completeOutbox(scope, second[0]!, {
            consumerName: "security-test",
            handlerVersion: 1,
            publishReference: "current-attempt",
          }),
        ),
      ).resolves.toBe(true);

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const committed = await owner.query<{
        receipt_count: string;
        status: string;
      }>(
        `SELECT (
                  SELECT count(*)::text
                    FROM infra.inbox_receipts
                   WHERE workspace_id = $1 AND message_id = $2::text
                ) AS receipt_count,
                status
           FROM infra.outbox_events
          WHERE workspace_id = $1 AND event_id = $2::uuid`,
        [workspaceA, outboxEventId],
      );
      await owner.query("COMMIT");
      expect(committed.rows[0]).toEqual({
        receipt_count: "1",
        status: "PUBLISHED",
      });
    } finally {
      await Promise.all([app.end(), owner.end(), connection.destroy()]);
    }
  });

  it("dead-letters expired leases after their final claimed attempt", async () => {
    const app = new pg.Client({ connectionString: config.database.url });
    const owner = new pg.Client({ connectionString: migrationUrl });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    const finalJobId = "00000000-0000-7000-8000-000000000808";
    const finalEventId = "00000000-0000-7000-8000-000000000809";
    await Promise.all([app.connect(), owner.connect(), worker.connect()]);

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
         ) VALUES ($1, $2, 'foundation', 'final-lease-test',
                   'foundation.noop', 1, '{}'::jsonb, 1)`,
        [workspaceA, finalJobId],
      );
      await app.query(
        `INSERT INTO infra.outbox_events (
           workspace_id, event_id, event_type, aggregate_type,
           aggregate_id, aggregate_version, payload, trace_id,
           correlation_id, max_attempts
         ) VALUES ($1, $2, 'foundation.probe.accepted', 'foundation_probe',
                   'final-lease-test', 1, '{}'::jsonb, $2::uuid::text,
                   'final-lease-test', 1)`,
        [workspaceA, finalEventId],
      );
      await app.query("COMMIT");

      const jobs = await worker.query<{ job_id: string }>(
        `SELECT job_id::text
           FROM infra.claim_jobs(
             'crashing-worker', 'foundation', 10, interval '1 minute'
           )`,
      );
      const events = await worker.query<{ event_id: string }>(
        `SELECT event_id::text
           FROM infra.claim_outbox_events(
             'crashing-worker', 10, interval '1 minute'
           )`,
      );
      expect(jobs.rows).toContainEqual({ job_id: finalJobId });
      expect(events.rows).toContainEqual({ event_id: finalEventId });

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE infra.jobs
            SET lease_until = clock_timestamp() - interval '1 second'
          WHERE workspace_id = $1 AND job_id = $2`,
        [workspaceA, finalJobId],
      );
      await owner.query(
        `UPDATE infra.outbox_events
            SET lease_until = clock_timestamp() - interval '1 second'
          WHERE workspace_id = $1 AND event_id = $2`,
        [workspaceA, finalEventId],
      );
      await owner.query("COMMIT");

      await worker.query(
        `SELECT *
           FROM infra.claim_jobs(
             'reaping-worker', 'foundation', 10, interval '1 minute'
           )`,
      );
      await worker.query(
        `SELECT *
           FROM infra.claim_outbox_events(
             'reaping-worker', 10, interval '1 minute'
           )`,
      );

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const terminal = await owner.query<{
        kind: string;
        status: string;
        completed: boolean;
        error_code: string | null;
      }>(
        `SELECT 'job' AS kind,
                status,
                completed_at IS NOT NULL AS completed,
                last_error->>'code' AS error_code
           FROM infra.jobs
          WHERE workspace_id = $1 AND job_id = $2
          UNION ALL
         SELECT 'outbox' AS kind,
                status,
                completed_at IS NOT NULL AS completed,
                last_error->>'code' AS error_code
           FROM infra.outbox_events
          WHERE workspace_id = $1 AND event_id = $3
          ORDER BY kind`,
        [workspaceA, finalJobId, finalEventId],
      );
      await owner.query("COMMIT");

      expect(terminal.rows).toEqual([
        {
          kind: "job",
          status: "DEAD_LETTER",
          completed: true,
          error_code: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT",
        },
        {
          kind: "outbox",
          status: "DEAD_LETTER",
          completed: true,
          error_code: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT",
        },
      ]);
    } finally {
      await Promise.all([app.end(), owner.end(), worker.end()]);
    }
  });

  it("skips pending state processing when an AgentRun terminates without a response", async () => {
    const fixture: Phase3AgentRunFixture = {
      workspaceId: workspaceA,
      principalId: principalA,
      agentId: agentA,
      configVersionId: phase3ConfigA,
      conversationId: "00000000-0000-7000-8000-000000000866",
      inputMessageId: "00000000-0000-7000-8000-000000000867",
      agentRunId: "00000000-0000-7000-8000-000000000868",
    };
    const owner = new pg.Client({ connectionString: migrationUrl });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([owner.connect(), worker.connect()]);

    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await insertPhase3AgentRunFixture(owner, fixture);
      await owner.query("COMMIT");

      await worker.query("BEGIN");
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      await worker.query(
        `UPDATE agent_runtime.agent_runs
            SET status = 'FAILED',
                failure_code = $3,
                completed_at = pg_catalog.clock_timestamp()
          WHERE workspace_id = $1 AND agent_run_id = $2`,
        [
          workspaceA,
          fixture.agentRunId,
          `unsafe failure detail\n${"x".repeat(40_000)}`,
        ],
      );
      await worker.query("COMMIT");

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const terminal = await owner.query<{
        state_processing_status: string;
        state_processing_trace: unknown;
        timestamps_match: boolean;
        state_run_count: string;
      }>(
        `SELECT run.state_processing_status,
                run.state_processing_trace,
                run.state_processed_at = run.completed_at AS timestamps_match,
                (
                  SELECT count(*)::text
                    FROM agent_runtime.state_processing_runs AS state_run
                   WHERE state_run.workspace_id = run.workspace_id
                     AND state_run.agent_run_id = run.agent_run_id
                ) AS state_run_count
           FROM agent_runtime.agent_runs AS run
          WHERE run.workspace_id = $1 AND run.agent_run_id = $2`,
        [workspaceA, fixture.agentRunId],
      );
      await owner.query("COMMIT");

      expect(terminal.rows[0]).toEqual({
        state_processing_status: "SKIPPED",
        state_processing_trace: {
          policyVersion: 1,
          outcome: "SKIPPED",
          reason: "AGENT_RUN_TERMINAL_WITHOUT_RESPONSE",
        },
        timestamps_match: true,
        state_run_count: "0",
      });
    } finally {
      await Promise.allSettled([
        owner.query("ROLLBACK"),
        worker.query("ROLLBACK"),
      ]);
      await deletePhase3AgentRunFixtures(owner, [fixture]);
      await Promise.all([owner.end(), worker.end()]);
    }
  });

  it("fails post-turn state processing on dead letter without crossing workspaces", async () => {
    const fixtureA: Phase3AgentRunFixture = {
      workspaceId: workspaceA,
      principalId: principalA,
      agentId: agentA,
      configVersionId: phase3ConfigA,
      conversationId: "00000000-0000-7000-8000-000000000869",
      inputMessageId: "00000000-0000-7000-8000-000000000870",
      agentRunId: "00000000-0000-7000-8000-000000000871",
      outputMessageId: "00000000-0000-7000-8000-000000000872",
    };
    const fixtureB: Phase3AgentRunFixture = {
      workspaceId: workspaceB,
      principalId: principalB,
      agentId: agentB,
      configVersionId: phase3ConfigB,
      conversationId: "00000000-0000-7000-8000-000000000873",
      inputMessageId: "00000000-0000-7000-8000-000000000874",
      agentRunId: "00000000-0000-7000-8000-000000000875",
      outputMessageId: "00000000-0000-7000-8000-000000000876",
    };
    const validJobId = "00000000-0000-7000-8000-000000000877";
    const crossWorkspaceJobId = "00000000-0000-7000-8000-000000000878";
    const malformedFailureJobId = "00000000-0000-7000-8000-000000000879";
    const fixtures = [fixtureA, fixtureB] as const;
    const owner = new pg.Client({ connectionString: migrationUrl });
    const worker = new pg.Client({
      connectionString: config.database.workerUrl,
    });
    await Promise.all([owner.connect(), worker.connect()]);

    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      for (const fixture of fixtures) {
        await insertPhase3AgentRunFixture(owner, fixture);
      }
      await owner.query("COMMIT");

      await worker.query("BEGIN");
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      for (const [id, agentRunId] of [
        [validJobId, fixtureA.agentRunId],
        [crossWorkspaceJobId, fixtureB.agentRunId],
      ]) {
        await worker.query(
          `INSERT INTO infra.jobs (
             workspace_id, job_id, queue_name, partition_key, job_type,
             payload_version, payload, max_attempts
           ) VALUES ($1, $2, 'post-turn', $3, 'memory.post_turn', 1,
                     pg_catalog.jsonb_build_object('agentRunId', $3::text), 1)`,
          [workspaceA, id, agentRunId],
        );
      }
      await worker.query("COMMIT");

      for (const id of [validJobId, crossWorkspaceJobId]) {
        const claimed = await worker.query<{ job_id: string }>(
          `SELECT job_id::text
             FROM infra.claim_job_by_id(
               'phase3-crashing-worker', 'post-turn', $1, $2,
               interval '1 minute'
             )`,
          [workspaceA, id],
        );
        expect(claimed.rows).toEqual([{ job_id: id }]);
      }

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE infra.jobs
            SET lease_until = pg_catalog.clock_timestamp() - interval '1 second'
          WHERE workspace_id = $1
            AND job_id IN ($2::uuid, $3::uuid)`,
        [workspaceA, validJobId, crossWorkspaceJobId],
      );
      await owner.query("COMMIT");

      for (const id of [validJobId, crossWorkspaceJobId]) {
        const reaped = await worker.query(
          `SELECT job_id
             FROM infra.claim_job_by_id(
               'phase3-reaping-worker', 'post-turn', $1, $2,
               interval '1 minute'
             )`,
          [workspaceA, id],
        );
        expect(reaped.rowCount).toBe(0);
      }

      await worker.query("BEGIN");
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        servicePrincipal,
      ]);
      await worker.query(
        `INSERT INTO infra.jobs (
           workspace_id, job_id, queue_name, partition_key, job_type,
           payload_version, payload, status, attempt_count, max_attempts,
           lease_owner, lease_until
         ) VALUES ($1, $2, 'post-turn', 'malformed-dead-letter',
                   'memory.post_turn', 1,
                   pg_catalog.jsonb_build_object('agentRunId', $3::text),
                   'RUNNING', 1001, 1001, 'phase3-malformed-worker',
                   pg_catalog.clock_timestamp() + interval '1 minute')`,
        [workspaceA, malformedFailureJobId, fixtureA.agentRunId],
      );
      await worker.query("COMMIT");

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `UPDATE infra.jobs
            SET status = 'DEAD_LETTER',
                completed_at = pg_catalog.clock_timestamp(),
                last_error = pg_catalog.jsonb_build_object('code', $3::text),
                lease_owner = NULL,
                lease_until = NULL
          WHERE workspace_id = $1 AND job_id = $2`,
        [
          workspaceA,
          malformedFailureJobId,
          `unsafe failure detail\n${"x".repeat(40_000)}`,
        ],
      );
      await owner.query("COMMIT");

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const validState = await owner.query<{
        attempt_count: number;
        decision_trace: Record<string, unknown>;
        run_status: string;
        state_status: string;
      }>(
        `SELECT state_run.attempt_count,
                state_run.decision_trace,
                run.state_processing_status AS run_status,
                state_run.status AS state_status
           FROM agent_runtime.agent_runs AS run
           JOIN agent_runtime.state_processing_runs AS state_run
             ON state_run.workspace_id = run.workspace_id
            AND state_run.agent_run_id = run.agent_run_id
          WHERE run.workspace_id = $1 AND run.agent_run_id = $2`,
        [workspaceA, fixtureA.agentRunId],
      );
      const crossWorkspaceState = await owner.query<{
        state_processing_status: string;
        state_run_count: string;
      }>(
        `SELECT run.state_processing_status,
                (
                  SELECT count(*)::text
                    FROM agent_runtime.state_processing_runs AS state_run
                   WHERE state_run.workspace_id = run.workspace_id
                     AND state_run.agent_run_id = run.agent_run_id
                ) AS state_run_count
           FROM agent_runtime.agent_runs AS run
          WHERE run.workspace_id = $1 AND run.agent_run_id = $2`,
        [workspaceB, fixtureB.agentRunId],
      );
      const jobs = await owner.query<{ status: string }>(
        `SELECT status
           FROM infra.jobs
          WHERE workspace_id = $1
            AND job_id IN ($2::uuid, $3::uuid, $4::uuid)
          ORDER BY job_id`,
        [workspaceA, validJobId, crossWorkspaceJobId, malformedFailureJobId],
      );
      await owner.query("COMMIT");

      expect(validState.rows[0]).toMatchObject({
        attempt_count: 1000,
        run_status: "FAILED",
        state_status: "FAILED",
        decision_trace: {
          policyVersion: 1,
          outcome: "FAILED",
          failureCode: "POST_TURN_DEAD_LETTER",
          attemptCount: 1000,
          attemptCountCapped: true,
        },
      });
      expect(crossWorkspaceState.rows[0]).toEqual({
        state_processing_status: "PENDING",
        state_run_count: "0",
      });
      expect(jobs.rows).toEqual([
        { status: "DEAD_LETTER" },
        { status: "DEAD_LETTER" },
        { status: "DEAD_LETTER" },
      ]);
    } finally {
      await Promise.allSettled([
        owner.query("ROLLBACK"),
        worker.query("ROLLBACK"),
      ]);
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        `DELETE FROM infra.jobs
          WHERE workspace_id = $1
            AND job_id IN ($2::uuid, $3::uuid, $4::uuid)`,
        [workspaceA, validJobId, crossWorkspaceJobId, malformedFailureJobId],
      );
      await owner.query("COMMIT");
      await deletePhase3AgentRunFixtures(owner, fixtures);
      await Promise.all([owner.end(), worker.end()]);
    }
  });

  it("proves the catalog audit fails on RLS and PUBLIC-grant regressions", async () => {
    const auditSource = await readFile(
      `${securityDirectory}/catalog-audit.sql`,
      "utf8",
    );
    const owner = new pg.Client({ connectionString: migrationUrl });
    await owner.connect();
    try {
      const vector = await owner.query(
        "SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'vector'",
      );
      // This test targets RLS/grant regression detection. The repository's
      // PostgreSQL 18 container supplies pgvector; the lightweight local
      // PostgreSQL fallback used by contributors may not.
      const auditSql =
        vector.rowCount === 0
          ? auditSource.replace(
              "ARRAY['vector', 'pgcrypto']",
              "ARRAY['pgcrypto']",
            )
          : auditSource;
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query("ALTER TABLE agent.agents NO FORCE ROW LEVEL SECURITY");
      await expect(owner.query(auditSql)).rejects.toThrow(
        /ENABLE and FORCE RLS/,
      );
      await owner.query("ROLLBACK");

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query("GRANT SELECT ON agent.agents TO PUBLIC");
      await expect(owner.query(auditSql)).rejects.toThrow(
        /PUBLIC retains a privilege/,
      );
      await owner.query("ROLLBACK");

      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      await owner.query(
        "CREATE POLICY agents_public_bypass ON agent.agents FOR SELECT TO PUBLIC USING (true)",
      );
      await expect(owner.query(auditSql)).rejects.toThrow(
        /exactly two audited policies/,
      );
      await owner.query("ROLLBACK");
    } finally {
      await owner.end();
    }
  });

  it("serializes concurrent migration runners", async () => {
    await expect(
      Promise.all([migrate(migrationUrl), migrate(migrationUrl)]),
    ).resolves.toEqual([PHASE_0_MIGRATION_VERSION, PHASE_0_MIGRATION_VERSION]);
  });
});
