import { sql } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  knowledgeBaseId,
  knowledgeChunkId,
  knowledgeSourceId,
  knowledgeVersionId,
  sha256,
  workspaceId,
  type TenantScope,
} from "@durbash/shared";

import type {
  KnowledgeCandidateChannels,
  KnowledgeRepository,
  KnowledgeRetrievalTrace,
  PermittedKnowledgeQuery,
} from "../../application/ports/knowledge-repository.js";
import { validateKnowledgeEmbedding } from "../../domain/knowledge-embedding-rules.js";
import type {
  KnowledgeAuthority,
  KnowledgeChannelCandidate,
  KnowledgeChunk,
  KnowledgeSensitivity,
} from "../../domain/knowledge.js";

interface ChunkRow {
  workspace_id: string;
  chunk_id: string;
  knowledge_base_id: string;
  source_id: string;
  document_version_id: string;
  title: string;
  ordinal: number;
  content: string;
  authority: string;
  sensitivity: unknown;
  source_metadata: unknown;
  chunk_metadata: unknown;
}

interface ScoredChunkRow extends ChunkRow {
  score: string | number;
  embedding_content_hash?: string;
}

interface HybridSearchSnapshotRow {
  eligible_count: string | number;
  embedded_count: string | number;
  lexical_candidates: ScoredChunkRow[];
  semantic_candidates: ScoredChunkRow[];
}

interface ExistingRetrievalRow {
  agent_run_id: string;
  agent_id: string;
  knowledge_base_id: string;
  query_text: string;
  normalized_query: string;
  retrieval_policy_version: string | number;
  retrieval_strategy: string;
  pipeline_version: string;
  embedding_model_version: string | null;
  embedding_dimensions: string | number | null;
  query_embedding_hash: string | null;
  embedding_failure_code: string | null;
  minimum_score: string | number | null;
  lexical_candidate_count: string | number;
  semantic_candidate_count: string | number;
  merged_candidate_count: string | number;
  fusion_version: string | null;
  reranker_version: string;
  status: string;
  max_results: string | number;
  result_count: string | number;
}

interface ExistingRetrievalCandidateRow {
  chunk_id: string;
  rank: string | number;
  lexical_rank: string | number | null;
  lexical_score: string | number | null;
  semantic_rank: string | number | null;
  semantic_score: string | number | null;
  fusion_score: string | number;
  score: string | number;
  selected: boolean;
  exclusion_reason: string | null;
}

export class PostgresKnowledgeRepository implements KnowledgeRepository {
  async searchPermittedReadyChunks(
    scope: TenantScope,
    query: PermittedKnowledgeQuery,
  ): Promise<KnowledgeCandidateChannels> {
    if (query.retrievalPolicyVersion !== 1 && query.queryEmbedding !== null) {
      return this.searchHybridSnapshot(scope, query, query.queryEmbedding);
    }

    const lexicalResult = await sql<ScoredChunkRow>`
      SELECT chunk.workspace_id,
             chunk.chunk_id,
             chunk.knowledge_base_id,
             chunk.source_id,
             chunk.document_version_id,
             source.title,
             chunk.ordinal,
             chunk.content,
             source.authority,
             source.sensitivity,
             source.metadata AS source_metadata,
             chunk.metadata AS chunk_metadata,
             pg_catalog.ts_rank_cd(
               chunk.search_vector,
               pg_catalog.to_tsquery('english', ${query.terms.join(" | ")})
             ) AS score
      FROM knowledge.chunks AS chunk
      JOIN knowledge.document_versions AS version
        ON version.workspace_id = chunk.workspace_id
       AND version.document_version_id = chunk.document_version_id
      JOIN knowledge.sources AS source
        ON source.workspace_id = chunk.workspace_id
       AND source.source_id = chunk.source_id
      JOIN knowledge.knowledge_bases AS base
        ON base.workspace_id = chunk.workspace_id
       AND base.knowledge_base_id = chunk.knowledge_base_id
      JOIN knowledge.agent_knowledge_bases AS assignment
        ON assignment.workspace_id = chunk.workspace_id
       AND assignment.knowledge_base_id = chunk.knowledge_base_id
       AND assignment.agent_id = ${query.agentId}::uuid
       AND assignment.revoked_at IS NULL
      WHERE chunk.workspace_id = ${scope.workspaceId}::uuid
        AND chunk.knowledge_base_id = ${query.knowledgeBaseId}::uuid
        AND version.lifecycle_status = 'READY'
        AND source.current_document_version_id = version.document_version_id
        AND source.status = 'ACTIVE'
        AND (
          source.effective_from IS NULL
          OR source.effective_from <= pg_catalog.statement_timestamp()
        )
        AND (
          source.effective_until IS NULL
          OR source.effective_until > pg_catalog.statement_timestamp()
        )
        AND base.status = 'ACTIVE'
        AND chunk.search_vector @@ pg_catalog.to_tsquery(
          'english',
          ${query.terms.join(" | ")}
        )
      ORDER BY pg_catalog.ts_rank_cd(
                 chunk.search_vector,
                 pg_catalog.to_tsquery('english', ${query.terms.join(" | ")})
               ) DESC,
               chunk.ordinal,
               chunk.chunk_id
      LIMIT ${query.candidateLimit}
    `.execute(tenantDatabase(scope));
    return {
      lexicalCandidates: lexicalResult.rows.map(mapChannelCandidate),
      semantic: { kind: "NOT_REQUESTED" },
    };
  }

  private async searchHybridSnapshot(
    scope: TenantScope,
    query: PermittedKnowledgeQuery,
    queryEmbedding: NonNullable<PermittedKnowledgeQuery["queryEmbedding"]>,
  ): Promise<KnowledgeCandidateChannels> {
    validateKnowledgeEmbedding(queryEmbedding, "QUERY", query.query);
    const vector = vectorLiteral(queryEmbedding.values);

    // PostgreSQL READ COMMITTED takes a fresh snapshot for each statement. Keep
    // authorization, current-version selection, embedding coverage, and both
    // ranking lanes inside this one statement so a concurrent governance or
    // indexing change cannot produce a mixed retrieval result.
    const snapshot = await sql<HybridSearchSnapshotRow>`
      WITH eligible_chunks AS MATERIALIZED (
        SELECT chunk.workspace_id,
               chunk.chunk_id,
               chunk.knowledge_base_id,
               chunk.source_id,
               chunk.document_version_id,
               source.title,
               chunk.ordinal,
               chunk.content,
               source.authority,
               source.sensitivity,
               chunk.search_vector,
               source.metadata AS source_metadata,
               chunk.metadata AS chunk_metadata
        FROM knowledge.chunks AS chunk
        JOIN knowledge.document_versions AS version
          ON version.workspace_id = chunk.workspace_id
         AND version.document_version_id = chunk.document_version_id
        JOIN knowledge.sources AS source
          ON source.workspace_id = chunk.workspace_id
         AND source.source_id = chunk.source_id
        JOIN knowledge.knowledge_bases AS base
          ON base.workspace_id = chunk.workspace_id
         AND base.knowledge_base_id = chunk.knowledge_base_id
        JOIN knowledge.agent_knowledge_bases AS assignment
          ON assignment.workspace_id = chunk.workspace_id
         AND assignment.knowledge_base_id = chunk.knowledge_base_id
         AND assignment.agent_id = ${query.agentId}::uuid
       AND assignment.revoked_at IS NULL
        WHERE chunk.workspace_id = ${scope.workspaceId}::uuid
          AND chunk.knowledge_base_id = ${query.knowledgeBaseId}::uuid
          AND version.lifecycle_status = 'READY'
          AND source.current_document_version_id = version.document_version_id
          AND source.status = 'ACTIVE'
          AND (
            source.effective_from IS NULL
            OR source.effective_from <= pg_catalog.statement_timestamp()
          )
          AND (
            source.effective_until IS NULL
            OR source.effective_until > pg_catalog.statement_timestamp()
          )
          AND base.status = 'ACTIVE'
      ),
      lexical_candidates AS MATERIALIZED (
        SELECT chunk.workspace_id,
               chunk.chunk_id,
               chunk.knowledge_base_id,
               chunk.source_id,
               chunk.document_version_id,
               chunk.title,
               chunk.ordinal,
               chunk.content,
               chunk.authority,
               chunk.sensitivity,
               chunk.source_metadata,
               chunk.chunk_metadata,
               pg_catalog.ts_rank_cd(
                 chunk.search_vector,
                 pg_catalog.to_tsquery('english', ${query.terms.join(" | ")})
               ) AS score
        FROM eligible_chunks AS chunk
        WHERE chunk.search_vector @@ pg_catalog.to_tsquery(
          'english',
          ${query.terms.join(" | ")}
        )
        ORDER BY score DESC,
                 chunk.ordinal,
                 chunk.chunk_id
        LIMIT ${query.candidateLimit}
      ),
      embedding_coverage AS MATERIALIZED (
        SELECT pg_catalog.count(*) AS eligible_count,
               pg_catalog.count(embedding.chunk_id) AS embedded_count
        FROM eligible_chunks AS chunk
        LEFT JOIN knowledge.chunk_embeddings AS embedding
          ON embedding.workspace_id = chunk.workspace_id
         AND embedding.chunk_id = chunk.chunk_id
         AND embedding.embedding_model_version = ${queryEmbedding.modelVersion}
         AND embedding.embedding_dimensions = ${queryEmbedding.dimensions}
         AND embedding.content_hash = pg_catalog.encode(
           public.digest(pg_catalog.to_json(chunk.content)::text, 'sha256'),
           'hex'
         )
      ),
      semantic_candidates AS MATERIALIZED (
        SELECT chunk.workspace_id,
               chunk.chunk_id,
               chunk.knowledge_base_id,
               chunk.source_id,
               chunk.document_version_id,
               chunk.title,
               chunk.ordinal,
               chunk.content,
               chunk.authority,
               chunk.sensitivity,
               chunk.source_metadata,
               chunk.chunk_metadata,
               embedding.content_hash AS embedding_content_hash,
               1 - (
                 embedding.embedding OPERATOR(public.<=>) ${vector}::public.vector(96)
               ) AS score
        FROM eligible_chunks AS chunk
        JOIN knowledge.chunk_embeddings AS embedding
          ON embedding.workspace_id = chunk.workspace_id
         AND embedding.chunk_id = chunk.chunk_id
         AND embedding.embedding_model_version = ${queryEmbedding.modelVersion}
         AND embedding.embedding_dimensions = ${queryEmbedding.dimensions}
         AND embedding.content_hash = pg_catalog.encode(
           public.digest(pg_catalog.to_json(chunk.content)::text, 'sha256'),
           'hex'
         )
        ORDER BY embedding.embedding OPERATOR(public.<=>) ${vector}::public.vector(96),
                 chunk.ordinal,
                 chunk.chunk_id
        LIMIT ${query.candidateLimit}
      )
      SELECT coverage.eligible_count,
             coverage.embedded_count,
             COALESCE(
               (
                 SELECT pg_catalog.jsonb_agg(
                   pg_catalog.to_jsonb(candidate)
                   ORDER BY candidate.score DESC,
                            candidate.ordinal,
                            candidate.chunk_id
                 )
                 FROM lexical_candidates AS candidate
               ),
               '[]'::jsonb
             ) AS lexical_candidates,
             COALESCE(
               (
                 SELECT pg_catalog.jsonb_agg(
                   pg_catalog.to_jsonb(candidate)
                   ORDER BY candidate.score DESC,
                            candidate.ordinal,
                            candidate.chunk_id
                 )
                 FROM semantic_candidates AS candidate
               ),
               '[]'::jsonb
             ) AS semantic_candidates
      FROM embedding_coverage AS coverage
    `.execute(tenantDatabase(scope));
    const row = snapshot.rows[0];
    if (row === undefined) {
      throw applicationFailure({
        code: "KNOWLEDGE_RETRIEVAL_SNAPSHOT_INVALID",
        category: "DEPENDENCY",
        retryable: true,
        safeMessage: "The Knowledge retrieval snapshot was unavailable",
      });
    }

    const lexicalCandidates = row.lexical_candidates.map(mapChannelCandidate);
    const eligibleCount = numericCount(
      row.eligible_count,
      "eligible Knowledge chunks",
    );
    const embeddedCount = numericCount(
      row.embedded_count,
      "embedded Knowledge chunks",
    );
    if (eligibleCount !== embeddedCount) {
      return {
        lexicalCandidates,
        semantic: {
          kind: "UNAVAILABLE",
          failureCode: "EMBEDDING_INDEX_UNAVAILABLE",
        },
      };
    }

    if (
      row.semantic_candidates.some(
        (candidate) =>
          candidate.embedding_content_hash !== sha256(candidate.content),
      )
    ) {
      return {
        lexicalCandidates,
        semantic: {
          kind: "UNAVAILABLE",
          failureCode: "EMBEDDING_INDEX_UNAVAILABLE",
        },
      };
    }

    return {
      lexicalCandidates,
      semantic: {
        kind: "AVAILABLE",
        candidates: row.semantic_candidates.map(mapChannelCandidate),
      },
    };
  }

  async recordRetrieval(
    scope: TenantScope,
    trace: KnowledgeRetrievalTrace,
  ): Promise<void> {
    const database = tenantDatabase(scope);
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
          ${`${scope.workspaceId}:${trace.request.retrievalRunId}`},
          0
        )
      )
    `.execute(database);
    const existing = await sql<ExistingRetrievalRow>`
      SELECT agent_run_id,
             agent_id,
             knowledge_base_id,
             query_text,
             normalized_query,
             retrieval_policy_version,
             retrieval_strategy,
             pipeline_version,
             embedding_model_version,
             embedding_dimensions,
             query_embedding_hash,
             embedding_failure_code,
             minimum_score,
             lexical_candidate_count,
             semantic_candidate_count,
             merged_candidate_count,
             fusion_version,
             reranker_version,
             status,
             max_results,
             result_count
      FROM knowledge.retrieval_runs
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND retrieval_run_id = ${trace.request.retrievalRunId}::uuid
    `.execute(database);
    const existingRow = existing.rows[0];
    if (existingRow !== undefined) {
      const existingCandidates = await sql<ExistingRetrievalCandidateRow>`
        SELECT chunk_id,
               rank,
               lexical_rank,
               lexical_score,
               semantic_rank,
               semantic_score,
               fusion_score,
               score,
               selected,
               exclusion_reason
        FROM knowledge.retrieval_candidates
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND retrieval_run_id = ${trace.request.retrievalRunId}::uuid
        ORDER BY rank
      `.execute(database);
      assertIdempotentTrace(existingRow, existingCandidates.rows, trace);
      return;
    }

    const selectedIds = new Set(
      trace.result.kind === "NO_RELIABLE_EVIDENCE"
        ? []
        : trace.result.evidence.map((evidence) => evidence.chunkId),
    );
    const status = trace.result.kind;
    await sql`
      INSERT INTO knowledge.retrieval_runs (
        workspace_id,
        retrieval_run_id,
        agent_run_id,
        agent_id,
        knowledge_base_id,
        query_text,
        normalized_query,
        retrieval_policy_version,
        retrieval_strategy,
        pipeline_version,
        embedding_model_version,
        embedding_dimensions,
        query_embedding_hash,
        embedding_failure_code,
        minimum_score,
        lexical_candidate_count,
        semantic_candidate_count,
        merged_candidate_count,
        fusion_version,
        reranker_version,
        status,
        max_results,
        result_count,
        completed_at
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${trace.request.retrievalRunId}::uuid,
        ${trace.request.agentRunId}::uuid,
        ${trace.request.agentId}::uuid,
        ${trace.request.knowledgeBaseId}::uuid,
        ${trace.request.query},
        ${trace.request.query.normalize("NFKC").replace(/\s+/g, " ").trim()},
        ${trace.request.retrievalPolicyVersion},
        ${trace.retrievalStrategy},
        ${trace.pipelineVersion},
        ${trace.embeddingModelVersion},
        ${trace.embeddingDimensions},
        ${trace.queryEmbeddingHash},
        ${trace.embeddingFailureCode},
        ${trace.request.minimumScore},
        ${trace.lexicalCandidateCount},
        ${trace.semanticCandidateCount},
        ${trace.mergedCandidateCount},
        ${trace.fusionVersion},
        ${trace.rerankerVersion},
        ${status},
        ${trace.request.limit},
        ${selectedIds.size},
        pg_catalog.clock_timestamp()
      )
    `.execute(database);

    for (const [index, candidate] of trace.candidates.entries()) {
      const selected = selectedIds.has(candidate.chunk.chunkId);
      const exclusionReason = selected
        ? null
        : candidate.score < trace.request.minimumScore
          ? "BELOW_MINIMUM_SCORE"
          : "RESULT_LIMIT";
      await sql`
        INSERT INTO knowledge.retrieval_candidates (
          workspace_id,
          retrieval_run_id,
          chunk_id,
          rank,
          lexical_rank,
          lexical_score,
          semantic_rank,
          semantic_score,
          fusion_score,
          score,
          selected,
          exclusion_reason
        ) VALUES (
          ${scope.workspaceId}::uuid,
          ${trace.request.retrievalRunId}::uuid,
          ${candidate.chunk.chunkId}::uuid,
          ${index + 1},
          ${candidate.lexicalRank},
          ${candidate.lexicalScore},
          ${candidate.semanticRank},
          ${candidate.semanticScore},
          ${candidate.fusionScore},
          ${candidate.score},
          ${selected},
          ${exclusionReason}
        )
      `.execute(database);
    }
  }
}

function mapChunk(row: ChunkRow): KnowledgeChunk {
  const chunkMetadata = asObject(row.chunk_metadata);
  return {
    workspaceId: workspaceId(row.workspace_id),
    chunkId: knowledgeChunkId(row.chunk_id),
    knowledgeBaseId: knowledgeBaseId(row.knowledge_base_id),
    sourceId: knowledgeSourceId(row.source_id),
    versionId: knowledgeVersionId(row.document_version_id),
    sourceTitle: row.title,
    chunkIndex: row.ordinal,
    content: row.content,
    authority: parseAuthority(row.authority),
    sensitivity: parseKnowledgeSensitivity(row.sensitivity),
    claimKey:
      typeof chunkMetadata["claimKey"] === "string"
        ? chunkMetadata["claimKey"]
        : null,
    claimValue:
      typeof chunkMetadata["claimValue"] === "string"
        ? chunkMetadata["claimValue"]
        : null,
  };
}

function mapChannelCandidate(row: ScoredChunkRow): KnowledgeChannelCandidate {
  const score = Number(row.score);
  if (!Number.isFinite(score)) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_PERSISTED_CANDIDATE_SCORE",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "A persisted Knowledge candidate score is invalid",
    });
  }
  return { chunk: mapChunk(row), score };
}

function vectorLiteral(values: readonly number[]): string {
  if (values.some((value) => !Number.isFinite(value))) {
    throw applicationFailure({
      code: "KNOWLEDGE_EMBEDDING_CONTRACT_VIOLATION",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "The Knowledge query embedding contains an invalid value",
    });
  }
  return `[${values
    .map((value) => (Object.is(value, -0) ? "0" : String(value)))
    .join(",")}]`;
}

function numericCount(
  value: string | number | undefined,
  description: string,
): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_PERSISTED_COUNT",
      category: "INTERNAL",
      retryable: false,
      safeMessage: `The ${description} count is invalid`,
    });
  }
  return parsed;
}

function nullableNumber(value: string | number | null): number | null {
  return value === null
    ? null
    : numericCount(value, "Knowledge retrieval embedding dimensions");
}

export function assertIdempotentTrace(
  existing: ExistingRetrievalRow,
  existingCandidates: readonly ExistingRetrievalCandidateRow[],
  trace: KnowledgeRetrievalTrace,
): void {
  const normalizedQuery = trace.request.query
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
  const selectedIds = new Set(
    trace.result.kind === "NO_RELIABLE_EVIDENCE"
      ? []
      : trace.result.evidence.map((evidence) => evidence.chunkId),
  );
  const resultCount =
    trace.result.kind === "NO_RELIABLE_EVIDENCE" ? 0 : selectedIds.size;
  const sameRun =
    existing.agent_run_id === trace.request.agentRunId &&
    existing.agent_id === trace.request.agentId &&
    existing.knowledge_base_id === trace.request.knowledgeBaseId &&
    existing.query_text === trace.request.query &&
    existing.normalized_query === normalizedQuery &&
    numericCount(
      existing.retrieval_policy_version,
      "Knowledge retrieval policy version",
    ) === trace.request.retrievalPolicyVersion &&
    existing.retrieval_strategy === trace.retrievalStrategy &&
    existing.pipeline_version === trace.pipelineVersion &&
    existing.embedding_model_version === trace.embeddingModelVersion &&
    nullableNumber(existing.embedding_dimensions) ===
      trace.embeddingDimensions &&
    existing.query_embedding_hash === trace.queryEmbeddingHash &&
    existing.embedding_failure_code === trace.embeddingFailureCode &&
    nullableScore(existing.minimum_score, "Knowledge minimum score") ===
      trace.request.minimumScore &&
    numericCount(
      existing.lexical_candidate_count,
      "lexical Knowledge candidates",
    ) === trace.lexicalCandidateCount &&
    numericCount(
      existing.semantic_candidate_count,
      "semantic Knowledge candidates",
    ) === trace.semanticCandidateCount &&
    numericCount(
      existing.merged_candidate_count,
      "merged Knowledge candidates",
    ) === trace.mergedCandidateCount &&
    existing.fusion_version === trace.fusionVersion &&
    existing.reranker_version === trace.rerankerVersion &&
    existing.status === trace.result.kind &&
    numericCount(existing.max_results, "Knowledge retrieval result limit") ===
      trace.request.limit &&
    numericCount(existing.result_count, "selected Knowledge evidence") ===
      resultCount;
  const sameCandidates =
    existingCandidates.length === trace.candidates.length &&
    existingCandidates.every((row, index) => {
      const candidate = trace.candidates[index];
      if (candidate === undefined) return false;
      const selected = selectedIds.has(candidate.chunk.chunkId);
      const exclusionReason = selected
        ? null
        : candidate.score < trace.request.minimumScore
          ? "BELOW_MINIMUM_SCORE"
          : "RESULT_LIMIT";
      return (
        row.chunk_id === candidate.chunk.chunkId &&
        numericCount(row.rank, "Knowledge retrieval candidate rank") ===
          index + 1 &&
        nullablePositiveInteger(
          row.lexical_rank,
          "Knowledge lexical candidate rank",
        ) === candidate.lexicalRank &&
        nullableScore(row.lexical_score, "Knowledge lexical score") ===
          candidate.lexicalScore &&
        nullablePositiveInteger(
          row.semantic_rank,
          "Knowledge semantic candidate rank",
        ) === candidate.semanticRank &&
        nullableScore(row.semantic_score, "Knowledge semantic score") ===
          candidate.semanticScore &&
        persistedScore(row.fusion_score, "Knowledge fusion score") ===
          candidate.fusionScore &&
        persistedScore(row.score, "Knowledge candidate score") ===
          candidate.score &&
        row.selected === selected &&
        row.exclusion_reason === exclusionReason
      );
    });
  if (!sameRun || !sameCandidates) {
    throw applicationFailure({
      code: "KNOWLEDGE_RETRIEVAL_IDEMPOTENCY_CONFLICT",
      category: "CONFLICT",
      retryable: false,
      safeMessage:
        "The Knowledge retrieval identifier is already bound to different evidence",
    });
  }
}

function persistedScore(value: string | number, description: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_PERSISTED_CANDIDATE_SCORE",
      category: "INTERNAL",
      retryable: false,
      safeMessage: `The ${description} is invalid`,
    });
  }
  return parsed;
}

function nullableScore(
  value: string | number | null,
  description: string,
): number | null {
  return value === null ? null : persistedScore(value, description);
}

function nullablePositiveInteger(
  value: string | number | null,
  description: string,
): number | null {
  if (value === null) return null;
  const parsed = numericCount(value, description);
  if (parsed < 1) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_PERSISTED_COUNT",
      category: "INTERNAL",
      retryable: false,
      safeMessage: `The ${description} count is invalid`,
    });
  }
  return parsed;
}

function parseAuthority(value: unknown): KnowledgeAuthority {
  if (value === "APPROVED" || value === "INTERNAL_REFERENCE") return value;
  throw applicationFailure({
    code: "KNOWLEDGE_INVALID_PERSISTED_AUTHORITY",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "The persisted Knowledge authority is invalid",
  });
}

export function parseKnowledgeSensitivity(
  value: unknown,
): KnowledgeSensitivity {
  if (
    value === "PUBLIC" ||
    value === "INTERNAL" ||
    value === "CONFIDENTIAL" ||
    value === "RESTRICTED"
  ) {
    return value;
  }
  throw applicationFailure({
    code: "KNOWLEDGE_INVALID_PERSISTED_SENSITIVITY",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "The persisted Knowledge sensitivity is invalid",
  });
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}
