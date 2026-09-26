import { KERNEL_MIGRATION_VERSION } from "../composition/schema-version.js";
import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DeterministicKnowledgeEmbeddingProvider,
  SearchKnowledge,
  tokenizeKnowledgeQuery,
  type KnowledgeEmbedding,
} from "@durbash/knowledge";
import { PostgresKnowledgeRepository } from "@durbash/knowledge/postgres";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
  agentId,
  agentRunId,
  knowledgeBaseId,
  knowledgeChunkId,
  principalId,
  requestId,
  retrievalRunId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import {
  agentA,
  loadTestConfig,
  principalA,
  workspaceA,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const SEEDED_CHUNK_ID = "10000000-0000-7000-8000-000000000531";
const PHASE_NINE_MODEL = "durbash-local-hash-embedding-v1";
const ALTERNATE_MODEL = "phase9-integration-alternate-v1";
const UNIT_VECTOR = `[1,${Array.from({ length: 95 }, () => 0).join(",")}]`;
const FIXTURE_UNASSIGNED_AGENT_ID = "90000000-0000-7000-8000-000000000201";
const FIXTURE_KNOWLEDGE_BASE_ID = "90000000-0000-7000-8000-000000000202";
const FIXTURE_SOURCE_ID = "90000000-0000-7000-8000-000000000203";
const FIXTURE_VERSION_ONE_ID = "90000000-0000-7000-8000-000000000204";
const FIXTURE_CHUNK_ONE_ID = "90000000-0000-7000-8000-000000000205";
const FIXTURE_VERSION_TWO_ID = "90000000-0000-7000-8000-000000000206";
const FIXTURE_CHUNK_TWO_ID = "90000000-0000-7000-8000-000000000207";
const FIXTURE_CONVERSATION_ID = "90000000-0000-7000-8000-000000000208";
const FIXTURE_MESSAGE_ID = "90000000-0000-7000-8000-000000000209";
const FIXTURE_AGENT_RUN_ID = "90000000-0000-7000-8000-000000000210";
const MINIMUM_SCORE_RETRIEVAL_ID = "90000000-0000-7000-8000-000000000211";
const FALLBACK_RETRIEVAL_ID = "90000000-0000-7000-8000-000000000212";
const ORIGINAL_CONTENT = "Phase nine governed evidence original version.";
const REPLACEMENT_CONTENT =
  "Phase nine governed evidence replacement current version.";

let owner: pg.Client;
const runtimeConnection = new PostgresConnection({
  url: config.database.workerUrl,
  poolMin: 0,
  poolMax: 1,
  applicationName: "durbash-phase9-knowledge-integration",
  statementTimeoutMs: 5_000,
  lockTimeoutMs: 2_000,
});
const unitOfWork = new PostgresTenantUnitOfWork(runtimeConnection);
const repository = new PostgresKnowledgeRepository();
const embeddingProvider = new DeterministicKnowledgeEmbeddingProvider();
const searchKnowledge = new SearchKnowledge(repository, embeddingProvider);
const actor: ActorContext = Object.freeze({
  requestId: requestId("90000000-0000-7000-8000-000000000101"),
  traceId: traceId("90000000-0000-7000-8000-000000000102"),
  workspaceId: workspaceId(workspaceA),
  principalId: principalId("00000000-0000-7000-8000-000000000900"),
  principalType: "SERVICE",
  authenticationMethod: "API_KEY",
  membershipRole: "SERVICE",
  grantedPermissions: Object.freeze(["knowledge:read"]),
  permissionsVersion: 2,
});

describe("Phase 9 hybrid Knowledge database contract", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    await owner.connect();
    await cleanupPhaseNineFixtures();
    await installPhaseNineFixtures();
  });

  afterAll(async () => {
    try {
      await cleanupPhaseNineFixtures();
    } finally {
      await Promise.all([owner?.end(), runtimeConnection.destroy()]);
    }
  });

  it("retains the Phase 9 exact embedding lookup shape", async () => {
    const version = await owner.query<{ version: number }>(
      "SELECT max(version)::integer AS version FROM platform.schema_migrations",
    );
    const embeddingColumn = await owner.query<{
      formatted_type: string;
      attnotnull: boolean;
    }>(
      `SELECT pg_catalog.format_type(attribute.atttypid, attribute.atttypmod)
                AS formatted_type,
              attribute.attnotnull
         FROM pg_catalog.pg_attribute AS attribute
        WHERE attribute.attrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND attribute.attname = 'embedding'
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped`,
    );
    const lookupIndex = await owner.query<{ definition: string }>(
      `SELECT pg_catalog.pg_get_indexdef(index_row.indexrelid) AS definition
         FROM pg_catalog.pg_index AS index_row
         JOIN pg_catalog.pg_class AS index_class
           ON index_class.oid = index_row.indexrelid
        WHERE index_row.indrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND index_class.relname = 'chunk_embeddings_lookup_idx'
          AND index_row.indisvalid
          AND index_row.indisready`,
    );
    const checks = await owner.query<{
      conname: string;
      definition: string;
    }>(
      `SELECT constraint_row.conname,
              pg_catalog.pg_get_constraintdef(constraint_row.oid, true)
                AS definition
         FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid IN (
          'knowledge.chunk_embeddings'::pg_catalog.regclass,
          'knowledge.retrieval_runs'::pg_catalog.regclass,
          'knowledge.retrieval_candidates'::pg_catalog.regclass
        )
          AND constraint_row.conname IN (
            'chunk_embeddings_vector_dimensions_check',
            'chunk_embeddings_vector_norm_check',
            'retrieval_runs_embedding_metadata_check',
            'retrieval_runs_version_identity_check',
            'retrieval_runs_minimum_score_check',
            'retrieval_runs_minimum_score_policy_check',
            'retrieval_runs_candidate_counts_check',
            'retrieval_candidates_channel_signal_check',
            'retrieval_candidates_fusion_score_check'
          )
          AND constraint_row.convalidated
        ORDER BY constraint_row.conname`,
    );

    expect(version.rows[0]?.version).toBe(KERNEL_MIGRATION_VERSION);
    expect(embeddingColumn.rows).toHaveLength(1);
    expect(embeddingColumn.rows[0]?.formatted_type).toMatch(
      /^(?:public\.)?vector\(96\)$/,
    );
    expect(embeddingColumn.rows[0]?.attnotnull).toBe(true);
    expect(lookupIndex.rows[0]?.definition).toContain(
      "(workspace_id, embedding_model_version, embedding_dimensions, chunk_id)",
    );
    expect(checks.rows.map((row) => row.conname)).toEqual([
      "chunk_embeddings_vector_dimensions_check",
      "chunk_embeddings_vector_norm_check",
      "retrieval_candidates_channel_signal_check",
      "retrieval_candidates_fusion_score_check",
      "retrieval_runs_candidate_counts_check",
      "retrieval_runs_embedding_metadata_check",
      "retrieval_runs_minimum_score_check",
      "retrieval_runs_minimum_score_policy_check",
      "retrieval_runs_version_identity_check",
    ]);
    const versionIdentity = checks.rows.find(
      (row) => row.conname === "retrieval_runs_version_identity_check",
    )?.definition;
    expect(versionIdentity).toContain("phase9-hybrid-retrieval-v2");
    expect(versionIdentity).toContain("durbash-local-hash-embedding-v1");
    expect(versionIdentity).toContain("rrf-k60-v1");
    expect(versionIdentity).toContain("phase9-evidence-reranker-v1");
  });

  it("publishes config version 7 only as policy 2 and indexes both tenant fixtures", async () => {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    try {
      const configs = await owner.query<{
        workspace_id: string;
        current_config_version: number;
        active_version: number;
        retrieval_policy_version: number;
      }>(
        `SELECT agent.workspace_id::text AS workspace_id,
              agent.current_config_version::integer AS current_config_version,
              config.version AS active_version,
              (config.config ->> 'knowledge_retrieval_policy_version')::integer
                AS retrieval_policy_version
         FROM agent.agents AS agent
         JOIN agent.agent_config_versions AS config
           ON config.workspace_id = agent.workspace_id
          AND config.agent_config_version_id = agent.active_config_version_id
        WHERE agent.workspace_id IN (
          '00000000-0000-7000-8000-000000000001'::uuid,
          '00000000-0000-7000-8000-000000000002'::uuid
        )
        ORDER BY agent.workspace_id`,
      );
      const embeddings = await owner.query<{
        workspace_id: string;
        embedding_dimensions: number;
        actual_dimensions: number;
        content_hash: string;
        content_hash_matches: boolean;
        vector_norm: number;
      }>(
        `SELECT embedding.workspace_id::text AS workspace_id,
              embedding.embedding_dimensions,
              public.vector_dims(embedding.embedding) AS actual_dimensions,
              embedding.content_hash,
              embedding.content_hash = pg_catalog.encode(
                public.digest(pg_catalog.to_json(chunk.content)::text, 'sha256'),
                'hex'
              ) AS content_hash_matches,
              public.vector_norm(embedding.embedding) AS vector_norm
         FROM knowledge.chunk_embeddings AS embedding
         JOIN knowledge.chunks AS chunk
           ON chunk.workspace_id = embedding.workspace_id
          AND chunk.chunk_id = embedding.chunk_id
        WHERE embedding.chunk_id = $1::uuid
          AND embedding.embedding_model_version = $2
        ORDER BY embedding.workspace_id`,
        [SEEDED_CHUNK_ID, PHASE_NINE_MODEL],
      );

      expect(configs.rows).toEqual([
        {
          workspace_id: "00000000-0000-7000-8000-000000000001",
          current_config_version: 7,
          active_version: 7,
          retrieval_policy_version: 2,
        },
        {
          workspace_id: "00000000-0000-7000-8000-000000000002",
          current_config_version: 7,
          active_version: 7,
          retrieval_policy_version: 2,
        },
      ]);
      expect(embeddings.rows).toHaveLength(2);
      for (const embedding of embeddings.rows) {
        expect(embedding.embedding_dimensions).toBe(96);
        expect(embedding.actual_dimensions).toBe(96);
        expect(embedding.content_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(embedding.content_hash_matches).toBe(true);
        expect(embedding.vector_norm).toBeGreaterThan(0);
      }
    } finally {
      await owner.query("ROLLBACK");
    }
  });

  it("allows model-version coexistence and rejects malformed embedding identities", async () => {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    try {
      await owner.query(
        `INSERT INTO knowledge.chunk_embeddings (
           workspace_id,
           chunk_id,
           embedding_model_version,
           embedding_dimensions,
           content_hash,
           embedding
         ) VALUES ($1, $2, $3, 96, $4, $5::public.vector(96))`,
        [
          workspaceA,
          SEEDED_CHUNK_ID,
          ALTERNATE_MODEL,
          "a".repeat(64),
          UNIT_VECTOR,
        ],
      );
      const versions = await owner.query<{ model_count: number }>(
        `SELECT pg_catalog.count(*)::integer AS model_count
           FROM knowledge.chunk_embeddings
          WHERE workspace_id = $1
            AND chunk_id = $2`,
        [workspaceA, SEEDED_CHUNK_ID],
      );
      expect(versions.rows[0]?.model_count).toBeGreaterThanOrEqual(2);

      await expectSqlState(
        `INSERT INTO knowledge.chunk_embeddings (
           workspace_id, chunk_id, embedding_model_version,
           embedding_dimensions, content_hash, embedding
         ) VALUES ($1, $2, $3, 95, $4, $5::public.vector(96))`,
        [
          workspaceA,
          SEEDED_CHUNK_ID,
          "phase9-invalid-dimension-v1",
          "b".repeat(64),
          UNIT_VECTOR,
        ],
        "23514",
      );
      await expectSqlState(
        `INSERT INTO knowledge.chunk_embeddings (
           workspace_id, chunk_id, embedding_model_version,
           embedding_dimensions, content_hash, embedding
         ) VALUES ($1, $2, $3, 96, $4, $5::public.vector(96))`,
        [
          workspaceA,
          SEEDED_CHUNK_ID,
          "phase9-invalid-hash-v1",
          "NOT_A_HASH",
          UNIT_VECTOR,
        ],
        "23514",
      );
      await expectSqlState(
        `INSERT INTO knowledge.chunk_embeddings (
           workspace_id, chunk_id, embedding_model_version,
           embedding_dimensions, content_hash, embedding
         ) VALUES ($1, $2, $3, 96, $4, $5::public.vector(96))`,
        [
          workspaceA,
          SEEDED_CHUNK_ID,
          "phase9-zero-vector-v1",
          "c".repeat(64),
          `[${Array.from({ length: 96 }, () => 0).join(",")}]`,
        ],
        "23514",
      );
      await expectSqlState(
        `INSERT INTO knowledge.chunk_embeddings (
           workspace_id, chunk_id, embedding_model_version,
           embedding_dimensions, content_hash, embedding
         ) VALUES ($1, $2, $3, 96, $4, $5::public.vector(96))`,
        [
          workspaceA,
          "90000000-0000-7000-8000-000000000001",
          "phase9-missing-chunk-v1",
          "d".repeat(64),
          UNIT_VECTOR,
        ],
        "23503",
      );
    } finally {
      await owner.query("ROLLBACK");
    }
  });

  it("executes the exact tenant-scoped cosine lane through the worker repository", async () => {
    const query = "proprty viewngs availabl slpts";
    const embeddingResult =
      await new DeterministicKnowledgeEmbeddingProvider().embed({
        purpose: "QUERY",
        text: query,
      });
    expect(embeddingResult.kind).toBe("AVAILABLE");
    const queryEmbedding = (
      embeddingResult as {
        readonly kind: "AVAILABLE";
        readonly embedding: KnowledgeEmbedding;
      }
    ).embedding;

    const channels = await unitOfWork.withActor(actor, (scope) =>
      repository.searchPermittedReadyChunks(scope, {
        agentId: agentId("00000000-0000-7000-8000-000000000201"),
        knowledgeBaseId: knowledgeBaseId(
          "10000000-0000-7000-8000-000000000501",
        ),
        query,
        terms: tokenizeKnowledgeQuery(query),
        candidateLimit: 20,
        retrievalPolicyVersion: 2,
        queryEmbedding,
      }),
    );

    expect(channels.lexicalCandidates).toEqual([]);
    expect(channels.semantic.kind).toBe("AVAILABLE");
    if (channels.semantic.kind !== "AVAILABLE") return;
    expect(channels.semantic.candidates).toHaveLength(1);
    expect(channels.semantic.candidates[0]?.chunk.workspaceId).toBe(workspaceA);
    expect(channels.semantic.candidates[0]?.chunk.chunkId).toBe(
      SEEDED_CHUNK_ID,
    );
    expect(channels.semantic.candidates[0]?.score).toBeGreaterThan(0.5);
  });

  it("returns no evidence to a same-workspace agent without an assignment", async () => {
    const channels = await searchFixtureChannels(
      FIXTURE_UNASSIGNED_AGENT_ID,
      "governed evidence original",
    );

    expect(channels.lexicalCandidates).toEqual([]);
    expect(channels.semantic).toEqual({ kind: "AVAILABLE", candidates: [] });
  });

  it("excludes an archived knowledge base and an archived source from both lanes", async () => {
    for (const target of ["knowledge_base", "source"] as const) {
      await setFixtureStatus(target, "ARCHIVED");
      try {
        const channels = await searchFixtureChannels(
          agentA,
          "governed evidence original",
        );
        expect(channels.lexicalCandidates, target).toEqual([]);
        expect(channels.semantic, target).toEqual({
          kind: "AVAILABLE",
          candidates: [],
        });
      } finally {
        await setFixtureStatus(target, "ACTIVE");
      }
    }
  });

  it("excludes a stale READY version from both retrieval lanes", async () => {
    await installReplacementVersion(PHASE_NINE_MODEL);
    try {
      const channels = await searchFixtureChannels(
        agentA,
        "governed evidence replacement",
      );

      expect(
        channels.lexicalCandidates.map((candidate) => candidate.chunk.chunkId),
      ).toEqual([knowledgeChunkId(FIXTURE_CHUNK_TWO_ID)]);
      expect(channels.semantic.kind).toBe("AVAILABLE");
      if (channels.semantic.kind !== "AVAILABLE") return;
      expect(
        channels.semantic.candidates.map(
          (candidate) => candidate.chunk.chunkId,
        ),
      ).toEqual([knowledgeChunkId(FIXTURE_CHUNK_TWO_ID)]);
      expect(
        [...channels.lexicalCandidates, ...channels.semantic.candidates].some(
          (candidate) => candidate.chunk.chunkId === FIXTURE_CHUNK_ONE_ID,
        ),
      ).toBe(false);
    } finally {
      await cleanupReplacementVersion();
    }
  });

  it("does not leak lexical evidence when assignment is revoked between retrieval reads", async () => {
    try {
      const channels = await searchAcrossEmbeddingLock(
        "governed evidence original",
        async (client) => {
          await client.query(
            `DELETE FROM knowledge.agent_knowledge_bases
              WHERE workspace_id = $1::uuid
                AND agent_id = $2::uuid
                AND knowledge_base_id = $3::uuid`,
            [workspaceA, agentA, FIXTURE_KNOWLEDGE_BASE_ID],
          );
        },
      );

      expect(channels.lexicalCandidates).toEqual([]);
      expect(channels.semantic).toEqual({ kind: "AVAILABLE", candidates: [] });
    } finally {
      await restoreFixtureAssignment();
    }
  });

  it("does not leak lexical evidence when a source is archived between retrieval reads", async () => {
    try {
      const channels = await searchAcrossEmbeddingLock(
        "governed evidence original",
        async (client) => {
          await client.query(
            `UPDATE knowledge.sources
                SET status = 'ARCHIVED'
              WHERE workspace_id = $1::uuid
                AND source_id = $2::uuid`,
            [workspaceA, FIXTURE_SOURCE_ID],
          );
        },
      );

      expect(channels.lexicalCandidates).toEqual([]);
      expect(channels.semantic).toEqual({ kind: "AVAILABLE", candidates: [] });
    } finally {
      await setFixtureStatus("source", "ACTIVE");
    }
  });

  it("does not mix lexical and semantic versions when a new READY version is published between retrieval reads", async () => {
    const replacementEmbedding = await deterministicEmbedding(
      "CHUNK",
      REPLACEMENT_CONTENT,
    );
    try {
      const channels = await searchAcrossEmbeddingLock(
        "governed evidence",
        (client) =>
          insertReplacementVersion(
            client,
            PHASE_NINE_MODEL,
            replacementEmbedding,
          ),
      );

      expect(
        channels.lexicalCandidates.map((candidate) => candidate.chunk.chunkId),
      ).toEqual([knowledgeChunkId(FIXTURE_CHUNK_TWO_ID)]);
      expect(channels.semantic.kind).toBe("AVAILABLE");
      if (channels.semantic.kind !== "AVAILABLE") return;
      expect(
        channels.semantic.candidates.map(
          (candidate) => candidate.chunk.chunkId,
        ),
      ).toEqual([knowledgeChunkId(FIXTURE_CHUNK_TWO_ID)]);
    } finally {
      await cleanupReplacementVersion();
    }
  });

  it("persists minimum score and binds it to idempotent retrieval replay", async () => {
    const request = {
      retrievalRunId: retrievalRunId(MINIMUM_SCORE_RETRIEVAL_ID),
      agentRunId: agentRunId(FIXTURE_AGENT_RUN_ID),
      agentId: agentId(agentA),
      knowledgeBaseId: knowledgeBaseId(FIXTURE_KNOWLEDGE_BASE_ID),
      retrievalPolicyVersion: 2,
      query: "governed evidence original",
      limit: 5,
      minimumScore: 0.42,
    } as const;

    const first = await unitOfWork.withActor(actor, (scope) =>
      searchKnowledge.execute(scope, request),
    );
    const replay = await unitOfWork.withActor(actor, (scope) =>
      searchKnowledge.execute(scope, request),
    );
    expect(replay).toEqual(first);

    const persisted = await readRetrievalRun(MINIMUM_SCORE_RETRIEVAL_ID);
    expect(Number(persisted.minimum_score)).toBe(0.42);
    expect(persisted.retrieval_policy_version).toBe(2);

    await expect(
      unitOfWork.withActor(actor, (scope) =>
        searchKnowledge.execute(scope, { ...request, minimumScore: 0.43 }),
      ),
    ).rejects.toMatchObject({
      code: "KNOWLEDGE_RETRIEVAL_IDEMPOTENCY_CONFLICT",
    });

    await withOwnerTransaction(async () => {
      await expectSqlState(
        `UPDATE knowledge.retrieval_runs
            SET minimum_score = NULL
          WHERE workspace_id = $1::uuid
            AND retrieval_run_id = $2::uuid`,
        [workspaceA, MINIMUM_SCORE_RETRIEVAL_ID],
        "23514",
      );
    });
  });

  it("falls back lexically when the latest chunks use the wrong embedding model", async () => {
    await installReplacementVersion(ALTERNATE_MODEL);
    try {
      const result = await unitOfWork.withActor(actor, (scope) =>
        searchKnowledge.execute(scope, {
          retrievalRunId: retrievalRunId(FALLBACK_RETRIEVAL_ID),
          agentRunId: agentRunId(FIXTURE_AGENT_RUN_ID),
          agentId: agentId(agentA),
          knowledgeBaseId: knowledgeBaseId(FIXTURE_KNOWLEDGE_BASE_ID),
          retrievalPolicyVersion: 2,
          query: "governed evidence replacement",
          limit: 5,
          minimumScore: 0,
        }),
      );
      expect(result.kind).toBe("FOUND");

      const persisted = await readRetrievalRun(FALLBACK_RETRIEVAL_ID);
      expect(persisted).toMatchObject({
        retrieval_policy_version: 2,
        retrieval_strategy: "LEXICAL_FALLBACK",
        embedding_model_version: PHASE_NINE_MODEL,
        embedding_dimensions: 96,
        embedding_failure_code: "EMBEDDING_INDEX_UNAVAILABLE",
        semantic_candidate_count: 0,
        fusion_version: null,
        reranker_version: "phase1-approved-lexical-reranker-v1",
      });
      expect(Number(persisted.minimum_score)).toBe(0);
      expect(persisted.query_embedding_hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await deleteRetrievalRun(FALLBACK_RETRIEVAL_ID);
      await cleanupReplacementVersion();
    }
  });
});

async function expectSqlState(
  statement: string,
  values: readonly unknown[],
  code: string,
): Promise<void> {
  await owner.query("SAVEPOINT phase9_expected_failure");
  try {
    await expect(owner.query(statement, [...values])).rejects.toMatchObject({
      code,
    });
  } finally {
    await owner.query("ROLLBACK TO SAVEPOINT phase9_expected_failure");
  }
}

async function installPhaseNineFixtures(): Promise<void> {
  const chunkEmbedding = await deterministicEmbedding(
    "CHUNK",
    ORIGINAL_CONTENT,
  );
  await withOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO agent.agents (
         workspace_id, agent_id, slug, display_name, status,
         current_config_version, version, created_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, 'phase9-unassigned-agent',
                 'Phase 9 unassigned agent', 'DRAFT', 1, 1, $3::uuid)`,
      [workspaceA, FIXTURE_UNASSIGNED_AGENT_ID, principalA],
    );
    await client.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, contact_id, agent_id, version,
         last_message_sequence, created_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 2, 1, $5::uuid)`,
      [
        workspaceA,
        FIXTURE_CONVERSATION_ID,
        "10000000-0000-7000-8000-000000000001",
        agentA,
        principalA,
      ],
    );
    await client.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, body_text
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'INBOUND', 'CUSTOMER',
                 'Phase 9 persistence integration fixture input')`,
      [workspaceA, FIXTURE_MESSAGE_ID, FIXTURE_CONVERSATION_ID],
    );
    await client.query(
      `INSERT INTO agent_runtime.agent_runs (
         workspace_id, agent_run_id, conversation_id, input_message_id,
         input_sequence_number, conversation_version_at_admission,
         agent_id, agent_config_version_id, initiated_by_principal_id,
         status, execution_provider, execution_model, tool_registry_version,
         context_policy_version, limits, trace_id, correlation_id,
         knowledge_retrieval_policy_version
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 1, 2,
         $5::uuid, $6::uuid, $7::uuid, 'CREATED', 'fake',
         'scripted-phase1', 2, 2, '{}'::jsonb, $8::uuid,
         'phase9-knowledge-persistence-fixture', 2
       )`,
      [
        workspaceA,
        FIXTURE_AGENT_RUN_ID,
        FIXTURE_CONVERSATION_ID,
        FIXTURE_MESSAGE_ID,
        agentA,
        "00000000-0000-7000-8000-000000000313",
        principalA,
        "90000000-0000-7000-8000-000000000213",
      ],
    );
    await client.query(
      `INSERT INTO knowledge.knowledge_bases (
         workspace_id, knowledge_base_id, slug, display_name, status
       ) VALUES ($1::uuid, $2::uuid, 'phase9-persistence-fixture',
                 'Phase 9 persistence fixture', 'ACTIVE')`,
      [workspaceA, FIXTURE_KNOWLEDGE_BASE_ID],
    );
    await client.query(
      `INSERT INTO knowledge.agent_knowledge_bases (
         workspace_id, agent_id, knowledge_base_id,
         assigned_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`,
      [workspaceA, agentA, FIXTURE_KNOWLEDGE_BASE_ID, principalA],
    );
    await client.query(
      `INSERT INTO knowledge.sources (
         workspace_id, source_id, knowledge_base_id, source_type, title,
         status, sensitivity, authority, metadata, created_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'TEXT',
                 'Phase 9 governed fixture', 'ACTIVE', 'INTERNAL', 'APPROVED',
                 '{"authority":"approved-policy"}'::jsonb, $4::uuid)`,
      [workspaceA, FIXTURE_SOURCE_ID, FIXTURE_KNOWLEDGE_BASE_ID, principalA],
    );
    await client.query(
      `INSERT INTO knowledge.document_versions (
         workspace_id, document_version_id, knowledge_base_id, source_id,
         version, lifecycle_status, content, content_hash, parser_version,
         ready_at
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 1, 'READY',
                 $5, $6, 'phase9-integration-v1',
                 pg_catalog.clock_timestamp())`,
      [
        workspaceA,
        FIXTURE_VERSION_ONE_ID,
        FIXTURE_KNOWLEDGE_BASE_ID,
        FIXTURE_SOURCE_ID,
        ORIGINAL_CONTENT,
        chunkEmbedding.contentHash,
      ],
    );
    await client.query(
      `INSERT INTO knowledge.chunks (
         workspace_id, chunk_id, knowledge_base_id, source_id,
         document_version_id, ordinal, content, token_count, metadata
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
                 0, $6, 7, '{}'::jsonb)`,
      [
        workspaceA,
        FIXTURE_CHUNK_ONE_ID,
        FIXTURE_KNOWLEDGE_BASE_ID,
        FIXTURE_SOURCE_ID,
        FIXTURE_VERSION_ONE_ID,
        ORIGINAL_CONTENT,
      ],
    );
    await client.query(
      `INSERT INTO knowledge.chunk_embeddings (
         workspace_id, chunk_id, embedding_model_version,
         embedding_dimensions, content_hash, embedding
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5,
                 $6::public.vector(96))`,
      [
        workspaceA,
        FIXTURE_CHUNK_ONE_ID,
        chunkEmbedding.modelVersion,
        chunkEmbedding.dimensions,
        chunkEmbedding.contentHash,
        vectorLiteral(chunkEmbedding),
      ],
    );
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = $3::uuid,
              corpus_generation = 1
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, FIXTURE_SOURCE_ID, FIXTURE_VERSION_ONE_ID],
    );
  });
}

async function cleanupPhaseNineFixtures(): Promise<void> {
  await withOwnerTransaction(async (client) => {
    await client.query(
      `DELETE FROM knowledge.retrieval_candidates
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id IN (
            SELECT retrieval_run_id
              FROM knowledge.retrieval_runs
             WHERE workspace_id = $1::uuid
               AND agent_run_id = $2::uuid
          )`,
      [workspaceA, FIXTURE_AGENT_RUN_ID],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid`,
      [workspaceA, FIXTURE_AGENT_RUN_ID],
    );
    await client.query(
      `DELETE FROM knowledge.chunk_embeddings
        WHERE workspace_id = $1::uuid
          AND chunk_id = ANY($2::uuid[])`,
      [workspaceA, [FIXTURE_CHUNK_ONE_ID, FIXTURE_CHUNK_TWO_ID]],
    );
    await client.query(
      `DELETE FROM knowledge.chunks
        WHERE workspace_id = $1::uuid
          AND chunk_id = ANY($2::uuid[])`,
      [workspaceA, [FIXTURE_CHUNK_ONE_ID, FIXTURE_CHUNK_TWO_ID]],
    );
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = NULL,
              corpus_generation = 0
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, FIXTURE_SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.document_versions
        WHERE workspace_id = $1::uuid
          AND document_version_id = ANY($2::uuid[])`,
      [workspaceA, [FIXTURE_VERSION_ONE_ID, FIXTURE_VERSION_TWO_ID]],
    );
    await client.query(
      `DELETE FROM knowledge.sources
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, FIXTURE_SOURCE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.agent_knowledge_bases
        WHERE workspace_id = $1::uuid
          AND knowledge_base_id = $2::uuid`,
      [workspaceA, FIXTURE_KNOWLEDGE_BASE_ID],
    );
    await client.query(
      `DELETE FROM knowledge.knowledge_bases
        WHERE workspace_id = $1::uuid
          AND knowledge_base_id = $2::uuid`,
      [workspaceA, FIXTURE_KNOWLEDGE_BASE_ID],
    );
    await client.query(
      `DELETE FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid`,
      [workspaceA, FIXTURE_AGENT_RUN_ID],
    );
    await client.query(
      `DELETE FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND message_id = $2::uuid`,
      [workspaceA, FIXTURE_MESSAGE_ID],
    );
    await client.query(
      `DELETE FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid`,
      [workspaceA, FIXTURE_CONVERSATION_ID],
    );
    await client.query(
      `DELETE FROM agent.agents
        WHERE workspace_id = $1::uuid
          AND agent_id = $2::uuid`,
      [workspaceA, FIXTURE_UNASSIGNED_AGENT_ID],
    );
  });
}

async function installReplacementVersion(modelVersion: string): Promise<void> {
  const chunkEmbedding = await deterministicEmbedding(
    "CHUNK",
    REPLACEMENT_CONTENT,
  );
  await withOwnerTransaction((client) =>
    insertReplacementVersion(client, modelVersion, chunkEmbedding),
  );
}

async function insertReplacementVersion(
  client: pg.Client,
  modelVersion: string,
  chunkEmbedding: KnowledgeEmbedding,
): Promise<void> {
  await client.query(
    `INSERT INTO knowledge.document_versions (
         workspace_id, document_version_id, knowledge_base_id, source_id,
         version, lifecycle_status, content, content_hash, parser_version,
         ready_at
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 2, 'READY',
                 $5, $6, 'phase9-integration-v2',
                 pg_catalog.clock_timestamp())`,
    [
      workspaceA,
      FIXTURE_VERSION_TWO_ID,
      FIXTURE_KNOWLEDGE_BASE_ID,
      FIXTURE_SOURCE_ID,
      REPLACEMENT_CONTENT,
      chunkEmbedding.contentHash,
    ],
  );
  await client.query(
    `INSERT INTO knowledge.chunks (
         workspace_id, chunk_id, knowledge_base_id, source_id,
         document_version_id, ordinal, content, token_count, metadata
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
                 0, $6, 8, '{}'::jsonb)`,
    [
      workspaceA,
      FIXTURE_CHUNK_TWO_ID,
      FIXTURE_KNOWLEDGE_BASE_ID,
      FIXTURE_SOURCE_ID,
      FIXTURE_VERSION_TWO_ID,
      REPLACEMENT_CONTENT,
    ],
  );
  await client.query(
    `INSERT INTO knowledge.chunk_embeddings (
         workspace_id, chunk_id, embedding_model_version,
         embedding_dimensions, content_hash, embedding
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5,
                 $6::public.vector(96))`,
    [
      workspaceA,
      FIXTURE_CHUNK_TWO_ID,
      modelVersion,
      chunkEmbedding.dimensions,
      chunkEmbedding.contentHash,
      vectorLiteral(chunkEmbedding),
    ],
  );
  await client.query(
    `UPDATE knowledge.sources
        SET current_document_version_id = $3::uuid,
            corpus_generation = corpus_generation + 1
      WHERE workspace_id = $1::uuid
        AND source_id = $2::uuid`,
    [workspaceA, FIXTURE_SOURCE_ID, FIXTURE_VERSION_TWO_ID],
  );
}

async function cleanupReplacementVersion(): Promise<void> {
  await withOwnerTransaction(async (client) => {
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = $3::uuid,
              corpus_generation = corpus_generation + 1
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid
          AND current_document_version_id = $4::uuid`,
      [
        workspaceA,
        FIXTURE_SOURCE_ID,
        FIXTURE_VERSION_ONE_ID,
        FIXTURE_VERSION_TWO_ID,
      ],
    );
    await client.query(
      `DELETE FROM knowledge.chunk_embeddings
        WHERE workspace_id = $1::uuid AND chunk_id = $2::uuid`,
      [workspaceA, FIXTURE_CHUNK_TWO_ID],
    );
    await client.query(
      `DELETE FROM knowledge.chunks
        WHERE workspace_id = $1::uuid AND chunk_id = $2::uuid`,
      [workspaceA, FIXTURE_CHUNK_TWO_ID],
    );
    await client.query(
      `DELETE FROM knowledge.document_versions
        WHERE workspace_id = $1::uuid
          AND document_version_id = $2::uuid`,
      [workspaceA, FIXTURE_VERSION_TWO_ID],
    );
  });
}

async function setFixtureStatus(
  target: "knowledge_base" | "source",
  status: "ACTIVE" | "ARCHIVED",
): Promise<void> {
  await withOwnerTransaction(async (client) => {
    if (target === "knowledge_base") {
      await client.query(
        `UPDATE knowledge.knowledge_bases
            SET status = $3
          WHERE workspace_id = $1::uuid
            AND knowledge_base_id = $2::uuid`,
        [workspaceA, FIXTURE_KNOWLEDGE_BASE_ID, status],
      );
      return;
    }
    await client.query(
      `UPDATE knowledge.sources
          SET status = $3
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, FIXTURE_SOURCE_ID, status],
    );
  });
}

async function searchFixtureChannels(
  agentIdentifier: string,
  query: string,
  onBackend?: (pid: number) => void,
) {
  const queryEmbedding = await deterministicEmbedding("QUERY", query);
  return unitOfWork.withActor(actor, async (scope) => {
    if (onBackend !== undefined) {
      const backend = await sql<{ pid: number }>`
        SELECT pg_catalog.pg_backend_pid() AS pid
      `.execute(tenantDatabase(scope));
      const pid = backend.rows[0]?.pid;
      if (pid === undefined) {
        throw new Error("Knowledge retrieval backend PID was unavailable");
      }
      onBackend(pid);
    }
    return repository.searchPermittedReadyChunks(scope, {
      agentId: agentId(agentIdentifier),
      knowledgeBaseId: knowledgeBaseId(FIXTURE_KNOWLEDGE_BASE_ID),
      query,
      terms: tokenizeKnowledgeQuery(query),
      candidateLimit: 20,
      retrievalPolicyVersion: 2,
      queryEmbedding,
    });
  });
}

async function searchAcrossEmbeddingLock(
  query: string,
  mutation: (client: pg.Client) => Promise<void>,
) {
  let transactionOpen = false;
  let search: ReturnType<typeof searchFixtureChannels> | undefined;
  let releaseBackendPid: (pid: number) => void = () => undefined;
  let rejectBackendPid: (reason: unknown) => void = () => undefined;
  const backendPid = new Promise<number>((resolve, reject) => {
    releaseBackendPid = resolve;
    rejectBackendPid = reject;
  });
  try {
    await owner.query("BEGIN");
    transactionOpen = true;
    await owner.query("SET LOCAL ROLE durbash_owner");
    await owner.query(
      "LOCK TABLE knowledge.chunk_embeddings IN ACCESS EXCLUSIVE MODE",
    );

    search = searchFixtureChannels(agentA, query, releaseBackendPid);
    void search.catch(rejectBackendPid);
    await waitForEmbeddingReadLock(owner, await backendPid);
    await mutation(owner);
    await owner.query("COMMIT");
    transactionOpen = false;
    return await search;
  } catch (error) {
    if (transactionOpen) await owner.query("ROLLBACK");
    await search?.catch(() => undefined);
    throw error;
  }
}

async function waitForEmbeddingReadLock(
  client: pg.Client,
  backendPid: number,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await client.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_locks AS lock
         WHERE lock.relation =
                 'knowledge.chunk_embeddings'::pg_catalog.regclass
           AND lock.pid = $1
           AND lock.mode = 'AccessShareLock'
           AND NOT lock.granted
       ) AS waiting`,
      [backendPid],
    );
    if (result.rows[0]?.waiting === true) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Knowledge retrieval did not reach the snapshot barrier");
}

async function restoreFixtureAssignment(): Promise<void> {
  await withOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO knowledge.agent_knowledge_bases (
         workspace_id, agent_id, knowledge_base_id, assigned_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
       ON CONFLICT (workspace_id, agent_id, knowledge_base_id) DO NOTHING`,
      [workspaceA, agentA, FIXTURE_KNOWLEDGE_BASE_ID, principalA],
    );
  });
}

async function deterministicEmbedding(
  purpose: "CHUNK" | "QUERY",
  text: string,
): Promise<KnowledgeEmbedding> {
  const result = await embeddingProvider.embed({ purpose, text });
  if (result.kind !== "AVAILABLE") {
    throw new Error(`Deterministic ${purpose} embedding was unavailable`);
  }
  return result.embedding;
}

function vectorLiteral(embedding: KnowledgeEmbedding): string {
  return `[${embedding.values.join(",")}]`;
}

async function readRetrievalRun(retrievalIdentifier: string) {
  return withOwnerTransaction(async (client) => {
    const result = await client.query<{
      retrieval_policy_version: number;
      retrieval_strategy: string;
      embedding_model_version: string | null;
      embedding_dimensions: number | null;
      query_embedding_hash: string | null;
      embedding_failure_code: string | null;
      minimum_score: string | null;
      semantic_candidate_count: number;
      fusion_version: string | null;
      reranker_version: string;
    }>(
      `SELECT retrieval_policy_version, retrieval_strategy,
              embedding_model_version, embedding_dimensions,
              query_embedding_hash, embedding_failure_code, minimum_score,
              semantic_candidate_count, fusion_version, reranker_version
         FROM knowledge.retrieval_runs
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id = $2::uuid`,
      [workspaceA, retrievalIdentifier],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Retrieval trace was not persisted");
    return row;
  });
}

async function deleteRetrievalRun(retrievalIdentifier: string): Promise<void> {
  await withOwnerTransaction(async (client) => {
    await client.query(
      `DELETE FROM knowledge.retrieval_candidates
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id = $2::uuid`,
      [workspaceA, retrievalIdentifier],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_runs
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id = $2::uuid`,
      [workspaceA, retrievalIdentifier],
    );
  });
}

async function withOwnerTransaction<T>(
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  await owner.query("BEGIN");
  await owner.query("SET LOCAL ROLE durbash_owner");
  try {
    const result = await work(owner);
    await owner.query("COMMIT");
    return result;
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
