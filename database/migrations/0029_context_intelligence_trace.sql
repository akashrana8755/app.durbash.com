-- Migration 0029: durable Phase 2 context planning, ranking, and conflict trace.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE context_engine.context_builds
ADD COLUMN execution_path text NOT NULL DEFAULT 'DEEP'
    CHECK (execution_path IN ('FAST', 'DEEP')),
ADD COLUMN planner_version text NOT NULL DEFAULT 'phase1-static-v1'
    CHECK (planner_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'),
ADD COLUMN plan_trace jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(plan_trace) = 'object')
    CHECK (pg_catalog.octet_length(plan_trace::text) <= 65536),
ADD COLUMN resolution_trace jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(resolution_trace) = 'object')
    CHECK (pg_catalog.octet_length(resolution_trace::text) <= 65536),
ADD COLUMN conflict_trace jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(conflict_trace) = 'object')
    CHECK (pg_catalog.octet_length(conflict_trace::text) <= 65536),
ADD COLUMN degradations jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(degradations) = 'array')
    CHECK (pg_catalog.octet_length(degradations::text) <= 32768),
ADD COLUMN source_usage jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(source_usage) = 'object')
    CHECK (pg_catalog.octet_length(source_usage::text) <= 16384),
ADD COLUMN token_estimator_version text NOT NULL DEFAULT 'approximate-chars-v1'
    CHECK (token_estimator_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$');

COMMENT ON COLUMN context_engine.context_builds.execution_path IS
    'Deterministic FAST or DEEP planner route selected for this build.';
COMMENT ON COLUMN context_engine.context_builds.planner_version IS
    'Version of the planner policy that produced the structured trace.';
COMMENT ON COLUMN context_engine.context_builds.plan_trace IS
    'Bounded structured routing trace; raw hidden reasoning is forbidden.';
COMMENT ON COLUMN context_engine.context_builds.resolution_trace IS
    'Bounded reference-resolution and query-rewrite decision trace.';
COMMENT ON COLUMN context_engine.context_builds.conflict_trace IS
    'Bounded conflict groups and deterministic resolution outcomes.';
COMMENT ON COLUMN context_engine.context_builds.degradations IS
    'Explicit source or planning degradation codes observed during the build.';
COMMENT ON COLUMN context_engine.context_builds.source_usage IS
    'Per-source token usage for the completed context package.';
COMMENT ON COLUMN context_engine.context_builds.token_estimator_version IS
    'Version of the deterministic token estimator used for budgeting.';

ALTER TABLE context_engine.context_items
ADD COLUMN utility_score numeric(7,6) NOT NULL DEFAULT 0
    CHECK (utility_score >= 0 AND utility_score <= 1),
ADD COLUMN ranking_signals jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(ranking_signals) = 'object')
    CHECK (pg_catalog.octet_length(ranking_signals::text) <= 32768),
ADD COLUMN dedupe_key text
    CHECK (
        dedupe_key IS NULL OR (
            pg_catalog.btrim(dedupe_key) <> ''
            AND pg_catalog.octet_length(dedupe_key) <= 1024
        )
    ),
ADD COLUMN fact_key text
    CHECK (
        fact_key IS NULL OR (
            pg_catalog.btrim(fact_key) <> ''
            AND pg_catalog.octet_length(fact_key) <= 1024
        )
    ),
ADD COLUMN fact_value_hash text
    CHECK (fact_value_hash IS NULL OR fact_value_hash ~ '^[0-9a-f]{64}$'),
ADD COLUMN supporting_provenance jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(supporting_provenance) = 'array')
    CHECK (pg_catalog.octet_length(supporting_provenance::text) <= 65536),
ADD COLUMN conflict_keys text[] NOT NULL DEFAULT ARRAY[]::text[]
    CHECK (pg_catalog.cardinality(conflict_keys) <= 100)
    CHECK (pg_catalog.array_position(conflict_keys, NULL) IS NULL);

COMMENT ON COLUMN context_engine.context_items.utility_score IS
    'Normalized deterministic selection score in the inclusive range zero to one.';
COMMENT ON COLUMN context_engine.context_items.ranking_signals IS
    'Bounded normalized inputs used to derive the utility score.';
COMMENT ON COLUMN context_engine.context_items.dedupe_key IS
    'Optional stable equivalence key used for deterministic deduplication.';
COMMENT ON COLUMN context_engine.context_items.fact_key IS
    'Optional normalized fact identity used for conflict grouping.';
COMMENT ON COLUMN context_engine.context_items.fact_value_hash IS
    'Optional SHA-256 hash of the normalized fact value; raw values are not traced.';
COMMENT ON COLUMN context_engine.context_items.supporting_provenance IS
    'Bounded additional evidence provenance supporting a merged context item.';
COMMENT ON COLUMN context_engine.context_items.conflict_keys IS
    'Stable conflict-group keys associated with this candidate.';
