import pg from "pg";

import { eventId, jobId, type EventId, type JobId } from "@durbash/shared";

import type { KernelEvaluationAuthorization } from "../evaluation/evaluation-safety.js";
import { authorizedEvaluationDatabaseUrl } from "../evaluation/evaluation-safety.js";
import { agentB, principalB, workspaceB } from "./test-environment.js";

const evaluationKnowledgeBaseId =
  "10000000-0000-7000-8000-000000000501" as const;
const evaluationContactId = "10000000-0000-7000-8000-000000000001" as const;
const ingestionScope = "knowledge.source.create@1" as const;
const ownerLabelPattern =
  /^__durbash_eval__:kernel\.knowledge-ingestion@1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const supportMessage = "Knowledge ingestion evaluation retrieval support";

export interface KnowledgeIngestionEvaluationOwner {
  readonly workspaceId: typeof workspaceB;
  readonly principalId: typeof principalB;
  readonly agentId: typeof agentB;
  readonly knowledgeBaseId: typeof evaluationKnowledgeBaseId;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly workerId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly agentRunId: string;
  readonly retrievalRunId: string;
}

export interface KnowledgeIngestionEvaluationWork {
  readonly jobId: JobId;
  readonly queuedEventId: EventId;
}

export interface KnowledgeIngestionEvaluationDurableState {
  readonly artifactHashMatches: boolean;
  readonly chunkCount: number;
  readonly chunkHashesMatch: boolean;
  readonly corpusGeneration: number;
  readonly currentVersionMatches: boolean;
  readonly embeddingCount: number;
  readonly embeddingHashesMatch: boolean;
  readonly ingestionEventTypes: readonly string[];
  readonly ingestionStatus: string;
  readonly jobAttemptCount: number;
  readonly jobLeaseVersion: number;
  readonly jobStatus: string;
  readonly pipelineVersion: string;
  readonly queuedOutboxStatus: string;
  readonly activationEventCount: number;
  readonly retrievalCandidateCount: number;
  readonly retrievalResultCount: number;
  readonly retrievalStatus: string;
  readonly retrievalStrategy: string;
  readonly selectedPublishedVersionCount: number;
  readonly versionStatus: string;
}

interface OwnedIngestionGraph {
  readonly artifact_id: string;
  readonly document_version_id: string;
  readonly ingestion_run_id: string;
  readonly job_id: string;
  readonly pipeline_version: string;
  readonly source_id: string;
  readonly source_title: string;
  readonly source_type: string;
  readonly submitted_by_principal_id: string;
}

function assertOwner(owner: KnowledgeIngestionEvaluationOwner): void {
  if (
    owner.workspaceId !== workspaceB ||
    owner.principalId !== principalB ||
    owner.agentId !== agentB ||
    owner.knowledgeBaseId !== evaluationKnowledgeBaseId ||
    !ownerLabelPattern.test(owner.idempotencyKey) ||
    !/^[0-9a-f]{64}$/.test(owner.requestHash) ||
    owner.workerId !== `durbash-eval:${owner.idempotencyKey.slice(-36)}` ||
    ![
      owner.conversationId,
      owner.messageId,
      owner.agentRunId,
      owner.retrievalRunId,
    ].every((value) => uuidPattern.test(value))
  ) {
    throw new Error("Knowledge ingestion evaluation owner is invalid");
  }
}

async function assertEvaluationFixture(client: pg.Client): Promise<void> {
  const session = await client.query<{
    current_database: string;
    current_user: string;
  }>(
    "SELECT pg_catalog.current_database() AS current_database, current_user AS current_user",
  );
  if (
    session.rows[0]?.current_database !== "durbash" ||
    session.rows[0]?.current_user !== "durbash_migrator"
  ) {
    throw new Error("Knowledge ingestion evaluation database is invalid");
  }

  await client.query("SET LOCAL ROLE durbash_owner");
  const fixture = await client.query<{ fixture_count: number }>(
    `SELECT pg_catalog.count(*)::integer AS fixture_count
       FROM platform.workspaces AS workspace
       JOIN iam.workspace_memberships AS membership
         ON membership.workspace_id = workspace.workspace_id
        AND membership.principal_id = $2::uuid
       JOIN iam.principals AS principal
         ON principal.principal_id = membership.principal_id
       JOIN agent.agents AS agent_row
         ON agent_row.workspace_id = workspace.workspace_id
        AND agent_row.agent_id = $3::uuid
       JOIN knowledge.agent_knowledge_bases AS assignment
         ON assignment.workspace_id = agent_row.workspace_id
        AND assignment.agent_id = agent_row.agent_id
        AND assignment.knowledge_base_id = $4::uuid
        AND assignment.revoked_at IS NULL
       JOIN knowledge.knowledge_bases AS knowledge_base
         ON knowledge_base.workspace_id = assignment.workspace_id
        AND knowledge_base.knowledge_base_id = assignment.knowledge_base_id
       JOIN crm.contacts AS contact
         ON contact.workspace_id = workspace.workspace_id
        AND contact.contact_id = $5::uuid
      WHERE workspace.workspace_id = $1::uuid
        AND workspace.slug = 'workspace-b'
        AND workspace.status = 'ACTIVE'
        AND workspace.settings ->> 'environment' = 'evaluation'
        AND principal.external_subject = 'durbash-evaluation-runner'
        AND principal.status = 'ACTIVE'
        AND principal.metadata ->> 'fixture' = 'evaluation'
        AND membership.status = 'ACTIVE'
        AND membership.role = 'OWNER'
        AND membership.permissions @> ARRAY['knowledge:read', 'knowledge:write']::text[]
        AND agent_row.slug = 'evaluation-assistant'
        AND agent_row.status = 'ACTIVE'
        AND knowledge_base.status = 'ACTIVE'
        AND contact.status = 'ACTIVE'`,
    [
      workspaceB,
      principalB,
      agentB,
      evaluationKnowledgeBaseId,
      evaluationContactId,
    ],
  );
  if (fixture.rows[0]?.fixture_count !== 1) {
    throw new Error("Knowledge ingestion evaluation fixture is invalid");
  }
}

async function asEvaluationOwner<T>(
  authorization: KernelEvaluationAuthorization,
  operation: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: authorizedEvaluationDatabaseUrl(authorization),
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    lock_timeout: 2_000,
    application_name: "durbash-knowledge-ingestion-evaluation-admin",
  });
  let connected = false;
  let transactionStarted = false;
  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN");
    transactionStarted = true;
    await assertEvaluationFixture(client);
    const result = await operation(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (connected) await client.end();
  }
}

export async function prepareKnowledgeIngestionEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: KnowledgeIngestionEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await asEvaluationOwner(authorization, async (client) => {
    await client.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         contact_id, agent_id, status, ownership, automation_mode, version,
         last_message_sequence, created_by_principal_id
       ) VALUES (
         $1::uuid, $2::uuid, 'LOCAL', $3, $4::uuid, $5::uuid,
         'OPEN', 'AI', 'AUTOPILOT', 2, 1, $6::uuid
       )`,
      [
        owner.workspaceId,
        owner.conversationId,
        owner.idempotencyKey,
        evaluationContactId,
        owner.agentId,
        owner.principalId,
      ],
    );
    await client.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, body_text, content, channel_message_key
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 1, 'INBOUND', 'CUSTOMER',
         $4, '{}'::jsonb, $5
       )`,
      [
        owner.workspaceId,
        owner.messageId,
        owner.conversationId,
        supportMessage,
        owner.idempotencyKey,
      ],
    );
    const inserted = await client.query(
      `INSERT INTO agent_runtime.agent_runs (
         workspace_id, agent_run_id, conversation_id, input_message_id,
         agent_id, agent_config_version_id, initiated_by_principal_id,
         status, execution_provider, execution_model, tool_registry_version,
         context_policy_version, limits, trace_id, correlation_id,
         input_sequence_number, conversation_version_at_admission,
         knowledge_retrieval_policy_version
       )
       SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid,
              agent_row.agent_id, agent_row.active_config_version_id,
              $5::uuid, 'CREATED', 'fake', 'scripted-phase1', 2, 2,
              '{}'::jsonb, $6::uuid, $7, 1, 2, 2
         FROM agent.agents AS agent_row
        WHERE agent_row.workspace_id = $1::uuid
          AND agent_row.agent_id = $8::uuid
          AND agent_row.active_config_version_id IS NOT NULL`,
      [
        owner.workspaceId,
        owner.agentRunId,
        owner.conversationId,
        owner.messageId,
        owner.principalId,
        owner.retrievalRunId,
        owner.idempotencyKey,
        owner.agentId,
      ],
    );
    if (inserted.rowCount !== 1) {
      throw new Error("Knowledge ingestion evaluation support was not created");
    }
  });
}

export async function resolveKnowledgeIngestionEvaluationWork(
  authorization: KernelEvaluationAuthorization,
  owner: KnowledgeIngestionEvaluationOwner,
  ingestionId: string,
  sourceId: string,
  versionId: string,
): Promise<KnowledgeIngestionEvaluationWork> {
  assertOwner(owner);
  if (
    ![ingestionId, sourceId, versionId].every((value) =>
      uuidPattern.test(value),
    )
  ) {
    throw new Error("Knowledge ingestion evaluation identity is invalid");
  }
  return asEvaluationOwner(authorization, async (client) => {
    const result = await client.query<{
      event_id: string;
      job_id: string;
    }>(
      `SELECT event.event_id::text AS event_id,
              run.job_id::text AS job_id
         FROM infra.idempotency_keys AS idempotency
         JOIN knowledge.ingestion_runs AS run
           ON run.workspace_id = idempotency.workspace_id
          AND run.ingestion_run_id::text = idempotency.result_reference
         JOIN knowledge.sources AS source
           ON source.workspace_id = run.workspace_id
          AND source.source_id = run.source_id
         JOIN infra.jobs AS job
           ON job.workspace_id = run.workspace_id
          AND job.job_id = run.job_id
         JOIN infra.outbox_events AS event
           ON event.workspace_id = run.workspace_id
          AND event.event_type = 'knowledge.ingestion.queued'
          AND event.aggregate_id = run.ingestion_run_id::text
        WHERE idempotency.workspace_id = $1::uuid
          AND idempotency.scope = $2
          AND idempotency.idempotency_key = $3
          AND idempotency.request_hash = $4
          AND idempotency.status = 'SUCCEEDED'
          AND run.ingestion_run_id = $5::uuid
          AND run.source_id = $6::uuid
          AND run.document_version_id = $7::uuid
          AND run.pipeline_version = 'phase10-governed-ingestion-v1'
          AND source.title = $3
          AND source.created_by_principal_id = $8::uuid
          AND source.knowledge_base_id = $9::uuid
          AND source.source_type = 'TEXT'
          AND job.queue_name = 'knowledge-ingestion'
          AND job.job_type = 'knowledge.source.ingest'
          AND job.payload_version = 1
          AND job.payload = pg_catalog.jsonb_build_object(
                'ingestionId', run.ingestion_run_id::text,
                'sourceId', run.source_id::text,
                'documentVersionId', run.document_version_id::text
              )`,
      [
        owner.workspaceId,
        ingestionScope,
        owner.idempotencyKey,
        owner.requestHash,
        ingestionId,
        sourceId,
        versionId,
        owner.principalId,
        owner.knowledgeBaseId,
      ],
    );
    const row = result.rows[0];
    if (result.rows.length !== 1 || row === undefined) {
      throw new Error("Knowledge ingestion evaluation work was not owned");
    }
    return { jobId: jobId(row.job_id), queuedEventId: eventId(row.event_id) };
  });
}

export async function inspectKnowledgeIngestionEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: KnowledgeIngestionEvaluationOwner,
): Promise<KnowledgeIngestionEvaluationDurableState> {
  assertOwner(owner);
  return asEvaluationOwner(authorization, async (client) => {
    const result = await client.query<{
      activation_event_count: number;
      artifact_hash_matches: boolean;
      chunk_count: number;
      chunk_hashes_match: boolean;
      corpus_generation: string | number;
      current_version_matches: boolean;
      embedding_count: number;
      embedding_hashes_match: boolean;
      ingestion_event_types: string[];
      ingestion_status: string;
      job_attempt_count: number;
      job_lease_version: string | number;
      job_status: string;
      pipeline_version: string;
      queued_outbox_status: string;
      retrieval_candidate_count: number;
      retrieval_result_count: number;
      retrieval_status: string;
      retrieval_strategy: string;
      selected_published_version_count: number;
      version_status: string;
    }>(
      `SELECT run.status AS ingestion_status,
              run.pipeline_version,
              job.status AS job_status,
              job.attempt_count AS job_attempt_count,
              job.lease_version AS job_lease_version,
              version.lifecycle_status AS version_status,
              source.corpus_generation,
              source.current_document_version_id =
                run.document_version_id AS current_version_matches,
              artifact.content_hash = run.artifact_content_hash
                AS artifact_hash_matches,
              (SELECT pg_catalog.count(*)::integer
                 FROM knowledge.chunks AS chunk
                WHERE chunk.workspace_id = run.workspace_id
                  AND chunk.document_version_id = run.document_version_id)
                AS chunk_count,
              (SELECT COALESCE(pg_catalog.bool_and(
                        chunk.content_hash = pg_catalog.encode(
                          public.digest(pg_catalog.to_json(chunk.content)::text, 'sha256'),
                          'hex'
                        )
                      ), false)
                 FROM knowledge.chunks AS chunk
                WHERE chunk.workspace_id = run.workspace_id
                  AND chunk.document_version_id = run.document_version_id)
                AS chunk_hashes_match,
              (SELECT pg_catalog.count(*)::integer
                 FROM knowledge.chunk_embeddings AS embedding
                 JOIN knowledge.chunks AS chunk
                   ON chunk.workspace_id = embedding.workspace_id
                  AND chunk.chunk_id = embedding.chunk_id
                WHERE chunk.workspace_id = run.workspace_id
                  AND chunk.document_version_id = run.document_version_id)
                AS embedding_count,
              (SELECT COALESCE(pg_catalog.bool_and(
                        embedding.content_hash = chunk.content_hash
                      ), false)
                 FROM knowledge.chunk_embeddings AS embedding
                 JOIN knowledge.chunks AS chunk
                   ON chunk.workspace_id = embedding.workspace_id
                  AND chunk.chunk_id = embedding.chunk_id
                WHERE chunk.workspace_id = run.workspace_id
                  AND chunk.document_version_id = run.document_version_id)
                AS embedding_hashes_match,
              (SELECT pg_catalog.array_agg(event.event_type ORDER BY event.event_number)
                 FROM knowledge.ingestion_events AS event
                WHERE event.workspace_id = run.workspace_id
                  AND event.ingestion_run_id = run.ingestion_run_id)
                AS ingestion_event_types,
              (SELECT outbox.status
                 FROM infra.outbox_events AS outbox
                WHERE outbox.workspace_id = run.workspace_id
                  AND outbox.event_type = 'knowledge.ingestion.queued'
                  AND outbox.aggregate_id = run.ingestion_run_id::text)
                AS queued_outbox_status,
              (SELECT pg_catalog.count(*)::integer
                 FROM infra.outbox_events AS outbox
                WHERE outbox.workspace_id = run.workspace_id
                  AND outbox.event_type = 'knowledge.version.activated'
                  AND outbox.aggregate_id = run.source_id::text)
                AS activation_event_count,
              retrieval.status AS retrieval_status,
              retrieval.retrieval_strategy,
              retrieval.result_count AS retrieval_result_count,
              (SELECT pg_catalog.count(*)::integer
                 FROM knowledge.retrieval_candidates AS candidate
                WHERE candidate.workspace_id = retrieval.workspace_id
                  AND candidate.retrieval_run_id = retrieval.retrieval_run_id)
                AS retrieval_candidate_count,
              (SELECT pg_catalog.count(*)::integer
                 FROM knowledge.retrieval_candidates AS candidate
                 JOIN knowledge.chunks AS selected_chunk
                   ON selected_chunk.workspace_id = candidate.workspace_id
                  AND selected_chunk.chunk_id = candidate.chunk_id
                WHERE candidate.workspace_id = retrieval.workspace_id
                  AND candidate.retrieval_run_id = retrieval.retrieval_run_id
                  AND candidate.selected
                  AND selected_chunk.document_version_id = run.document_version_id)
                AS selected_published_version_count
         FROM infra.idempotency_keys AS idempotency
         JOIN knowledge.ingestion_runs AS run
           ON run.workspace_id = idempotency.workspace_id
          AND run.ingestion_run_id::text = idempotency.result_reference
         JOIN knowledge.sources AS source
           ON source.workspace_id = run.workspace_id
          AND source.source_id = run.source_id
         JOIN knowledge.document_versions AS version
           ON version.workspace_id = run.workspace_id
          AND version.document_version_id = run.document_version_id
         JOIN knowledge.source_artifacts AS artifact
           ON artifact.workspace_id = run.workspace_id
          AND artifact.artifact_id = run.artifact_id
         JOIN infra.jobs AS job
           ON job.workspace_id = run.workspace_id
          AND job.job_id = run.job_id
         JOIN knowledge.retrieval_runs AS retrieval
           ON retrieval.workspace_id = run.workspace_id
          AND retrieval.retrieval_run_id = $5::uuid
          AND retrieval.agent_run_id = $6::uuid
        WHERE idempotency.workspace_id = $1::uuid
          AND idempotency.scope = $2
          AND idempotency.idempotency_key = $3
          AND idempotency.request_hash = $4
          AND source.title = $3`,
      [
        owner.workspaceId,
        ingestionScope,
        owner.idempotencyKey,
        owner.requestHash,
        owner.retrievalRunId,
        owner.agentRunId,
      ],
    );
    const row = result.rows[0];
    if (result.rows.length !== 1 || row === undefined) {
      throw new Error("Knowledge ingestion evaluation state was not owned");
    }
    return {
      artifactHashMatches: row.artifact_hash_matches,
      chunkCount: row.chunk_count,
      chunkHashesMatch: row.chunk_hashes_match,
      corpusGeneration: Number(row.corpus_generation),
      currentVersionMatches: row.current_version_matches,
      embeddingCount: row.embedding_count,
      embeddingHashesMatch: row.embedding_hashes_match,
      ingestionEventTypes: row.ingestion_event_types,
      ingestionStatus: row.ingestion_status,
      jobAttemptCount: row.job_attempt_count,
      jobLeaseVersion: Number(row.job_lease_version),
      jobStatus: row.job_status,
      pipelineVersion: row.pipeline_version,
      queuedOutboxStatus: row.queued_outbox_status,
      activationEventCount: row.activation_event_count,
      retrievalCandidateCount: row.retrieval_candidate_count,
      retrievalResultCount: row.retrieval_result_count,
      retrievalStatus: row.retrieval_status,
      retrievalStrategy: row.retrieval_strategy,
      selectedPublishedVersionCount: row.selected_published_version_count,
      versionStatus: row.version_status,
    };
  });
}

export async function clearKnowledgeIngestionEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: KnowledgeIngestionEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await asEvaluationOwner(authorization, async (client) => {
    const support = await client.query<{
      agent_run_count: number;
      conversation_count: number;
      message_count: number;
    }>(
      `SELECT
         (SELECT pg_catalog.count(*)::integer
            FROM conversation.conversations
           WHERE workspace_id = $1::uuid
             AND conversation_id = $2::uuid
             AND channel_thread_key = $3
             AND contact_id = $4::uuid
             AND agent_id = $5::uuid) AS conversation_count,
         (SELECT pg_catalog.count(*)::integer
            FROM conversation.messages
           WHERE workspace_id = $1::uuid
             AND message_id = $6::uuid
             AND conversation_id = $2::uuid
             AND body_text = $7
             AND channel_message_key = $3) AS message_count,
         (SELECT pg_catalog.count(*)::integer
            FROM agent_runtime.agent_runs
           WHERE workspace_id = $1::uuid
             AND agent_run_id = $8::uuid
             AND conversation_id = $2::uuid
             AND input_message_id = $6::uuid
             AND agent_id = $5::uuid
             AND correlation_id = $3) AS agent_run_count`,
      [
        owner.workspaceId,
        owner.conversationId,
        owner.idempotencyKey,
        evaluationContactId,
        owner.agentId,
        owner.messageId,
        supportMessage,
        owner.agentRunId,
      ],
    );
    const supportRow = support.rows[0];
    if (
      supportRow === undefined ||
      ![
        supportRow.conversation_count,
        supportRow.message_count,
        supportRow.agent_run_count,
      ].every((count) => count === 0 || count === 1) ||
      new Set([
        supportRow.conversation_count,
        supportRow.message_count,
        supportRow.agent_run_count,
      ]).size > 1
    ) {
      throw new Error(
        "Knowledge ingestion evaluation support ownership failed",
      );
    }

    const idempotency = await client.query<{
      request_hash: string;
      result_reference: string | null;
      status: string;
    }>(
      `SELECT request_hash, result_reference, status
         FROM infra.idempotency_keys
        WHERE workspace_id = $1::uuid
          AND scope = $2
          AND idempotency_key = $3
        FOR UPDATE`,
      [owner.workspaceId, ingestionScope, owner.idempotencyKey],
    );
    const idempotencyRow = idempotency.rows[0];
    if (
      idempotency.rows.length > 1 ||
      (idempotencyRow !== undefined &&
        (idempotencyRow.request_hash !== owner.requestHash ||
          idempotencyRow.status !== "SUCCEEDED" ||
          idempotencyRow.result_reference === null ||
          !uuidPattern.test(idempotencyRow.result_reference)))
    ) {
      throw new Error(
        "Knowledge ingestion evaluation idempotency ownership failed",
      );
    }

    let graph: OwnedIngestionGraph | undefined;
    let outboxEventIds: string[] = [];
    if (idempotencyRow !== undefined) {
      const graphResult = await client.query<OwnedIngestionGraph>(
        `SELECT run.ingestion_run_id::text,
                run.source_id::text,
                run.document_version_id::text,
                run.artifact_id::text,
                run.job_id::text,
                run.pipeline_version,
                source.title AS source_title,
                source.source_type,
                source.created_by_principal_id::text AS submitted_by_principal_id
           FROM knowledge.ingestion_runs AS run
           JOIN knowledge.sources AS source
             ON source.workspace_id = run.workspace_id
            AND source.source_id = run.source_id
          WHERE run.workspace_id = $1::uuid
            AND run.ingestion_run_id = $2::uuid
          FOR UPDATE OF run, source`,
        [owner.workspaceId, idempotencyRow.result_reference],
      );
      graph = graphResult.rows[0];
      if (
        graphResult.rows.length !== 1 ||
        graph === undefined ||
        graph.source_title !== owner.idempotencyKey ||
        graph.source_type !== "TEXT" ||
        graph.pipeline_version !== "phase10-governed-ingestion-v1" ||
        graph.submitted_by_principal_id !== owner.principalId
      ) {
        throw new Error(
          "Knowledge ingestion evaluation graph ownership failed",
        );
      }
      const outbox = await client.query<{ event_id: string }>(
        `SELECT event_id::text
           FROM infra.outbox_events
          WHERE workspace_id = $1::uuid
            AND (
              payload ->> 'ingestionId' = $2
              OR (
                event_type = 'knowledge.version.activated'
                AND aggregate_id = $3
              )
            )
          FOR UPDATE`,
        [owner.workspaceId, graph.ingestion_run_id, graph.source_id],
      );
      outboxEventIds = outbox.rows.map((row) => row.event_id);
    }

    await client.query(
      `DELETE FROM knowledge.retrieval_candidates
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id = $2::uuid`,
      [owner.workspaceId, owner.retrievalRunId],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_runs
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id = $2::uuid
          AND agent_run_id = $3::uuid`,
      [owner.workspaceId, owner.retrievalRunId, owner.agentRunId],
    );

    if (graph !== undefined) {
      await client.query(
        `DELETE FROM audit.audit_events
          WHERE workspace_id = $1::uuid
            AND target_type = 'knowledge_ingestion'
            AND target_id = $2`,
        [owner.workspaceId, graph.ingestion_run_id],
      );
      if (outboxEventIds.length > 0) {
        await client.query(
          `DELETE FROM infra.inbox_receipts
            WHERE workspace_id = $1::uuid
              AND message_id = ANY($2::text[])`,
          [owner.workspaceId, outboxEventIds],
        );
        await client.query(
          `DELETE FROM infra.outbox_events
            WHERE workspace_id = $1::uuid
              AND event_id = ANY($2::uuid[])`,
          [owner.workspaceId, outboxEventIds],
        );
      }
      await client.query(
        `DELETE FROM knowledge.ingestion_events
          WHERE workspace_id = $1::uuid
            AND ingestion_run_id = $2::uuid`,
        [owner.workspaceId, graph.ingestion_run_id],
      );
      await client.query(
        `UPDATE knowledge.sources
            SET current_document_version_id = NULL,
                corpus_generation = 0
          WHERE workspace_id = $1::uuid
            AND source_id = $2::uuid
            AND current_document_version_id = $3::uuid`,
        [owner.workspaceId, graph.source_id, graph.document_version_id],
      );
      await client.query(
        `DELETE FROM knowledge.chunk_embeddings
          WHERE workspace_id = $1::uuid
            AND chunk_id IN (
              SELECT chunk_id
                FROM knowledge.chunks
               WHERE workspace_id = $1::uuid
                 AND document_version_id = $2::uuid
            )`,
        [owner.workspaceId, graph.document_version_id],
      );
      await client.query(
        `DELETE FROM knowledge.chunks
          WHERE workspace_id = $1::uuid
            AND document_version_id = $2::uuid`,
        [owner.workspaceId, graph.document_version_id],
      );
      await client.query(
        `DELETE FROM knowledge.ingestion_runs
          WHERE workspace_id = $1::uuid
            AND ingestion_run_id = $2::uuid
            AND job_id = $3::uuid`,
        [owner.workspaceId, graph.ingestion_run_id, graph.job_id],
      );
      await client.query(
        `DELETE FROM knowledge.document_versions
          WHERE workspace_id = $1::uuid
            AND document_version_id = $2::uuid
            AND source_id = $3::uuid`,
        [owner.workspaceId, graph.document_version_id, graph.source_id],
      );
      await client.query(
        `DELETE FROM knowledge.source_artifacts
          WHERE workspace_id = $1::uuid
            AND artifact_id = $2::uuid
            AND source_id = $3::uuid`,
        [owner.workspaceId, graph.artifact_id, graph.source_id],
      );
      await client.query(
        `DELETE FROM knowledge.sources
          WHERE workspace_id = $1::uuid
            AND source_id = $2::uuid
            AND title = $3`,
        [owner.workspaceId, graph.source_id, owner.idempotencyKey],
      );
      await client.query(
        `DELETE FROM infra.jobs
          WHERE workspace_id = $1::uuid
            AND job_id = $2::uuid`,
        [owner.workspaceId, graph.job_id],
      );
      await client.query(
        `DELETE FROM infra.idempotency_keys
          WHERE workspace_id = $1::uuid
            AND scope = $2
            AND idempotency_key = $3
            AND request_hash = $4`,
        [
          owner.workspaceId,
          ingestionScope,
          owner.idempotencyKey,
          owner.requestHash,
        ],
      );
    }

    if (supportRow.agent_run_count === 1) {
      await client.query(
        `DELETE FROM agent_runtime.agent_runs
          WHERE workspace_id = $1::uuid
            AND agent_run_id = $2::uuid
            AND correlation_id = $3`,
        [owner.workspaceId, owner.agentRunId, owner.idempotencyKey],
      );
      await client.query(
        `DELETE FROM conversation.messages
          WHERE workspace_id = $1::uuid
            AND message_id = $2::uuid
            AND conversation_id = $3::uuid`,
        [owner.workspaceId, owner.messageId, owner.conversationId],
      );
      await client.query(
        `DELETE FROM conversation.conversations
          WHERE workspace_id = $1::uuid
            AND conversation_id = $2::uuid
            AND channel_thread_key = $3`,
        [owner.workspaceId, owner.conversationId, owner.idempotencyKey],
      );
    }
  });
}
