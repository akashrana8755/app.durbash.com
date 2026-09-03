import { createHash } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  loadTestConfig,
  principalA,
  workspaceA,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const KNOWLEDGE_BASE_ID = "10000000-0000-7000-8000-000000000501";
const SOURCE_ID = "a0000000-0000-7000-8000-000000000101";
const FIXTURE_TITLE = "Phase 10 ingestion security fixture";
const WORKER_PRINCIPAL_ID = "00000000-0000-7000-8000-000000000900";
const WORKER_ID = "phase10-security-worker";
const TRACE_ID = "a0000000-0000-7000-8000-000000000102";
const ARTIFACT = Buffer.from("Phase 10 fenced Knowledge ingestion fixture");
const ARTIFACT_HASH = createHash("sha256").update(ARTIFACT).digest("hex");

interface AdmissionRow {
  readonly ingestion_run_id: string;
  readonly document_version_id: string;
  readonly artifact_id: string;
  readonly job_id: string;
}

interface ClaimedJobRow {
  readonly lease_owner: string;
  readonly lease_version: string;
}

let owner: pg.Client;
let app: pg.Client;
let worker: pg.Client;
let admission: AdmissionRow;

describe.sequential("Phase 10 governed ingestion security", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    app = new pg.Client({ connectionString: config.database.url });
    worker = new pg.Client({ connectionString: config.database.workerUrl });
    await Promise.all([owner.connect(), app.connect(), worker.connect()]);
    await owner.query("SET ROLE durbash_owner");
    await cleanupFixture(owner);
    admission = await admitFixture(app);
  });

  afterAll(async () => {
    try {
      if (owner !== undefined) await cleanupFixture(owner);
    } finally {
      await Promise.all([owner?.end(), app?.end(), worker?.end()]);
    }
  });

  it("exposes only the reviewed runtime capabilities", async () => {
    const privileges = await owner.query<{
      app_can_admit: boolean;
      app_can_begin: boolean;
      worker_can_admit: boolean;
      worker_can_begin: boolean;
      app_can_read_artifacts: boolean;
      worker_can_read_artifacts: boolean;
      app_can_write_sources: boolean;
      worker_can_write_sources: boolean;
      worker_can_write_versions: boolean;
      worker_can_write_chunks: boolean;
      worker_can_write_embeddings: boolean;
    }>(
      `SELECT pg_catalog.has_function_privilege(
                'durbash_app',
                'knowledge.admit_ingestion(uuid,uuid,uuid,text,text,text,text,text[],timestamptz,timestamptz,jsonb,jsonb,text,bytea,text,text,integer,integer,text)',
                'EXECUTE'
              ) AS app_can_admit,
              pg_catalog.has_function_privilege(
                'durbash_app',
                'knowledge.begin_ingestion(uuid,uuid,uuid,text,bigint)',
                'EXECUTE'
              ) AS app_can_begin,
              pg_catalog.has_function_privilege(
                'durbash_worker',
                'knowledge.admit_ingestion(uuid,uuid,uuid,text,text,text,text,text[],timestamptz,timestamptz,jsonb,jsonb,text,bytea,text,text,integer,integer,text)',
                'EXECUTE'
              ) AS worker_can_admit,
              pg_catalog.has_function_privilege(
                'durbash_worker',
                'knowledge.begin_ingestion(uuid,uuid,uuid,text,bigint)',
                'EXECUTE'
              ) AS worker_can_begin,
              pg_catalog.has_table_privilege(
                'durbash_app', 'knowledge.source_artifacts', 'SELECT'
              ) AS app_can_read_artifacts,
              pg_catalog.has_table_privilege(
                'durbash_worker', 'knowledge.source_artifacts', 'SELECT'
              ) AS worker_can_read_artifacts,
              pg_catalog.has_table_privilege(
                'durbash_app', 'knowledge.sources', 'INSERT,UPDATE'
              ) AS app_can_write_sources,
              pg_catalog.has_table_privilege(
                'durbash_worker', 'knowledge.sources', 'INSERT,UPDATE'
              ) AS worker_can_write_sources,
              pg_catalog.has_table_privilege(
                'durbash_worker', 'knowledge.document_versions', 'INSERT,UPDATE'
              ) AS worker_can_write_versions,
              pg_catalog.has_table_privilege(
                'durbash_worker', 'knowledge.chunks', 'INSERT'
              ) AS worker_can_write_chunks,
              pg_catalog.has_table_privilege(
                'durbash_worker', 'knowledge.chunk_embeddings', 'INSERT,UPDATE,DELETE'
              ) AS worker_can_write_embeddings`,
    );
    expect(privileges.rows[0]).toEqual({
      app_can_admit: true,
      app_can_begin: false,
      worker_can_admit: false,
      worker_can_begin: true,
      app_can_read_artifacts: false,
      worker_can_read_artifacts: false,
      app_can_write_sources: false,
      worker_can_write_sources: false,
      worker_can_write_versions: false,
      worker_can_write_chunks: false,
      worker_can_write_embeddings: false,
    });

    await expectTenantError(
      app,
      principalA,
      "SELECT content FROM knowledge.source_artifacts LIMIT 1",
      [],
      "42501",
    );
    await expectTenantError(
      worker,
      WORKER_PRINCIPAL_ID,
      "SELECT content FROM knowledge.source_artifacts LIMIT 1",
      [],
      "42501",
    );
    await expectTenantError(
      app,
      principalA,
      `SELECT * FROM knowledge.begin_ingestion(
         $1::uuid, $2::uuid, $3::uuid, $4, $5::bigint
       )`,
      [workspaceA, admission.ingestion_run_id, admission.job_id, WORKER_ID, 1],
      "42501",
    );
    await expectTenantError(
      worker,
      WORKER_PRINCIPAL_ID,
      `SELECT * FROM knowledge.admit_ingestion(
         $1::uuid, $2::uuid, $3::uuid, 'TEXT', $4,
         'INTERNAL', 'APPROVED', ARRAY['ASSIGNED_KNOWLEDGE_BASE']::text[],
         NULL::timestamptz, NULL::timestamptz, '{}'::jsonb, '{}'::jsonb,
         'text/plain', $5::bytea, $6, 'phase10-governed-ingestion-v1',
         3, 3, 'phase10-forbidden-worker-admission'
       )`,
      [
        workspaceA,
        KNOWLEDGE_BASE_ID,
        SOURCE_ID,
        FIXTURE_TITLE,
        ARTIFACT,
        ARTIFACT_HASH,
      ],
      "42501",
    );
    await expectTenantError(
      worker,
      WORKER_PRINCIPAL_ID,
      `UPDATE knowledge.sources
          SET updated_at = updated_at
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
      "42501",
    );
  });

  it("rejects wrong-owner and stale-version worker fences before state changes", async () => {
    const claimed = await worker.query<ClaimedJobRow>(
      `SELECT lease_owner, lease_version::text AS lease_version
         FROM infra.claim_job_by_id(
           $1, 'knowledge-ingestion', $2::uuid, $3::uuid, interval '30 seconds'
         )`,
      [WORKER_ID, workspaceA, admission.job_id],
    );
    const fence = claimed.rows[0];
    if (fence === undefined)
      throw new Error("Security fixture job was not claimed");
    const leaseVersion = Number(fence.lease_version);
    expect(fence.lease_owner).toBe(WORKER_ID);
    expect(leaseVersion).toBeGreaterThan(0);

    await expectTenantError(
      worker,
      WORKER_PRINCIPAL_ID,
      `SELECT * FROM knowledge.begin_ingestion(
         $1::uuid, $2::uuid, $3::uuid, $4, $5::bigint
       )`,
      [
        workspaceA,
        admission.ingestion_run_id,
        admission.job_id,
        "phase10-wrong-worker",
        leaseVersion,
      ],
      "40001",
    );
    await expectTenantError(
      worker,
      WORKER_PRINCIPAL_ID,
      `SELECT * FROM knowledge.begin_ingestion(
         $1::uuid, $2::uuid, $3::uuid, $4, $5::bigint
       )`,
      [
        workspaceA,
        admission.ingestion_run_id,
        admission.job_id,
        WORKER_ID,
        leaseVersion + 1,
      ],
      "40001",
    );
    await expectTenantError(
      worker,
      WORKER_PRINCIPAL_ID,
      `SELECT * FROM knowledge.fail_ingestion(
         $1::uuid, $2::uuid, $3::uuid, $4, $5::bigint,
         'KNOWLEDGE_PDF_INVALID',
         '{"stage":"PROCESS","reason":"KNOWLEDGE_PDF_INVALID","retryable":false,"attempt":1}'::jsonb,
         true
       )`,
      [
        workspaceA,
        admission.ingestion_run_id,
        admission.job_id,
        WORKER_ID,
        leaseVersion + 1,
      ],
      "40001",
    );

    const unchanged = await owner.query<{
      ingestion_status: string;
      version_status: string;
      current_document_version_id: string | null;
      corpus_generation: number;
    }>(
      `SELECT run.status AS ingestion_status,
              version.lifecycle_status AS version_status,
              source.current_document_version_id::text
                AS current_document_version_id,
              source.corpus_generation::integer AS corpus_generation
         FROM knowledge.ingestion_runs AS run
         JOIN knowledge.document_versions AS version
           ON version.workspace_id = run.workspace_id
          AND version.document_version_id = run.document_version_id
         JOIN knowledge.sources AS source
           ON source.workspace_id = run.workspace_id
          AND source.source_id = run.source_id
        WHERE run.workspace_id = $1::uuid
          AND run.ingestion_run_id = $2::uuid`,
      [workspaceA, admission.ingestion_run_id],
    );
    expect(unchanged.rows[0]).toEqual({
      ingestion_status: "QUEUED",
      version_status: "DRAFT",
      current_document_version_id: null,
      corpus_generation: 0,
    });
  });
});

async function admitFixture(client: pg.Client): Promise<AdmissionRow> {
  await client.query("BEGIN");
  await client.query("SELECT platform.set_tenant_context($1, $2)", [
    workspaceA,
    principalA,
  ]);
  try {
    const result = await client.query<AdmissionRow>(
      `SELECT ingestion_run_id::text AS ingestion_run_id,
              document_version_id::text AS document_version_id,
              artifact_id::text AS artifact_id,
              job_id::text AS job_id
         FROM knowledge.admit_ingestion(
           $1::uuid,
           $2::uuid,
           $3::uuid,
           'TEXT',
           $4,
           'INTERNAL',
           'APPROVED',
           ARRAY['ASSIGNED_KNOWLEDGE_BASE']::text[],
           NULL::timestamptz,
           NULL::timestamptz,
           '{}'::jsonb,
           '{}'::jsonb,
           'text/plain',
           $5::bytea,
           $6,
           'phase10-governed-ingestion-v1',
           3,
           3,
           $7
         )`,
      [
        workspaceA,
        KNOWLEDGE_BASE_ID,
        SOURCE_ID,
        FIXTURE_TITLE,
        ARTIFACT,
        ARTIFACT_HASH,
        TRACE_ID,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Security admission was absent");
    await client.query("COMMIT");
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function expectTenantError(
  client: pg.Client,
  principalId: string,
  statement: string,
  values: readonly unknown[],
  expectedCode: string,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalId,
    ]);
    try {
      await client.query(statement, [...values]);
      throw new Error(`Expected PostgreSQL error ${expectedCode}`);
    } catch (error) {
      expect(error).toMatchObject({ code: expectedCode });
    }
  } finally {
    await client.query("ROLLBACK");
  }
}

async function cleanupFixture(client: pg.Client): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE durbash_owner");
  try {
    const runs = await client.query<{
      ingestion_run_id: string;
      job_id: string;
    }>(
      `SELECT ingestion_run_id::text AS ingestion_run_id,
              job_id::text AS job_id
         FROM knowledge.ingestion_runs
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
    );
    const ingestionIds = runs.rows.map((row) => row.ingestion_run_id);
    const jobIds = runs.rows.map((row) => row.job_id);
    const outbox = await client.query<{ event_id: string }>(
      `SELECT event_id::text AS event_id
         FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND (
            payload ->> 'ingestionId' = ANY($2::text[])
            OR aggregate_id = $3
          )`,
      [workspaceA, ingestionIds, SOURCE_ID],
    );
    const eventIds = outbox.rows.map((row) => row.event_id);

    await client.query(
      `DELETE FROM infra.inbox_receipts
        WHERE workspace_id = $1::uuid
          AND message_id = ANY($2::text[])`,
      [workspaceA, eventIds],
    );
    await client.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_id = ANY($2::uuid[])`,
      [workspaceA, eventIds],
    );
    await client.query(
      `DELETE FROM knowledge.ingestion_events
        WHERE workspace_id = $1::uuid
          AND ingestion_run_id = ANY($2::uuid[])`,
      [workspaceA, ingestionIds],
    );
    await client.query(
      `DELETE FROM knowledge.ingestion_runs
        WHERE workspace_id = $1::uuid
          AND ingestion_run_id = ANY($2::uuid[])`,
      [workspaceA, ingestionIds],
    );
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = NULL,
              corpus_generation = 0
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.chunk_embeddings
        WHERE workspace_id = $1::uuid
          AND chunk_id IN (
            SELECT chunk_id
              FROM knowledge.chunks
             WHERE workspace_id = $1::uuid
               AND source_id = $2::uuid
          )`,
      [workspaceA, SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.chunks
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.document_versions
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.source_artifacts
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.sources
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, SOURCE_ID],
    );
    await client.query(
      `DELETE FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND job_id = ANY($2::uuid[])`,
      [workspaceA, jobIds],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
