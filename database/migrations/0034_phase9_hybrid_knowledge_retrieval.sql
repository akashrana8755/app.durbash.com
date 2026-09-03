-- Migration 0034: versioned deterministic embeddings and auditable hybrid
-- knowledge retrieval evidence.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

-- Snapshot the admitted retrieval policy on every AgentRun. Existing runs are
-- Phase 1 lexical runs; future admission writes the immutable config value.
ALTER TABLE agent_runtime.agent_runs
ADD COLUMN knowledge_retrieval_policy_version integer;

UPDATE agent_runtime.agent_runs
SET knowledge_retrieval_policy_version = 1
WHERE knowledge_retrieval_policy_version IS NULL;

ALTER TABLE agent_runtime.agent_runs
ALTER COLUMN knowledge_retrieval_policy_version SET DEFAULT 1,
ALTER COLUMN knowledge_retrieval_policy_version SET NOT NULL,
ADD CONSTRAINT agent_runs_knowledge_retrieval_policy_version_check
    CHECK (knowledge_retrieval_policy_version > 0) NOT VALID;

ALTER TABLE agent_runtime.agent_runs
VALIDATE CONSTRAINT agent_runs_knowledge_retrieval_policy_version_check;

COMMENT ON COLUMN agent_runtime.agent_runs.knowledge_retrieval_policy_version IS
    'Immutable knowledge-retrieval policy snapshot admitted with this AgentRun; version 1 is lexical and version 2 is Phase 9 hybrid retrieval.';

-- Keep embeddings separate from immutable chunks so multiple model versions
-- can coexist during a retained-data backfill or rollback. An embedding model
-- version is immutable: changed output must use a new version identity.
CREATE TABLE knowledge.chunk_embeddings (
    workspace_id uuid NOT NULL,
    chunk_id uuid NOT NULL,
    embedding_model_version text NOT NULL
        CONSTRAINT chunk_embeddings_model_version_check CHECK (
            embedding_model_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
        ),
    embedding_dimensions integer NOT NULL
        CONSTRAINT chunk_embeddings_dimensions_check CHECK (
            embedding_dimensions = 96
        ),
    content_hash text NOT NULL
        CONSTRAINT chunk_embeddings_content_hash_check CHECK (
            content_hash ~ '^[0-9a-f]{64}$'
        ),
    embedding public.vector(96) NOT NULL,
    created_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, chunk_id, embedding_model_version),
    FOREIGN KEY (workspace_id, chunk_id)
        REFERENCES knowledge.chunks (workspace_id, chunk_id) ON DELETE RESTRICT,
    CONSTRAINT chunk_embeddings_vector_dimensions_check CHECK (
        public.vector_dims(embedding) = embedding_dimensions
    ),
    CONSTRAINT chunk_embeddings_vector_norm_check CHECK (
        public.vector_norm(embedding) > 0
    )
);

COMMENT ON TABLE knowledge.chunk_embeddings IS
    '@tenant Immutable, versioned deterministic chunk embeddings; owner-written and runtime read-only.';
COMMENT ON COLUMN knowledge.chunk_embeddings.content_hash IS
    'Provider-reported SHA-256 of the canonical embedding input (@durbash/shared sha256(text)); a mismatch is an indexing integrity failure.';

-- Supports the exact tenant/model scan used by Phase 9. No approximate vector
-- index is installed: exact cosine ordering remains deterministic and avoids
-- cross-tenant ANN recall interference.
CREATE INDEX chunk_embeddings_lookup_idx
ON knowledge.chunk_embeddings (
    workspace_id,
    embedding_model_version,
    embedding_dimensions,
    chunk_id
);

ALTER TABLE knowledge.chunk_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.chunk_embeddings FORCE ROW LEVEL SECURITY;

CREATE POLICY knowledge_chunk_embeddings_owner_maintenance
ON knowledge.chunk_embeddings
FOR ALL TO durbash_owner
USING (true)
WITH CHECK (true);

CREATE POLICY knowledge_chunk_embeddings_tenant_access
ON knowledge.chunk_embeddings
FOR ALL TO durbash_app, durbash_worker
USING (workspace_id = platform.current_workspace_id())
WITH CHECK (workspace_id = platform.current_workspace_id());

REVOKE ALL ON knowledge.chunk_embeddings
FROM PUBLIC, durbash_app, durbash_worker;

-- Embedding creation/backfill runs under the maintenance owner. The worker can
-- only read the already-versioned rows inside its tenant transaction.
GRANT SELECT ON knowledge.chunk_embeddings TO durbash_worker;

ALTER TABLE knowledge.retrieval_runs
ADD COLUMN retrieval_policy_version integer,
ADD COLUMN retrieval_strategy text,
ADD COLUMN pipeline_version text,
ADD COLUMN embedding_model_version text,
ADD COLUMN embedding_dimensions integer,
ADD COLUMN query_embedding_hash text,
ADD COLUMN embedding_failure_code text,
ADD COLUMN minimum_score numeric,
ADD COLUMN lexical_candidate_count integer,
ADD COLUMN semantic_candidate_count integer,
ADD COLUMN merged_candidate_count integer,
ADD COLUMN fusion_version text,
ADD COLUMN reranker_version text;

-- Historical candidates were produced solely by the Phase 1 lexical pipeline.
-- Preserve that provenance instead of projecting Phase 9 semantics backward.
WITH historical_counts AS (
    SELECT candidate.workspace_id,
           candidate.retrieval_run_id,
           pg_catalog.count(*)::integer AS candidate_count
    FROM knowledge.retrieval_candidates AS candidate
    GROUP BY candidate.workspace_id, candidate.retrieval_run_id
)
UPDATE knowledge.retrieval_runs AS retrieval_run
SET retrieval_policy_version = 1,
    retrieval_strategy = 'LEXICAL',
    pipeline_version = 'phase1-knowledge-pipeline-v1',
    lexical_candidate_count = COALESCE(
        historical_counts.candidate_count,
        0
    ),
    semantic_candidate_count = 0,
    merged_candidate_count = COALESCE(
        historical_counts.candidate_count,
        0
    ),
    reranker_version = 'phase1-approved-lexical-reranker-v1'
FROM historical_counts
WHERE historical_counts.workspace_id = retrieval_run.workspace_id
  AND historical_counts.retrieval_run_id = retrieval_run.retrieval_run_id;

UPDATE knowledge.retrieval_runs
SET retrieval_policy_version = COALESCE(retrieval_policy_version, 1),
    retrieval_strategy = COALESCE(retrieval_strategy, 'LEXICAL'),
    pipeline_version = COALESCE(
        pipeline_version,
        'phase1-knowledge-pipeline-v1'
    ),
    lexical_candidate_count = COALESCE(lexical_candidate_count, 0),
    semantic_candidate_count = COALESCE(semantic_candidate_count, 0),
    merged_candidate_count = COALESCE(merged_candidate_count, 0),
    reranker_version = COALESCE(
        reranker_version,
        'phase1-approved-lexical-reranker-v1'
    );

ALTER TABLE knowledge.retrieval_runs
ALTER COLUMN retrieval_policy_version SET DEFAULT 1,
ALTER COLUMN retrieval_policy_version SET NOT NULL,
ALTER COLUMN retrieval_strategy SET DEFAULT 'LEXICAL',
ALTER COLUMN retrieval_strategy SET NOT NULL,
ALTER COLUMN pipeline_version SET DEFAULT 'phase1-knowledge-pipeline-v1',
ALTER COLUMN pipeline_version SET NOT NULL,
ALTER COLUMN lexical_candidate_count SET DEFAULT 0,
ALTER COLUMN lexical_candidate_count SET NOT NULL,
ALTER COLUMN semantic_candidate_count SET DEFAULT 0,
ALTER COLUMN semantic_candidate_count SET NOT NULL,
ALTER COLUMN merged_candidate_count SET DEFAULT 0,
ALTER COLUMN merged_candidate_count SET NOT NULL,
ALTER COLUMN reranker_version SET DEFAULT 'phase1-approved-lexical-reranker-v1',
ALTER COLUMN reranker_version SET NOT NULL;

ALTER TABLE knowledge.retrieval_runs
ADD CONSTRAINT retrieval_runs_policy_version_check
    CHECK (retrieval_policy_version > 0) NOT VALID,
ADD CONSTRAINT retrieval_runs_strategy_check
    CHECK (retrieval_strategy IN (
        'LEXICAL', 'HYBRID', 'LEXICAL_FALLBACK'
    )) NOT VALID,
ADD CONSTRAINT retrieval_runs_pipeline_version_check
    CHECK (pipeline_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$') NOT VALID,
ADD CONSTRAINT retrieval_runs_embedding_model_version_check
    CHECK (
        embedding_model_version IS NULL
        OR embedding_model_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_embedding_dimensions_check
    CHECK (
        embedding_dimensions IS NULL OR embedding_dimensions = 96
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_query_embedding_hash_check
    CHECK (
        query_embedding_hash IS NULL
        OR query_embedding_hash ~ '^[0-9a-f]{64}$'
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_embedding_failure_code_check
    CHECK (
        embedding_failure_code IS NULL
        OR embedding_failure_code IN (
            'EMBEDDING_DISABLED',
            'EMBEDDING_FAILED',
            'EMBEDDING_INDEX_UNAVAILABLE'
        )
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_minimum_score_check
    CHECK (
        minimum_score IS NULL
        OR (
            minimum_score >= 0
            AND minimum_score < 'Infinity'::numeric
        )
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_minimum_score_policy_check
    CHECK (
        retrieval_policy_version = 1 OR minimum_score IS NOT NULL
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_candidate_counts_check
    CHECK (
        lexical_candidate_count BETWEEN 0 AND 1000
        AND semantic_candidate_count BETWEEN 0 AND 1000
        AND merged_candidate_count BETWEEN 0 AND 1000
        AND merged_candidate_count <=
            lexical_candidate_count + semantic_candidate_count
        AND result_count <= merged_candidate_count
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_fusion_version_check
    CHECK (
        fusion_version IS NULL
        OR fusion_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
    ) NOT VALID,
ADD CONSTRAINT retrieval_runs_reranker_version_check
    CHECK (reranker_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$') NOT VALID,
ADD CONSTRAINT retrieval_runs_embedding_metadata_check CHECK (
    (
        retrieval_strategy = 'LEXICAL'
        AND retrieval_policy_version = 1
        AND embedding_model_version IS NULL
        AND embedding_dimensions IS NULL
        AND query_embedding_hash IS NULL
        AND embedding_failure_code IS NULL
        AND semantic_candidate_count = 0
        AND fusion_version IS NULL
    ) OR (
        retrieval_strategy = 'HYBRID'
        AND retrieval_policy_version > 1
        AND embedding_model_version IS NOT NULL
        AND embedding_dimensions = 96
        AND query_embedding_hash IS NOT NULL
        AND embedding_failure_code IS NULL
        AND fusion_version IS NOT NULL
    ) OR (
        retrieval_strategy = 'LEXICAL_FALLBACK'
        AND retrieval_policy_version > 1
        AND embedding_model_version IS NOT NULL
        AND embedding_dimensions = 96
        AND embedding_failure_code IS NOT NULL
        AND semantic_candidate_count = 0
        AND fusion_version IS NULL
    )
) NOT VALID,
ADD CONSTRAINT retrieval_runs_version_identity_check CHECK (
    (
        retrieval_policy_version = 1
        AND retrieval_strategy = 'LEXICAL'
        AND pipeline_version = 'phase1-knowledge-pipeline-v1'
        AND embedding_model_version IS NULL
        AND embedding_dimensions IS NULL
        AND fusion_version IS NULL
        AND reranker_version = 'phase1-approved-lexical-reranker-v1'
    ) OR (
        retrieval_policy_version = 2
        AND pipeline_version = 'phase9-hybrid-retrieval-v2'
        AND embedding_model_version = 'durbash-local-hash-embedding-v1'
        AND embedding_dimensions = 96
        AND (
            (
                retrieval_strategy = 'HYBRID'
                AND fusion_version = 'rrf-k60-v1'
                AND reranker_version = 'phase9-evidence-reranker-v1'
            ) OR (
                retrieval_strategy = 'LEXICAL_FALLBACK'
                AND fusion_version IS NULL
                AND reranker_version =
                    'phase1-approved-lexical-reranker-v1'
            )
        )
    )
) NOT VALID;

ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_policy_version_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_strategy_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_pipeline_version_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_embedding_model_version_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_embedding_dimensions_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_query_embedding_hash_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_embedding_failure_code_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_minimum_score_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_minimum_score_policy_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_candidate_counts_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_fusion_version_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_reranker_version_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_embedding_metadata_check;
ALTER TABLE knowledge.retrieval_runs
VALIDATE CONSTRAINT retrieval_runs_version_identity_check;

COMMENT ON COLUMN knowledge.retrieval_runs.retrieval_policy_version IS
    'Retrieval policy used for this decision; version 1 is lexical and version 2 is Phase 9 hybrid/fallback.';
COMMENT ON COLUMN knowledge.retrieval_runs.retrieval_strategy IS
    'Actual execution strategy, including explicit fail-safe lexical fallback.';
COMMENT ON COLUMN knowledge.retrieval_runs.pipeline_version IS
    'Versioned end-to-end retrieval pipeline identity.';
COMMENT ON COLUMN knowledge.retrieval_runs.query_embedding_hash IS
    'SHA-256 of the canonical query embedding bytes; the raw vector is intentionally not retained.';
COMMENT ON COLUMN knowledge.retrieval_runs.embedding_failure_code IS
    'Bounded degradation reason when policy-enabled hybrid retrieval falls back to lexical retrieval.';
COMMENT ON COLUMN knowledge.retrieval_runs.minimum_score IS
    'Caller-provided nonnegative evidence threshold used for selection; null is retained only for historical policy-1 evidence.';

ALTER TABLE knowledge.retrieval_candidates
ADD COLUMN lexical_rank integer,
ADD COLUMN lexical_score numeric,
ADD COLUMN semantic_rank integer,
ADD COLUMN semantic_score numeric,
ADD COLUMN fusion_score numeric;

UPDATE knowledge.retrieval_candidates
SET lexical_rank = rank,
    lexical_score = score,
    fusion_score = 0
WHERE lexical_rank IS NULL
   OR lexical_score IS NULL
   OR fusion_score IS NULL;

ALTER TABLE knowledge.retrieval_candidates
ALTER COLUMN fusion_score SET DEFAULT 0,
ALTER COLUMN fusion_score SET NOT NULL,
ADD CONSTRAINT retrieval_candidates_lexical_signal_check CHECK (
    (lexical_rank IS NULL) = (lexical_score IS NULL)
    AND (lexical_rank IS NULL OR lexical_rank > 0)
) NOT VALID,
ADD CONSTRAINT retrieval_candidates_semantic_signal_check CHECK (
    (semantic_rank IS NULL) = (semantic_score IS NULL)
    AND (semantic_rank IS NULL OR semantic_rank > 0)
) NOT VALID,
ADD CONSTRAINT retrieval_candidates_channel_signal_check CHECK (
    lexical_rank IS NOT NULL OR semantic_rank IS NOT NULL
) NOT VALID,
ADD CONSTRAINT retrieval_candidates_fusion_score_check CHECK (
    fusion_score >= 0
) NOT VALID;

ALTER TABLE knowledge.retrieval_candidates
VALIDATE CONSTRAINT retrieval_candidates_lexical_signal_check;
ALTER TABLE knowledge.retrieval_candidates
VALIDATE CONSTRAINT retrieval_candidates_semantic_signal_check;
ALTER TABLE knowledge.retrieval_candidates
VALIDATE CONSTRAINT retrieval_candidates_channel_signal_check;
ALTER TABLE knowledge.retrieval_candidates
VALIDATE CONSTRAINT retrieval_candidates_fusion_score_check;

-- Phase 9 writes retrieval runs in their terminal form. The worker no longer
-- needs the Phase 1 lifecycle UPDATE grant, so completed retrieval evidence is
-- append-only for every runtime role.
REVOKE UPDATE ON knowledge.retrieval_runs FROM durbash_worker;

COMMENT ON COLUMN knowledge.retrieval_candidates.lexical_rank IS
    'One-based rank in the lexical candidate lane, or null when absent.';
COMMENT ON COLUMN knowledge.retrieval_candidates.semantic_rank IS
    'One-based rank in the exact cosine-similarity lane, or null when absent.';
COMMENT ON COLUMN knowledge.retrieval_candidates.fusion_score IS
    'Nonnegative deterministic fusion score before the evidence reranker.';
