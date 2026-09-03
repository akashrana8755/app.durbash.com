import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DeterministicKnowledgeEmbeddingProvider,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  hashKnowledgeArtifact,
  type KnowledgeArtifact,
  type KnowledgeIngestionAdmission,
  type KnowledgeIngestionFence,
  type ProcessedKnowledgeArtifact,
} from "@durbash/knowledge";
import { PostgresKnowledgeIngestionRepository } from "@durbash/knowledge/postgres";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  knowledgeBaseId,
  knowledgeSourceId,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
  type IdGenerator,
} from "@durbash/shared";

import {
  loadTestConfig,
  principalA,
  workspaceA,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const KNOWLEDGE_BASE_ID = "10000000-0000-7000-8000-000000000501";
const REPLAY_SOURCE_ID = "a1000000-0000-7000-8000-000000000101";
const MONOTONIC_SOURCE_ID = "a1000000-0000-7000-8000-000000000201";
const WORKER_ID = "phase10-database-integration-worker";

const actor: ActorContext = Object.freeze({
  requestId: requestId("a1000000-0000-7000-8000-000000000001"),
  traceId: traceId("a1000000-0000-7000-8000-000000000002"),
  workspaceId: workspaceId(workspaceA),
  principalId: principalId(principalA),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: Object.freeze(["knowledge:read", "knowledge:write"]),
  permissionsVersion: 2,
});

const processor = new KnowledgeArtifactProcessor({
  embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
  extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
});

let owner: pg.Client;
let worker: pg.Client;
let appConnection: PostgresConnection;
let workerConnection: PostgresConnection;
let appUnitOfWork: PostgresTenantUnitOfWork;
let workerUnitOfWork: PostgresTenantUnitOfWork;

describe.sequential("Phase 10 governed ingestion database ordering", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    worker = new pg.Client({ connectionString: config.database.workerUrl });
    appConnection = connection(
      config.database.url,
      "phase10-database-integration-app",
    );
    workerConnection = connection(
      config.database.workerUrl,
      "phase10-database-integration-worker",
    );
    appUnitOfWork = new PostgresTenantUnitOfWork(appConnection);
    workerUnitOfWork = new PostgresTenantUnitOfWork(workerConnection);
    await Promise.all([owner.connect(), worker.connect()]);
    await owner.query("SET ROLE durbash_owner");
    await cleanupFixtures();
  });

  afterAll(async () => {
    try {
      if (owner !== undefined) await cleanupFixtures();
    } finally {
      await Promise.all([
        owner?.end(),
        worker?.end(),
        appConnection?.destroy(),
        workerConnection?.destroy(),
      ]);
    }
  });

  it("replays an exact adapter publication with regenerated surrogate chunk IDs", async () => {
    const ids = new RecordingIdGenerator(0x1000);
    const repository = new PostgresKnowledgeIngestionRepository(ids);
    const artifact = textArtifact(
      "A replayed publication keeps its original storage identity.",
    );
    const admission = await admit(
      repository,
      REPLAY_SOURCE_ID,
      "Phase 10 adapter replay fixture",
      artifact,
      "a1000000-0000-7000-8000-000000000103",
    );
    const fence = await claim(admission);
    const processed = await beginAndProcess(repository, fence);
    expect(processed.chunks).toHaveLength(1);

    const first = await publish(repository, fence, processed);
    expect(first).toEqual({ published: true, corpusGeneration: 1 });

    const second = await publish(repository, fence, processed);
    expect(second).toEqual({ published: false, corpusGeneration: 1 });
    expect(ids.generated).toHaveLength(2);
    expect(ids.generated[0]).not.toBe(ids.generated[1]);

    const persisted = await owner.query<{
      chunk_id: string;
      chunk_count: number;
      ready_event_count: number;
      activation_event_count: number;
    }>(
      `SELECT pg_catalog.min(chunk.chunk_id::text) AS chunk_id,
              pg_catalog.count(DISTINCT chunk.chunk_id)::integer
                AS chunk_count,
              pg_catalog.count(DISTINCT ingestion_event.ingestion_event_id)
                FILTER (
                  WHERE ingestion_event.event_type = 'INGESTION_READY'
                )::integer AS ready_event_count,
              pg_catalog.count(DISTINCT outbox.event_id)
                FILTER (
                  WHERE outbox.event_type = 'knowledge.version.activated'
                )::integer AS activation_event_count
         FROM knowledge.ingestion_runs AS run
         JOIN knowledge.chunks AS chunk
           ON chunk.workspace_id = run.workspace_id
          AND chunk.document_version_id = run.document_version_id
         LEFT JOIN knowledge.ingestion_events AS ingestion_event
           ON ingestion_event.workspace_id = run.workspace_id
          AND ingestion_event.ingestion_run_id = run.ingestion_run_id
         LEFT JOIN infra.outbox_events AS outbox
           ON outbox.workspace_id = run.workspace_id
          AND outbox.payload ->> 'ingestionId' = run.ingestion_run_id::text
        WHERE run.workspace_id = $1::uuid
          AND run.ingestion_run_id = $2::uuid`,
      [workspaceA, admission.ingestionId],
    );
    expect(persisted.rows[0]).toEqual({
      chunk_id: ids.generated[0],
      chunk_count: 1,
      ready_event_count: 1,
      activation_event_count: 1,
    });

    await completeJob(fence);
  });

  it("never activates a delayed older retry over a newer published version", async () => {
    const repository = new PostgresKnowledgeIngestionRepository(
      new RecordingIdGenerator(0x2000),
    );
    const oldArtifact = textArtifact(
      "This older version is interrupted before publication.",
    );
    const oldAdmission = await admit(
      repository,
      MONOTONIC_SOURCE_ID,
      "Phase 10 monotonic activation fixture",
      oldArtifact,
      "a1000000-0000-7000-8000-000000000203",
    );
    const oldFenceAttemptOne = await claim(oldAdmission);
    const oldProcessed = await beginAndProcess(repository, oldFenceAttemptOne);
    await expect(
      workerUnitOfWork.withActor(actor, (scope) =>
        repository.fail(scope, oldFenceAttemptOne, {
          failureCode: "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
          safeDetail: {
            stage: "PROCESS",
            reason: "TEST_RETRY",
            retryable: true,
            attempt: 1,
          },
          terminal: false,
        }),
      ),
    ).resolves.toBe(false);
    await failJob(oldFenceAttemptOne, "TEST_RETRY");

    const newArtifact = textArtifact(
      "This newer version becomes the authoritative current publication.",
    );
    const newAdmission = await admit(
      repository,
      MONOTONIC_SOURCE_ID,
      "Phase 10 monotonic activation fixture",
      newArtifact,
      "a1000000-0000-7000-8000-000000000204",
    );
    const newFence = await claim(newAdmission);
    const newProcessed = await beginAndProcess(repository, newFence);
    await expect(publish(repository, newFence, newProcessed)).resolves.toEqual({
      published: true,
      corpusGeneration: 1,
    });
    await completeJob(newFence);

    const oldFenceAttemptTwo = await claim(oldAdmission);
    const oldRetry = await workerUnitOfWork.withActor(actor, (scope) =>
      repository.begin(scope, oldFenceAttemptTwo),
    );
    expect(oldRetry.kind).toBe("PROCESS");
    await expect(
      publish(repository, oldFenceAttemptTwo, oldProcessed),
    ).rejects.toMatchObject({
      code: "KNOWLEDGE_INGESTION_STATE_INVALID",
      retryable: false,
    });

    await expect(
      workerUnitOfWork.withActor(actor, (scope) =>
        repository.fail(scope, oldFenceAttemptTwo, {
          failureCode: "KNOWLEDGE_INGESTION_FAILED",
          safeDetail: {
            stage: "PUBLISH",
            reason: "SUPERSEDED_VERSION",
            retryable: false,
            attempt: 2,
          },
          terminal: true,
        }),
      ),
    ).resolves.toBe(true);

    const state = await owner.query<{
      current_document_version_id: string;
      corpus_generation: number;
      old_run_status: string;
      old_version_status: string;
      old_chunk_count: number;
      new_run_status: string;
      new_version_status: string;
      old_version: number;
      new_version: number;
    }>(
      `SELECT source.current_document_version_id::text
                AS current_document_version_id,
              source.corpus_generation::integer AS corpus_generation,
              old_run.status AS old_run_status,
              old_version.lifecycle_status AS old_version_status,
              (
                SELECT pg_catalog.count(*)::integer
                FROM knowledge.chunks AS chunk
                WHERE chunk.workspace_id = old_run.workspace_id
                  AND chunk.document_version_id =
                        old_run.document_version_id
              ) AS old_chunk_count,
              new_run.status AS new_run_status,
              new_version.lifecycle_status AS new_version_status,
              old_version.version AS old_version,
              new_version.version AS new_version
         FROM knowledge.sources AS source
         JOIN knowledge.ingestion_runs AS old_run
           ON old_run.workspace_id = source.workspace_id
          AND old_run.ingestion_run_id = $3::uuid
         JOIN knowledge.document_versions AS old_version
           ON old_version.workspace_id = old_run.workspace_id
          AND old_version.document_version_id = old_run.document_version_id
         JOIN knowledge.ingestion_runs AS new_run
           ON new_run.workspace_id = source.workspace_id
          AND new_run.ingestion_run_id = $4::uuid
         JOIN knowledge.document_versions AS new_version
           ON new_version.workspace_id = new_run.workspace_id
          AND new_version.document_version_id = new_run.document_version_id
        WHERE source.workspace_id = $1::uuid
          AND source.source_id = $2::uuid`,
      [
        workspaceA,
        MONOTONIC_SOURCE_ID,
        oldAdmission.ingestionId,
        newAdmission.ingestionId,
      ],
    );
    expect(state.rows[0]).toEqual({
      current_document_version_id: newAdmission.versionId,
      corpus_generation: 1,
      old_run_status: "FAILED",
      old_version_status: "FAILED",
      old_chunk_count: 0,
      new_run_status: "READY",
      new_version_status: "READY",
      old_version: 1,
      new_version: 2,
    });
  });
});

function connection(url: string, applicationName: string): PostgresConnection {
  return new PostgresConnection({
    url,
    poolMin: 0,
    poolMax: 1,
    applicationName,
    statementTimeoutMs: 5_000,
    lockTimeoutMs: 2_000,
  });
}

function textArtifact(content: string): KnowledgeArtifact {
  return {
    sourceType: "TEXT",
    mediaType: "text/plain",
    bytes: Uint8Array.from(Buffer.from(content, "utf8")),
  };
}

async function admit(
  repository: PostgresKnowledgeIngestionRepository,
  sourceIdValue: string,
  title: string,
  artifact: KnowledgeArtifact,
  traceIdValue: string,
): Promise<KnowledgeIngestionAdmission> {
  return appUnitOfWork.withActor(actor, (scope) =>
    repository.admit(scope, {
      knowledgeBaseId: knowledgeBaseId(KNOWLEDGE_BASE_ID),
      sourceId: knowledgeSourceId(sourceIdValue),
      sourceType: artifact.sourceType,
      title,
      sensitivity: "INTERNAL",
      authority: "APPROVED",
      audience: Object.freeze(["ASSIGNED_KNOWLEDGE_BASE"]),
      effectiveFrom: null,
      effectiveUntil: null,
      sourceMetadata: Object.freeze({}),
      artifact,
      artifactMetadata: Object.freeze({}),
      artifactHash: hashKnowledgeArtifact(artifact.bytes),
      pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
      jobMaxAttempts: 5,
      outboxMaxAttempts: 5,
      traceId: traceId(traceIdValue),
    }),
  );
}

async function claim(
  admission: KnowledgeIngestionAdmission,
): Promise<KnowledgeIngestionFence> {
  const result = await worker.query<{
    lease_owner: string;
    lease_version: string | number;
  }>(
    `SELECT lease_owner, lease_version
       FROM infra.claim_job_by_id(
         $1, 'knowledge-ingestion', $2::uuid, $3::uuid,
         interval '30 seconds'
       )`,
    [WORKER_ID, workspaceA, admission.jobId],
  );
  const claimed = result.rows[0];
  if (claimed === undefined) throw new Error("Ingestion job was not claimable");
  return {
    ingestionId: admission.ingestionId,
    jobId: admission.jobId,
    workerId: claimed.lease_owner,
    leaseVersion: Number(claimed.lease_version),
  };
}

async function beginAndProcess(
  repository: PostgresKnowledgeIngestionRepository,
  fence: KnowledgeIngestionFence,
): Promise<ProcessedKnowledgeArtifact> {
  const work = await workerUnitOfWork.withActor(actor, (scope) =>
    repository.begin(scope, fence),
  );
  if (work.kind !== "PROCESS") {
    throw new Error(`Expected PROCESS work, received ${work.kind}`);
  }
  return processor.process(work.artifact);
}

function publish(
  repository: PostgresKnowledgeIngestionRepository,
  fence: KnowledgeIngestionFence,
  artifact: ProcessedKnowledgeArtifact,
) {
  return workerUnitOfWork.withActor(actor, (scope) =>
    repository.publish(scope, fence, artifact, 5),
  );
}

async function completeJob(fence: KnowledgeIngestionFence): Promise<void> {
  await transitionJob(
    `SELECT infra.complete_job(
       $1::uuid, $2::uuid, $3, $4::bigint, '{}'::jsonb
     ) AS transitioned`,
    [workspaceA, fence.jobId, fence.workerId, fence.leaseVersion],
  );
}

async function failJob(
  fence: KnowledgeIngestionFence,
  failureCode: string,
): Promise<void> {
  await transitionJob(
    `SELECT infra.fail_job(
       $1::uuid, $2::uuid, $3, $4::bigint, $5,
       pg_catalog.clock_timestamp()
     ) AS transitioned`,
    [workspaceA, fence.jobId, fence.workerId, fence.leaseVersion, failureCode],
  );
}

async function transitionJob(
  statement: string,
  values: readonly unknown[],
): Promise<void> {
  await worker.query("BEGIN");
  try {
    await worker.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalA,
    ]);
    const result = await worker.query<{ transitioned: boolean }>(statement, [
      ...values,
    ]);
    expect(result.rows[0]?.transitioned).toBe(true);
    await worker.query("COMMIT");
  } catch (error) {
    await worker.query("ROLLBACK");
    throw error;
  }
}

async function cleanupFixtures(): Promise<void> {
  const sourceIds = [REPLAY_SOURCE_ID, MONOTONIC_SOURCE_ID];
  await owner.query("BEGIN");
  try {
    const identities = await owner.query<{
      ingestion_ids: string[];
      job_ids: string[];
      outbox_ids: string[];
    }>(
      `SELECT COALESCE(
                pg_catalog.array_agg(DISTINCT run.ingestion_run_id)
                  FILTER (WHERE run.ingestion_run_id IS NOT NULL),
                ARRAY[]::uuid[]
              )::text[] AS ingestion_ids,
              COALESCE(
                pg_catalog.array_agg(DISTINCT run.job_id)
                  FILTER (WHERE run.job_id IS NOT NULL),
                ARRAY[]::uuid[]
              )::text[] AS job_ids,
              COALESCE(
                pg_catalog.array_agg(DISTINCT outbox.event_id)
                  FILTER (WHERE outbox.event_id IS NOT NULL),
                ARRAY[]::uuid[]
              )::text[] AS outbox_ids
         FROM knowledge.sources AS source
         LEFT JOIN knowledge.ingestion_runs AS run
           ON run.workspace_id = source.workspace_id
          AND run.source_id = source.source_id
         LEFT JOIN infra.outbox_events AS outbox
           ON outbox.workspace_id = source.workspace_id
          AND (
            outbox.payload ->> 'ingestionId' = run.ingestion_run_id::text
            OR outbox.aggregate_id = source.source_id::text
          )
        WHERE source.workspace_id = $1::uuid
          AND source.source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    const row = identities.rows[0] ?? {
      ingestion_ids: [],
      job_ids: [],
      outbox_ids: [],
    };

    await owner.query(
      `DELETE FROM infra.inbox_receipts
        WHERE workspace_id = $1::uuid
          AND message_id = ANY($2::text[])`,
      [workspaceA, row.outbox_ids],
    );
    await owner.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_id = ANY($2::uuid[])`,
      [workspaceA, row.outbox_ids],
    );
    await owner.query(
      `DELETE FROM knowledge.ingestion_events
        WHERE workspace_id = $1::uuid
          AND ingestion_run_id = ANY($2::uuid[])`,
      [workspaceA, row.ingestion_ids],
    );
    await owner.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = NULL,
              corpus_generation = 0
        WHERE workspace_id = $1::uuid
          AND source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    await owner.query(
      `DELETE FROM knowledge.chunk_embeddings AS embedding
        USING knowledge.chunks AS chunk
        WHERE embedding.workspace_id = chunk.workspace_id
          AND embedding.chunk_id = chunk.chunk_id
          AND chunk.workspace_id = $1::uuid
          AND chunk.source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    await owner.query(
      `DELETE FROM knowledge.chunks
        WHERE workspace_id = $1::uuid
          AND source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    await owner.query(
      `DELETE FROM knowledge.ingestion_runs
        WHERE workspace_id = $1::uuid
          AND ingestion_run_id = ANY($2::uuid[])`,
      [workspaceA, row.ingestion_ids],
    );
    await owner.query(
      `DELETE FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND job_id = ANY($2::uuid[])`,
      [workspaceA, row.job_ids],
    );
    await owner.query(
      `DELETE FROM knowledge.document_versions
        WHERE workspace_id = $1::uuid
          AND source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    await owner.query(
      `DELETE FROM knowledge.source_artifacts
        WHERE workspace_id = $1::uuid
          AND source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    await owner.query(
      `DELETE FROM knowledge.sources
        WHERE workspace_id = $1::uuid
          AND source_id = ANY($2::uuid[])`,
      [workspaceA, sourceIds],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

class RecordingIdGenerator implements IdGenerator {
  readonly generated: string[] = [];
  #next: number;

  constructor(start: number) {
    this.#next = start;
  }

  next(): string {
    const suffix = this.#next.toString(16).padStart(12, "0");
    this.#next += 1;
    const value = `a1000000-0000-7000-8000-${suffix}`;
    this.generated.push(value);
    return value;
  }
}
