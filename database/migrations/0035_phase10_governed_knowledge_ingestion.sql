-- Migration 0035: governed asynchronous Knowledge ingestion.
--
-- Raw artifacts are admitted atomically with a durable job, processed outside
-- a database transaction, and published only through a lease-fenced function.
-- A document version is never visible to retrieval until its normalized text,
-- chunks, and exact-model embeddings have committed together.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

-- Source governance is first-class. The audience label is descriptive; agent
-- access is still authorized by the existing knowledge-base assignment.
ALTER TABLE knowledge.sources
    DROP CONSTRAINT sources_source_type_check,
    ADD CONSTRAINT sources_source_type_check
        CHECK (source_type IN ('TEXT', 'MARKDOWN', 'PDF', 'MANUAL_FAQ'))
        NOT VALID,
    ADD COLUMN authority text,
    ADD COLUMN audience text[] NOT NULL
        DEFAULT ARRAY['ASSIGNED_KNOWLEDGE_BASE']::text[],
    ADD COLUMN effective_from timestamp with time zone,
    ADD COLUMN effective_until timestamp with time zone,
    ADD COLUMN current_document_version_id uuid,
    ADD COLUMN corpus_generation bigint NOT NULL DEFAULT 0;

UPDATE knowledge.sources
SET authority = CASE
        WHEN metadata ->> 'authority' = 'approved-policy' THEN 'APPROVED'
        ELSE 'INTERNAL_REFERENCE'
    END;

ALTER TABLE knowledge.sources
    ALTER COLUMN authority SET DEFAULT 'INTERNAL_REFERENCE',
    ALTER COLUMN authority SET NOT NULL,
    ADD CONSTRAINT sources_title_size_check CHECK (
        pg_catalog.length(title) BETWEEN 1 AND 256
        AND pg_catalog.octet_length(title) <= 1024
    ) NOT VALID,
    ADD CONSTRAINT sources_authority_check CHECK (
        authority IN ('APPROVED', 'INTERNAL_REFERENCE')
    ) NOT VALID,
    ADD CONSTRAINT sources_audience_check CHECK (
        pg_catalog.cardinality(audience) BETWEEN 1 AND 16
        AND pg_catalog.array_position(audience, NULL) IS NULL
        AND pg_catalog.array_position(audience, '') IS NULL
        AND pg_catalog.octet_length(
            pg_catalog.array_to_string(audience, ',')
        ) <= 1024
        AND pg_catalog.array_to_string(audience, ',')
            ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(,[A-Za-z0-9][A-Za-z0-9._:-]{0,63})*$'
    ) NOT VALID,
    ADD CONSTRAINT sources_effective_window_check CHECK (
        effective_until IS NULL
        OR effective_from IS NULL
        OR effective_until > effective_from
    ) NOT VALID,
    ADD CONSTRAINT sources_corpus_generation_check CHECK (
        corpus_generation >= 0
    ) NOT VALID;

ALTER TABLE knowledge.sources VALIDATE CONSTRAINT sources_source_type_check;
ALTER TABLE knowledge.sources VALIDATE CONSTRAINT sources_title_size_check;
ALTER TABLE knowledge.sources VALIDATE CONSTRAINT sources_authority_check;
ALTER TABLE knowledge.sources VALIDATE CONSTRAINT sources_audience_check;
ALTER TABLE knowledge.sources VALIDATE CONSTRAINT sources_effective_window_check;
ALTER TABLE knowledge.sources VALIDATE CONSTRAINT sources_corpus_generation_check;

-- Existing content was synchronously seeded and has no retained raw artifact.
-- Preserve that provenance explicitly while allowing Phase 10 DRAFT and
-- PROCESSING rows to contain no extracted text.
ALTER TABLE knowledge.document_versions
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN artifact_id uuid,
    ADD COLUMN processing_pipeline_version text,
    ADD COLUMN normalizer_version text,
    ADD COLUMN chunker_version text,
    ADD COLUMN embedding_model_version text,
    ADD COLUMN embedding_dimensions integer,
    ADD COLUMN processed_content_hash text,
    ADD COLUMN instruction_like_pattern_count integer NOT NULL DEFAULT 0,
    ADD COLUMN submitted_by_principal_id uuid,
    ADD COLUMN processing_started_at timestamp with time zone,
    ADD COLUMN processing_completed_at timestamp with time zone;

UPDATE knowledge.document_versions
SET processing_pipeline_version = 'phase1-manual-ingestion-v1',
    normalizer_version = 'phase1-manual-normalizer-v1',
    chunker_version = 'phase1-manual-chunker-v1',
    embedding_model_version = CASE
        WHEN lifecycle_status IN ('READY', 'ARCHIVED')
            THEN 'durbash-local-hash-embedding-v1'
        ELSE NULL
    END,
    embedding_dimensions = CASE
        WHEN lifecycle_status IN ('READY', 'ARCHIVED') THEN 96
        ELSE NULL
    END,
    processed_content_hash = CASE
        WHEN content IS NOT NULL THEN pg_catalog.encode(
            public.digest(pg_catalog.to_json(content)::text, 'sha256'),
            'hex'
        )
        ELSE NULL
    END,
    processing_started_at = created_at,
    processing_completed_at = CASE
        WHEN lifecycle_status IN ('READY', 'ARCHIVED', 'FAILED')
            THEN COALESCE(ready_at, updated_at)
        ELSE NULL
    END;

ALTER TABLE knowledge.document_versions
    ALTER COLUMN processing_pipeline_version
        SET DEFAULT 'phase1-manual-ingestion-v1',
    ALTER COLUMN processing_pipeline_version SET NOT NULL,
    DROP CONSTRAINT document_versions_check,
    ADD CONSTRAINT document_versions_ready_at_check CHECK (
        (lifecycle_status = 'READY' AND ready_at IS NOT NULL)
        OR (lifecycle_status IN ('DRAFT', 'PROCESSING', 'FAILED')
            AND ready_at IS NULL)
        OR lifecycle_status = 'ARCHIVED'
    ) NOT VALID,
    ADD CONSTRAINT document_versions_content_lifecycle_check CHECK (
        lifecycle_status NOT IN ('READY', 'ARCHIVED')
        OR (content IS NOT NULL AND pg_catalog.btrim(content) <> '')
    ) NOT VALID,
    ADD CONSTRAINT document_versions_pipeline_version_check CHECK (
        processing_pipeline_version
            ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
    ) NOT VALID,
    ADD CONSTRAINT document_versions_component_versions_check CHECK (
        (normalizer_version IS NULL OR normalizer_version
            ~ '^[a-z0-9][a-z0-9._-]{0,127}$')
        AND (chunker_version IS NULL OR chunker_version
            ~ '^[a-z0-9][a-z0-9._-]{0,127}$')
        AND (embedding_model_version IS NULL OR embedding_model_version
            ~ '^[a-z0-9][a-z0-9._-]{0,127}$')
    ) NOT VALID,
    ADD CONSTRAINT document_versions_embedding_dimensions_check CHECK (
        embedding_dimensions IS NULL OR embedding_dimensions = 96
    ) NOT VALID,
    ADD CONSTRAINT document_versions_processed_hash_check CHECK (
        processed_content_hash IS NULL
        OR processed_content_hash ~ '^[0-9a-f]{64}$'
    ) NOT VALID,
    ADD CONSTRAINT document_versions_instruction_count_check CHECK (
        instruction_like_pattern_count BETWEEN 0 AND 1000000
    ) NOT VALID,
    ADD CONSTRAINT document_versions_processing_times_check CHECK (
        processing_completed_at IS NULL
        OR processing_started_at IS NULL
        OR processing_completed_at >= processing_started_at
    ) NOT VALID,
    ADD CONSTRAINT document_versions_phase10_publication_check CHECK (
        processing_pipeline_version <> 'phase10-governed-ingestion-v1'
        OR (
            artifact_id IS NOT NULL
            AND submitted_by_principal_id IS NOT NULL
            AND (
                lifecycle_status NOT IN ('READY', 'ARCHIVED')
                OR (
                    content IS NOT NULL
                    AND normalizer_version IS NOT NULL
                    AND chunker_version IS NOT NULL
                    AND embedding_model_version =
                        'durbash-local-hash-embedding-v1'
                    AND embedding_dimensions = 96
                    AND processed_content_hash IS NOT NULL
                    AND processing_completed_at IS NOT NULL
                )
            )
        )
    ) NOT VALID,
    ADD CONSTRAINT document_versions_submitted_by_fkey
        FOREIGN KEY (submitted_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE RESTRICT;

ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_ready_at_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_content_lifecycle_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_pipeline_version_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_component_versions_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_embedding_dimensions_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_processed_hash_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_instruction_count_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_processing_times_check;
ALTER TABLE knowledge.document_versions
    VALIDATE CONSTRAINT document_versions_phase10_publication_check;

ALTER TABLE knowledge.chunks
    ADD COLUMN content_hash text;

UPDATE knowledge.chunks
SET content_hash = pg_catalog.encode(
    public.digest(pg_catalog.to_json(content)::text, 'sha256'),
    'hex'
);

ALTER TABLE knowledge.chunks
    ALTER COLUMN content_hash SET NOT NULL,
    ADD CONSTRAINT chunks_content_hash_check CHECK (
        content_hash ~ '^[0-9a-f]{64}$'
    ) NOT VALID;

ALTER TABLE knowledge.chunks VALIDATE CONSTRAINT chunks_content_hash_check;

CREATE FUNCTION knowledge.enforce_chunk_content_hash()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_expected_hash text;
BEGIN
    IF TG_OP = 'UPDATE'
       AND (
            NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
            OR NEW.chunk_id IS DISTINCT FROM OLD.chunk_id
            OR NEW.knowledge_base_id IS DISTINCT FROM OLD.knowledge_base_id
            OR NEW.source_id IS DISTINCT FROM OLD.source_id
            OR NEW.document_version_id IS DISTINCT FROM
                OLD.document_version_id
            OR NEW.ordinal IS DISTINCT FROM OLD.ordinal
            OR NEW.content IS DISTINCT FROM OLD.content
            OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
            OR NEW.token_count IS DISTINCT FROM OLD.token_count
            OR NEW.created_at IS DISTINCT FROM OLD.created_at
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'knowledge chunk identity and content are immutable';
    END IF;

    v_expected_hash := pg_catalog.encode(
        public.digest(pg_catalog.to_json(NEW.content)::text, 'sha256'),
        'hex'
    );

    IF NEW.content_hash IS NULL THEN
        NEW.content_hash := v_expected_hash;
    ELSIF NEW.content_hash IS DISTINCT FROM v_expected_hash THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            MESSAGE = 'knowledge chunk content hash does not match content';
    END IF;

    RETURN NEW;
END
$function$;

CREATE TRIGGER chunks_enforce_content_hash
BEFORE INSERT OR UPDATE ON knowledge.chunks
FOR EACH ROW EXECUTE FUNCTION knowledge.enforce_chunk_content_hash();

CREATE TABLE knowledge.source_artifacts (
    workspace_id uuid NOT NULL,
    artifact_id uuid NOT NULL DEFAULT uuidv7(),
    knowledge_base_id uuid NOT NULL,
    source_id uuid NOT NULL,
    media_type text NOT NULL CHECK (
        media_type IN (
            'text/plain',
            'text/markdown',
            'application/pdf',
            'application/json'
        )
    ),
    content bytea NOT NULL CHECK (
        pg_catalog.octet_length(content) BETWEEN 1 AND 524288
    ),
    content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        pg_catalog.jsonb_typeof(metadata) = 'object'
        AND pg_catalog.octet_length(metadata::text) <= 8192
    ),
    byte_length integer GENERATED ALWAYS AS (
        pg_catalog.octet_length(content)
    ) STORED,
    created_by_principal_id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, artifact_id),
    UNIQUE (workspace_id, knowledge_base_id, source_id, artifact_id),
    FOREIGN KEY (workspace_id, knowledge_base_id, source_id)
        REFERENCES knowledge.sources (
            workspace_id,
            knowledge_base_id,
            source_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE RESTRICT
);

COMMENT ON TABLE knowledge.source_artifacts IS
    '@tenant Immutable, bounded raw ingestion artifacts; inaccessible to runtime roles except through fenced functions.';
COMMENT ON COLUMN knowledge.source_artifacts.content IS
    'Untrusted source bytes. Raw bytes are forbidden from job payloads, events, traces, and logs.';

ALTER TABLE knowledge.document_versions
    ADD CONSTRAINT document_versions_artifact_fkey
        FOREIGN KEY (
            workspace_id,
            knowledge_base_id,
            source_id,
            artifact_id
        ) REFERENCES knowledge.source_artifacts (
            workspace_id,
            knowledge_base_id,
            source_id,
            artifact_id
        ) ON DELETE RESTRICT;

-- Select one explicit current version for legacy sources before making the
-- pointer authoritative. Older simultaneously-READY rows become ARCHIVED.
WITH ranked_ready AS (
    SELECT version.workspace_id,
           version.source_id,
           version.document_version_id,
           pg_catalog.row_number() OVER (
               PARTITION BY version.workspace_id, version.source_id
               ORDER BY version.version DESC, version.document_version_id DESC
           ) AS version_rank
    FROM knowledge.document_versions AS version
    WHERE version.lifecycle_status = 'READY'
)
UPDATE knowledge.document_versions AS version
SET lifecycle_status = 'ARCHIVED'
FROM ranked_ready AS ranked
WHERE ranked.workspace_id = version.workspace_id
  AND ranked.document_version_id = version.document_version_id
  AND ranked.version_rank > 1;

WITH current_versions AS (
    SELECT DISTINCT ON (version.workspace_id, version.source_id)
           version.workspace_id,
           version.source_id,
           version.document_version_id
    FROM knowledge.document_versions AS version
    WHERE version.lifecycle_status = 'READY'
    ORDER BY version.workspace_id,
             version.source_id,
             version.version DESC,
             version.document_version_id DESC
)
UPDATE knowledge.sources AS source
SET current_document_version_id = current_version.document_version_id,
    corpus_generation = 1
FROM current_versions AS current_version
WHERE current_version.workspace_id = source.workspace_id
  AND current_version.source_id = source.source_id;

ALTER TABLE knowledge.sources
    ADD CONSTRAINT sources_current_document_version_fkey
        FOREIGN KEY (
            workspace_id,
            knowledge_base_id,
            source_id,
            current_document_version_id
        ) REFERENCES knowledge.document_versions (
            workspace_id,
            knowledge_base_id,
            source_id,
            document_version_id
        ) ON DELETE RESTRICT,
    ADD CONSTRAINT sources_current_generation_check CHECK (
        (current_document_version_id IS NULL AND corpus_generation = 0)
        OR (current_document_version_id IS NOT NULL AND corpus_generation > 0)
    ) NOT VALID;

ALTER TABLE knowledge.sources
    VALIDATE CONSTRAINT sources_current_generation_check;

CREATE TABLE knowledge.ingestion_runs (
    workspace_id uuid NOT NULL,
    ingestion_run_id uuid NOT NULL DEFAULT uuidv7(),
    knowledge_base_id uuid NOT NULL,
    source_id uuid NOT NULL,
    document_version_id uuid NOT NULL,
    artifact_id uuid NOT NULL,
    job_id uuid NOT NULL,
    artifact_content_hash text NOT NULL
        CHECK (artifact_content_hash ~ '^[0-9a-f]{64}$'),
    pipeline_version text NOT NULL CHECK (
        pipeline_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
    ),
    status text NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'PROCESSING', 'READY', 'FAILED')),
    attempt_count integer NOT NULL DEFAULT 0
        CHECK (attempt_count BETWEEN 0 AND 100),
    chunk_count integer NOT NULL DEFAULT 0
        CHECK (chunk_count BETWEEN 0 AND 512),
    instruction_like_pattern_count integer NOT NULL DEFAULT 0
        CHECK (instruction_like_pattern_count BETWEEN 0 AND 1000000),
    corpus_generation bigint CHECK (corpus_generation > 0),
    failure_code text CHECK (
        failure_code IS NULL
        OR failure_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
    ),
    failure_detail jsonb CHECK (
        failure_detail IS NULL
        OR (
            pg_catalog.jsonb_typeof(failure_detail) = 'object'
            AND pg_catalog.octet_length(failure_detail::text) <= 8192
        )
    ),
    submitted_by_principal_id uuid NOT NULL,
    trace_id text NOT NULL CHECK (
        pg_catalog.length(trace_id) BETWEEN 1 AND 128
        AND trace_id !~ '[[:cntrl:]]'
    ),
    submitted_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, ingestion_run_id),
    UNIQUE (workspace_id, job_id),
    CONSTRAINT ingestion_runs_replay_identity_unique UNIQUE (
        workspace_id,
        source_id,
        artifact_content_hash,
        pipeline_version
    ),
    FOREIGN KEY (
        workspace_id,
        knowledge_base_id,
        source_id,
        document_version_id
    ) REFERENCES knowledge.document_versions (
        workspace_id,
        knowledge_base_id,
        source_id,
        document_version_id
    ) ON DELETE RESTRICT,
    FOREIGN KEY (
        workspace_id,
        knowledge_base_id,
        source_id,
        artifact_id
    ) REFERENCES knowledge.source_artifacts (
        workspace_id,
        knowledge_base_id,
        source_id,
        artifact_id
    ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, job_id)
        REFERENCES infra.jobs (workspace_id, job_id) ON DELETE RESTRICT,
    FOREIGN KEY (submitted_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE RESTRICT,
    CONSTRAINT ingestion_runs_lifecycle_times_check CHECK (
        (status = 'QUEUED' AND started_at IS NULL AND completed_at IS NULL)
        OR (
            status = 'PROCESSING'
            AND started_at IS NOT NULL
            AND completed_at IS NULL
        )
        OR (
            status = 'READY'
            AND started_at IS NOT NULL
            AND completed_at IS NOT NULL
        )
        OR (status = 'FAILED' AND completed_at IS NOT NULL)
    ),
    CHECK (completed_at IS NULL OR started_at IS NULL OR completed_at >= started_at),
    CHECK (
        (status = 'READY') =
        (chunk_count > 0 AND corpus_generation IS NOT NULL)
    ),
    CONSTRAINT ingestion_runs_failure_evidence_check CHECK (
        (status = 'FAILED') = (failure_code IS NOT NULL)
        AND (failure_code IS NULL) = (failure_detail IS NULL)
    )
);

COMMENT ON TABLE knowledge.ingestion_runs IS
    '@tenant Durable, idempotent ingestion lifecycle and bounded diagnostic trace.';
COMMENT ON CONSTRAINT ingestion_runs_replay_identity_unique
    ON knowledge.ingestion_runs IS
    'Canonical replay identity: source_id + raw artifact SHA-256 + processing pipeline version.';

CREATE INDEX ingestion_runs_source_timeline_idx
ON knowledge.ingestion_runs (
    workspace_id,
    source_id,
    submitted_at DESC,
    ingestion_run_id
);

CREATE INDEX ingestion_runs_status_idx
ON knowledge.ingestion_runs (
    workspace_id,
    status,
    submitted_at,
    ingestion_run_id
)
WHERE status IN ('QUEUED', 'PROCESSING');

CREATE TRIGGER ingestion_runs_touch_updated_at
BEFORE UPDATE ON knowledge.ingestion_runs
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.ingestion_events (
    workspace_id uuid NOT NULL,
    ingestion_event_id uuid NOT NULL DEFAULT uuidv7(),
    ingestion_run_id uuid NOT NULL,
    event_number integer NOT NULL CHECK (event_number > 0),
    event_type text NOT NULL CHECK (
        event_type IN (
            'INGESTION_QUEUED',
            'INGESTION_PROCESSING',
            'INGESTION_RETRY_SCHEDULED',
            'INGESTION_READY',
            'INGESTION_FAILED',
            'INGESTION_JOB_DEAD_LETTERED'
        )
    ),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        pg_catalog.jsonb_typeof(payload) = 'object'
        AND pg_catalog.octet_length(payload::text) <= 8192
    ),
    occurred_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, ingestion_event_id),
    UNIQUE (workspace_id, ingestion_run_id, event_number),
    FOREIGN KEY (workspace_id, ingestion_run_id)
        REFERENCES knowledge.ingestion_runs (
            workspace_id,
            ingestion_run_id
        ) ON DELETE RESTRICT
);

COMMENT ON TABLE knowledge.ingestion_events IS
    '@tenant Append-only ingestion lifecycle evidence; payloads never contain source bytes or extracted content.';

CREATE INDEX ingestion_events_run_idx
ON knowledge.ingestion_events (
    workspace_id,
    ingestion_run_id,
    event_number
);

-- The first-class current pointer is now the only retrievable version. Legacy
-- code remains compatible while Phase 10 callers switch from max(version).
CREATE INDEX sources_current_document_version_idx
ON knowledge.sources (
    workspace_id,
    knowledge_base_id,
    current_document_version_id
)
WHERE status = 'ACTIVE' AND current_document_version_id IS NOT NULL;

-- Runtime roles get tenant policies on every table even when direct ACLs are
-- intentionally empty. This preserves a second line of defense for future
-- reviewed grants and for SECURITY DEFINER function mistakes.
DO $policies$
DECLARE
    v_relation text;
    v_policy_prefix text;
BEGIN
    FOREACH v_relation IN ARRAY ARRAY[
        'knowledge.source_artifacts',
        'knowledge.ingestion_runs',
        'knowledge.ingestion_events'
    ]
    LOOP
        v_policy_prefix := pg_catalog.replace(v_relation, '.', '_');
        EXECUTE pg_catalog.format(
            'ALTER TABLE %s ENABLE ROW LEVEL SECURITY',
            v_relation
        );
        EXECUTE pg_catalog.format(
            'ALTER TABLE %s FORCE ROW LEVEL SECURITY',
            v_relation
        );
        EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR ALL TO durbash_owner USING (true) WITH CHECK (true)',
            v_policy_prefix || '_owner_maintenance',
            v_relation
        );
        EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR ALL TO durbash_app, durbash_worker '
            || 'USING (workspace_id = platform.current_workspace_id()) '
            || 'WITH CHECK (workspace_id = platform.current_workspace_id())',
            v_policy_prefix || '_tenant_access',
            v_relation
        );
    END LOOP;
END
$policies$;

-- Raw artifacts are immutable even for accidental owner-side maintenance.
-- Deletes remain owner-only so tenant-erasure workflows are not blocked.
CREATE FUNCTION knowledge.reject_artifact_update()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'knowledge source artifacts are immutable';
END
$function$;

CREATE TRIGGER source_artifacts_reject_update
BEFORE UPDATE ON knowledge.source_artifacts
FOR EACH ROW EXECUTE FUNCTION knowledge.reject_artifact_update();

CREATE FUNCTION knowledge.enforce_source_governance_immutability()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.source_id IS DISTINCT FROM OLD.source_id
       OR NEW.knowledge_base_id IS DISTINCT FROM OLD.knowledge_base_id
       OR NEW.source_type IS DISTINCT FROM OLD.source_type
       OR NEW.title IS DISTINCT FROM OLD.title
       OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity
       OR NEW.authority IS DISTINCT FROM OLD.authority
       OR NEW.audience IS DISTINCT FROM OLD.audience
       OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
       OR NEW.effective_until IS DISTINCT FROM OLD.effective_until
       OR NEW.metadata IS DISTINCT FROM OLD.metadata
       OR NEW.created_by_principal_id IS DISTINCT FROM OLD.created_by_principal_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'knowledge source identity and governance are immutable';
    END IF;

    RETURN NEW;
END
$function$;

CREATE TRIGGER sources_enforce_governance_immutability
BEFORE UPDATE ON knowledge.sources
FOR EACH ROW EXECUTE FUNCTION knowledge.enforce_source_governance_immutability();

CREATE FUNCTION knowledge.enforce_document_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.document_version_id IS DISTINCT FROM OLD.document_version_id
       OR NEW.knowledge_base_id IS DISTINCT FROM OLD.knowledge_base_id
       OR NEW.source_id IS DISTINCT FROM OLD.source_id
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
       OR NEW.parser_version IS DISTINCT FROM OLD.parser_version
       OR NEW.artifact_id IS DISTINCT FROM OLD.artifact_id
       OR NEW.processing_pipeline_version IS DISTINCT FROM
            OLD.processing_pipeline_version
       OR NEW.submitted_by_principal_id IS DISTINCT FROM
            OLD.submitted_by_principal_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'knowledge document version identity is immutable';
    END IF;

    IF OLD.lifecycle_status = 'READY' THEN
        IF NEW.lifecycle_status <> 'ARCHIVED'
           OR (pg_catalog.to_jsonb(NEW)
                   - 'lifecycle_status' - 'updated_at') IS DISTINCT FROM
              (pg_catalog.to_jsonb(OLD)
                   - 'lifecycle_status' - 'updated_at') THEN
            RAISE EXCEPTION USING
                ERRCODE = '55000',
                MESSAGE = 'ready knowledge document versions are immutable';
        END IF;
    ELSIF OLD.lifecycle_status IN ('ARCHIVED', 'FAILED') THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'terminal knowledge document versions are immutable';
    END IF;

    RETURN NEW;
END
$function$;

CREATE TRIGGER document_versions_enforce_immutability
BEFORE UPDATE ON knowledge.document_versions
FOR EACH ROW EXECUTE FUNCTION knowledge.enforce_document_version_immutability();

CREATE FUNCTION knowledge.reject_ingestion_event_update()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'knowledge ingestion events are append-only';
END
$function$;

CREATE TRIGGER ingestion_events_reject_update
BEFORE UPDATE ON knowledge.ingestion_events
FOR EACH ROW EXECUTE FUNCTION knowledge.reject_ingestion_event_update();

-- Admission is the only application-write capability for Knowledge. The
-- caller chooses a stable source UUID so a retried create and an append use
-- the same source/content/pipeline replay identity.
CREATE FUNCTION knowledge.admit_ingestion(
    p_workspace_id uuid,
    p_knowledge_base_id uuid,
    p_source_id uuid,
    p_source_type text,
    p_title text,
    p_sensitivity text,
    p_authority text,
    p_audience text[],
    p_effective_from timestamp with time zone,
    p_effective_until timestamp with time zone,
    p_source_metadata jsonb,
    p_artifact_metadata jsonb,
    p_media_type text,
    p_artifact_content bytea,
    p_artifact_content_hash text,
    p_pipeline_version text,
    p_job_max_attempts integer,
    p_outbox_max_attempts integer,
    p_trace_id text
)
RETURNS TABLE (
    ingestion_run_id uuid,
    source_id uuid,
    document_version_id uuid,
    artifact_id uuid,
    job_id uuid,
    ingestion_status text,
    replayed boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_principal_id uuid := platform.current_principal_id();
    v_ingestion_run_id uuid := uuidv7();
    v_document_version_id uuid := uuidv7();
    v_artifact_id uuid := uuidv7();
    v_job_id uuid := uuidv7();
    v_document_ordinal integer;
    v_parser_version text;
    v_existing_source knowledge.sources%ROWTYPE;
    v_existing_run knowledge.ingestion_runs%ROWTYPE;
BEGIN
    IF p_workspace_id IS NULL
       OR p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR v_principal_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'knowledge ingestion context is not authorized';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM iam.workspace_memberships AS membership
        JOIN iam.principals AS principal
          ON principal.principal_id = membership.principal_id
        JOIN platform.workspaces AS workspace
          ON workspace.workspace_id = membership.workspace_id
        WHERE membership.workspace_id = p_workspace_id
          AND membership.principal_id = v_principal_id
          AND membership.status = 'ACTIVE'
          AND principal.status = 'ACTIVE'
          AND workspace.status = 'ACTIVE'
          AND membership.permissions @> ARRAY['knowledge:write']::text[]
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'knowledge:write permission is required';
    END IF;

    IF p_knowledge_base_id IS NULL
       OR p_source_id IS NULL
       OR NOT EXISTS (
            SELECT 1
            FROM knowledge.knowledge_bases AS knowledge_base
            WHERE knowledge_base.workspace_id = p_workspace_id
              AND knowledge_base.knowledge_base_id = p_knowledge_base_id
              AND knowledge_base.status = 'ACTIVE'
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'an active knowledge base and source ID are required';
    END IF;

    IF p_source_type IS NULL
       OR p_source_type NOT IN ('TEXT', 'MARKDOWN', 'PDF', 'MANUAL_FAQ')
       OR p_title IS NULL
       OR pg_catalog.btrim(p_title) = ''
       OR pg_catalog.length(p_title) > 256
       OR pg_catalog.octet_length(p_title) > 1024
       OR p_sensitivity IS NULL
       OR p_sensitivity NOT IN (
            'PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED'
       )
       OR p_authority IS NULL
       OR p_authority NOT IN ('APPROVED', 'INTERNAL_REFERENCE')
       OR p_audience IS NULL
       OR pg_catalog.cardinality(p_audience) NOT BETWEEN 1 AND 16
       OR pg_catalog.array_position(p_audience, NULL) IS NOT NULL
       OR pg_catalog.array_position(p_audience, '') IS NOT NULL
       OR pg_catalog.octet_length(
            pg_catalog.array_to_string(p_audience, ',')
       ) > 1024
       OR pg_catalog.array_to_string(p_audience, ',')
            !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(,[A-Za-z0-9][A-Za-z0-9._:-]{0,63})*$'
       OR (
            SELECT pg_catalog.count(*) <>
                   pg_catalog.count(DISTINCT audience_label)
            FROM pg_catalog.unnest(p_audience) AS audience_label
       )
       OR (
            p_effective_until IS NOT NULL
            AND p_effective_from IS NOT NULL
            AND p_effective_until <= p_effective_from
       )
       OR p_source_metadata IS NULL
       OR pg_catalog.jsonb_typeof(p_source_metadata) <> 'object'
       OR pg_catalog.octet_length(p_source_metadata::text) > 8192 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid knowledge source governance';
    END IF;

    IF p_artifact_metadata IS NULL
       OR pg_catalog.jsonb_typeof(p_artifact_metadata) <> 'object'
       OR pg_catalog.octet_length(p_artifact_metadata::text) > 8192
       OR (p_artifact_metadata - ARRAY['fileName']::text[]) <>
            '{}'::jsonb
       OR (
            p_artifact_metadata ? 'fileName'
            AND (
                pg_catalog.jsonb_typeof(
                    p_artifact_metadata -> 'fileName'
                ) <> 'string'
                OR pg_catalog.length(
                    p_artifact_metadata ->> 'fileName'
                ) NOT BETWEEN 1 AND 255
                OR pg_catalog.strpos(
                    p_artifact_metadata ->> 'fileName',
                    '/'
                ) > 0
                OR pg_catalog.strpos(
                    p_artifact_metadata ->> 'fileName',
                    pg_catalog.chr(92)
                ) > 0
                OR (p_artifact_metadata ->> 'fileName') ~ '[[:cntrl:]]'
            )
       )
       OR (
            p_source_type <> 'PDF'
            AND p_artifact_metadata <> '{}'::jsonb
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid bounded artifact metadata';
    END IF;

    IF p_artifact_content IS NULL
       OR pg_catalog.octet_length(p_artifact_content) NOT BETWEEN 1 AND 524288
       OR p_artifact_content_hash IS NULL
       OR p_artifact_content_hash !~ '^[0-9a-f]{64}$'
       OR p_artifact_content_hash <> pg_catalog.encode(
            public.digest(p_artifact_content, 'sha256'),
            'hex'
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid knowledge artifact or content hash';
    END IF;

    IF p_media_type IS NULL
       OR NOT (
            (p_source_type = 'TEXT' AND p_media_type = 'text/plain')
            OR (p_source_type = 'MARKDOWN'
                AND p_media_type = 'text/markdown')
            OR (p_source_type = 'PDF'
                AND p_media_type = 'application/pdf')
            OR (p_source_type = 'MANUAL_FAQ'
                AND p_media_type = 'application/json')
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'artifact media type does not match source type';
    END IF;

    IF p_pipeline_version IS DISTINCT FROM
            'phase10-governed-ingestion-v1'
       OR p_job_max_attempts IS NULL
       OR p_job_max_attempts NOT BETWEEN 1 AND 100
       OR p_outbox_max_attempts IS NULL
       OR p_outbox_max_attempts NOT BETWEEN 1 AND 100
       OR p_trace_id IS NULL
       OR pg_catalog.length(p_trace_id) NOT BETWEEN 1 AND 128
       OR p_trace_id ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid ingestion execution metadata';
    END IF;

    INSERT INTO knowledge.sources (
        workspace_id,
        source_id,
        knowledge_base_id,
        source_type,
        title,
        status,
        sensitivity,
        authority,
        audience,
        effective_from,
        effective_until,
        metadata,
        created_by_principal_id
    ) VALUES (
        p_workspace_id,
        p_source_id,
        p_knowledge_base_id,
        p_source_type,
        p_title,
        'ACTIVE',
        p_sensitivity,
        p_authority,
        p_audience,
        p_effective_from,
        p_effective_until,
        p_source_metadata,
        v_principal_id
    )
    ON CONFLICT ON CONSTRAINT sources_pkey DO NOTHING;

    SELECT source.*
      INTO v_existing_source
      FROM knowledge.sources AS source
     WHERE source.workspace_id = p_workspace_id
       AND source.source_id = p_source_id
    FOR UPDATE OF source;

    IF NOT FOUND
       OR v_existing_source.knowledge_base_id IS DISTINCT FROM
            p_knowledge_base_id
       OR v_existing_source.source_type IS DISTINCT FROM p_source_type
       OR v_existing_source.title IS DISTINCT FROM p_title
       OR v_existing_source.status <> 'ACTIVE'
       OR v_existing_source.sensitivity IS DISTINCT FROM p_sensitivity
       OR v_existing_source.authority IS DISTINCT FROM p_authority
       OR v_existing_source.audience IS DISTINCT FROM p_audience
       OR v_existing_source.effective_from IS DISTINCT FROM p_effective_from
       OR v_existing_source.effective_until IS DISTINCT FROM p_effective_until
       OR v_existing_source.metadata IS DISTINCT FROM p_source_metadata THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'source ID conflicts with immutable source governance';
    END IF;

    SELECT run.*
      INTO v_existing_run
      FROM knowledge.ingestion_runs AS run
     WHERE run.workspace_id = p_workspace_id
       AND run.source_id = p_source_id
       AND run.artifact_content_hash = p_artifact_content_hash
       AND run.pipeline_version = p_pipeline_version
    FOR UPDATE OF run;

    IF FOUND THEN
        RETURN QUERY
        SELECT v_existing_run.ingestion_run_id,
               v_existing_run.source_id,
               v_existing_run.document_version_id,
               v_existing_run.artifact_id,
               v_existing_run.job_id,
               v_existing_run.status,
               true;
        RETURN;
    END IF;

    v_document_ordinal := COALESCE(
        (
            SELECT pg_catalog.max(version.version) + 1
            FROM knowledge.document_versions AS version
            WHERE version.workspace_id = p_workspace_id
              AND version.source_id = p_source_id
        ),
        1
    );

    v_parser_version := CASE p_source_type
        WHEN 'TEXT' THEN 'phase10-text-extractor-v1'
        WHEN 'MARKDOWN' THEN 'phase10-markdown-extractor-v1'
        WHEN 'PDF' THEN 'pdfjs-6.3.289-v1'
        WHEN 'MANUAL_FAQ' THEN 'phase10-manual-faq-extractor-v1'
    END;

    INSERT INTO knowledge.source_artifacts (
        workspace_id,
        artifact_id,
        knowledge_base_id,
        source_id,
        media_type,
        content,
        content_hash,
        metadata,
        created_by_principal_id
    ) VALUES (
        p_workspace_id,
        v_artifact_id,
        p_knowledge_base_id,
        p_source_id,
        p_media_type,
        p_artifact_content,
        p_artifact_content_hash,
        p_artifact_metadata,
        v_principal_id
    );

    INSERT INTO knowledge.document_versions (
        workspace_id,
        document_version_id,
        knowledge_base_id,
        source_id,
        version,
        lifecycle_status,
        content,
        content_hash,
        parser_version,
        artifact_id,
        processing_pipeline_version,
        submitted_by_principal_id
    ) VALUES (
        p_workspace_id,
        v_document_version_id,
        p_knowledge_base_id,
        p_source_id,
        v_document_ordinal,
        'DRAFT',
        NULL,
        p_artifact_content_hash,
        v_parser_version,
        v_artifact_id,
        p_pipeline_version,
        v_principal_id
    );

    INSERT INTO infra.jobs (
        workspace_id,
        job_id,
        queue_name,
        partition_key,
        job_type,
        payload_version,
        payload,
        dedupe_key,
        max_attempts,
        timeout_seconds
    ) VALUES (
        p_workspace_id,
        v_job_id,
        'knowledge-ingestion',
        p_source_id::text,
        'knowledge.source.ingest',
        1,
        pg_catalog.jsonb_build_object(
            'ingestionId', v_ingestion_run_id::text,
            'sourceId', p_source_id::text,
            'documentVersionId', v_document_version_id::text
        ),
        'knowledge-ingestion:' || v_ingestion_run_id::text,
        p_job_max_attempts,
        30
    );

    INSERT INTO knowledge.ingestion_runs (
        workspace_id,
        ingestion_run_id,
        knowledge_base_id,
        source_id,
        document_version_id,
        artifact_id,
        job_id,
        artifact_content_hash,
        pipeline_version,
        submitted_by_principal_id,
        trace_id
    ) VALUES (
        p_workspace_id,
        v_ingestion_run_id,
        p_knowledge_base_id,
        p_source_id,
        v_document_version_id,
        v_artifact_id,
        v_job_id,
        p_artifact_content_hash,
        p_pipeline_version,
        v_principal_id,
        p_trace_id
    );

    INSERT INTO knowledge.ingestion_events (
        workspace_id,
        ingestion_run_id,
        event_number,
        event_type,
        payload
    ) VALUES (
        p_workspace_id,
        v_ingestion_run_id,
        1,
        'INGESTION_QUEUED',
        pg_catalog.jsonb_build_object(
            'sourceId', p_source_id::text,
            'documentVersionId', v_document_version_id::text,
            'artifactId', v_artifact_id::text,
            'jobId', v_job_id::text,
            'pipelineVersion', p_pipeline_version,
            'sourceType', p_source_type
        )
    );

    INSERT INTO infra.outbox_events (
        workspace_id,
        event_type,
        aggregate_type,
        aggregate_id,
        aggregate_version,
        trace_id,
        correlation_id,
        causation_id,
        payload,
        headers,
        dedupe_key,
        max_attempts
    ) VALUES (
        p_workspace_id,
        'knowledge.ingestion.queued',
        'KNOWLEDGE_INGESTION',
        v_ingestion_run_id::text,
        1,
        p_trace_id,
        p_trace_id,
        v_job_id::text,
        pg_catalog.jsonb_build_object(
            'ingestionId', v_ingestion_run_id::text,
            'sourceId', p_source_id::text,
            'documentVersionId', v_document_version_id::text,
            'artifactId', v_artifact_id::text,
            'jobId', v_job_id::text,
            'pipelineVersion', p_pipeline_version,
            'sourceType', p_source_type
        ),
        pg_catalog.jsonb_build_object('schemaVersion', 1),
        'knowledge-ingestion-queued:' || v_ingestion_run_id::text,
        p_outbox_max_attempts
    );

    RETURN QUERY
    SELECT v_ingestion_run_id,
           p_source_id,
           v_document_version_id,
           v_artifact_id,
           v_job_id,
           'QUEUED'::text,
           false;
END
$function$;

CREATE FUNCTION knowledge.begin_ingestion(
    p_workspace_id uuid,
    p_ingestion_run_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint
)
RETURNS TABLE (
    ingestion_run_id uuid,
    source_id uuid,
    document_version_id uuid,
    artifact_id uuid,
    knowledge_base_id uuid,
    source_type text,
    media_type text,
    artifact_content bytea,
    artifact_content_hash text,
    pipeline_version text,
    parser_version text,
    source_metadata jsonb,
    artifact_metadata jsonb,
    authority text,
    sensitivity text,
    audience text[],
    effective_from timestamp with time zone,
    effective_until timestamp with time zone,
    ingestion_status text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_run knowledge.ingestion_runs%ROWTYPE;
    v_event_number integer;
    v_job_attempt_count integer;
BEGIN
    IF p_workspace_id IS NULL
       OR p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_ingestion_run_id IS NULL
       OR p_job_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'knowledge ingestion worker context is not authorized';
    END IF;

    PERFORM infra.assert_job_lease(
        p_workspace_id,
        p_job_id,
        p_worker_id,
        p_lease_version
    );

    SELECT run.*
      INTO v_run
      FROM knowledge.ingestion_runs AS run
     WHERE run.workspace_id = p_workspace_id
       AND run.ingestion_run_id = p_ingestion_run_id
    FOR UPDATE OF run;

    IF NOT FOUND OR v_run.job_id IS DISTINCT FROM p_job_id THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'job does not belong to the ingestion run';
    END IF;

    SELECT job.attempt_count
      INTO v_job_attempt_count
      FROM infra.jobs AS job
     WHERE job.workspace_id = p_workspace_id
       AND job.job_id = p_job_id
       AND job.job_type = 'knowledge.source.ingest';

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'job type does not match knowledge ingestion';
    END IF;

    IF v_run.status = 'QUEUED' THEN
        UPDATE knowledge.document_versions AS version
           SET lifecycle_status = 'PROCESSING',
               processing_started_at = COALESCE(
                   version.processing_started_at,
                   pg_catalog.clock_timestamp()
               )
         WHERE version.workspace_id = p_workspace_id
           AND version.document_version_id = v_run.document_version_id
           AND version.lifecycle_status = 'DRAFT';

        IF NOT FOUND THEN
            RAISE EXCEPTION USING
                ERRCODE = '55000',
                MESSAGE = 'ingestion version is not available for processing';
        END IF;

        UPDATE knowledge.ingestion_runs AS run
           SET status = 'PROCESSING',
               attempt_count = v_job_attempt_count,
               failure_code = NULL,
               failure_detail = NULL,
               started_at = COALESCE(
                   run.started_at,
                   pg_catalog.clock_timestamp()
               )
         WHERE run.workspace_id = p_workspace_id
           AND run.ingestion_run_id = p_ingestion_run_id;

        SELECT COALESCE(pg_catalog.max(event.event_number), 0) + 1
          INTO v_event_number
          FROM knowledge.ingestion_events AS event
         WHERE event.workspace_id = p_workspace_id
           AND event.ingestion_run_id = p_ingestion_run_id;

        INSERT INTO knowledge.ingestion_events (
            workspace_id,
            ingestion_run_id,
            event_number,
            event_type,
            payload
        ) VALUES (
            p_workspace_id,
            p_ingestion_run_id,
            v_event_number,
            'INGESTION_PROCESSING',
            pg_catalog.jsonb_build_object(
                'jobId', p_job_id::text,
                'leaseVersion', p_lease_version,
                'attemptCount', v_job_attempt_count,
                'pipelineVersion', v_run.pipeline_version
            )
        );
    ELSIF v_run.status = 'PROCESSING' THEN
        UPDATE knowledge.ingestion_runs AS run
           SET attempt_count = pg_catalog.greatest(
               run.attempt_count,
               v_job_attempt_count
           )
         WHERE run.workspace_id = p_workspace_id
           AND run.ingestion_run_id = p_ingestion_run_id;
    END IF;

    RETURN QUERY
    SELECT run.ingestion_run_id,
           run.source_id,
           run.document_version_id,
           run.artifact_id,
           run.knowledge_base_id,
           source.source_type,
           artifact.media_type,
           CASE
               WHEN run.status = 'PROCESSING' THEN artifact.content
               ELSE NULL::bytea
           END,
           artifact.content_hash,
           run.pipeline_version,
           version.parser_version,
           source.metadata,
           artifact.metadata,
           source.authority,
           source.sensitivity,
           source.audience,
           source.effective_from,
           source.effective_until,
           run.status
      FROM knowledge.ingestion_runs AS run
      JOIN knowledge.sources AS source
        ON source.workspace_id = run.workspace_id
       AND source.source_id = run.source_id
      JOIN knowledge.document_versions AS version
        ON version.workspace_id = run.workspace_id
       AND version.document_version_id = run.document_version_id
      JOIN knowledge.source_artifacts AS artifact
        ON artifact.workspace_id = run.workspace_id
       AND artifact.artifact_id = run.artifact_id
     WHERE run.workspace_id = p_workspace_id
       AND run.ingestion_run_id = p_ingestion_run_id;
END
$function$;

CREATE FUNCTION knowledge.fail_ingestion(
    p_workspace_id uuid,
    p_ingestion_run_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_failure_code text,
    p_failure_detail jsonb,
    p_terminal boolean
)
RETURNS TABLE (
    terminalized boolean,
    ingestion_status text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_run knowledge.ingestion_runs%ROWTYPE;
    v_event_number integer;
BEGIN
    IF p_workspace_id IS NULL
       OR p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_ingestion_run_id IS NULL
       OR p_job_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'knowledge ingestion failure context is not authorized';
    END IF;

    IF p_failure_code IS NULL
       OR p_failure_code !~ '^[A-Z][A-Z0-9_]{0,127}$'
       OR p_failure_detail IS NULL
       OR pg_catalog.jsonb_typeof(p_failure_detail) <> 'object'
       OR pg_catalog.octet_length(p_failure_detail::text) > 8192
       OR (p_failure_detail - ARRAY[
            'stage', 'reason', 'retryable', 'attempt'
       ]::text[]) <> '{}'::jsonb
       OR (
            p_failure_detail ? 'stage'
            AND (
                pg_catalog.jsonb_typeof(p_failure_detail -> 'stage') <>
                    'string'
                OR pg_catalog.length(p_failure_detail ->> 'stage') > 64
            )
       )
       OR (
            p_failure_detail ? 'reason'
            AND (
                pg_catalog.jsonb_typeof(p_failure_detail -> 'reason') <>
                    'string'
                OR pg_catalog.length(p_failure_detail ->> 'reason') > 256
            )
       )
       OR (
            p_failure_detail ? 'retryable'
            AND pg_catalog.jsonb_typeof(
                p_failure_detail -> 'retryable'
            ) <> 'boolean'
       )
       OR (
            p_failure_detail ? 'attempt'
            AND pg_catalog.jsonb_typeof(p_failure_detail -> 'attempt') <>
                'number'
       )
       OR p_terminal IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid bounded ingestion failure diagnostic';
    END IF;

    PERFORM infra.assert_job_lease(
        p_workspace_id,
        p_job_id,
        p_worker_id,
        p_lease_version
    );

    SELECT run.*
      INTO v_run
      FROM knowledge.ingestion_runs AS run
     WHERE run.workspace_id = p_workspace_id
       AND run.ingestion_run_id = p_ingestion_run_id
    FOR UPDATE OF run;

    IF NOT FOUND OR v_run.job_id IS DISTINCT FROM p_job_id THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'job does not belong to the ingestion run';
    END IF;

    IF v_run.status IN ('READY', 'FAILED') THEN
        RETURN QUERY
        SELECT false, v_run.status;
        RETURN;
    END IF;

    IF p_terminal THEN
        UPDATE knowledge.document_versions AS version
           SET lifecycle_status = 'FAILED',
               failure = pg_catalog.jsonb_build_object(
                   'code', p_failure_code,
                   'detail', p_failure_detail
               ),
               ready_at = NULL,
               processing_completed_at = pg_catalog.clock_timestamp()
         WHERE version.workspace_id = p_workspace_id
           AND version.document_version_id = v_run.document_version_id
           AND version.lifecycle_status IN ('DRAFT', 'PROCESSING');

        IF NOT FOUND THEN
            RAISE EXCEPTION USING
                ERRCODE = '55000',
                MESSAGE = 'ingestion version is not fail-able';
        END IF;

        UPDATE knowledge.ingestion_runs AS run
           SET status = 'FAILED',
               failure_code = p_failure_code,
               failure_detail = p_failure_detail,
               completed_at = pg_catalog.clock_timestamp()
         WHERE run.workspace_id = p_workspace_id
           AND run.ingestion_run_id = p_ingestion_run_id;
    ELSE
        UPDATE knowledge.document_versions AS version
           SET lifecycle_status = 'DRAFT',
               failure = NULL,
               ready_at = NULL,
               processing_completed_at = NULL
         WHERE version.workspace_id = p_workspace_id
           AND version.document_version_id = v_run.document_version_id
           AND version.lifecycle_status IN ('DRAFT', 'PROCESSING');

        UPDATE knowledge.ingestion_runs AS run
           SET status = 'QUEUED',
               failure_code = NULL,
               failure_detail = NULL,
               started_at = NULL,
               completed_at = NULL
         WHERE run.workspace_id = p_workspace_id
           AND run.ingestion_run_id = p_ingestion_run_id;
    END IF;

    SELECT COALESCE(pg_catalog.max(event.event_number), 0) + 1
      INTO v_event_number
      FROM knowledge.ingestion_events AS event
     WHERE event.workspace_id = p_workspace_id
       AND event.ingestion_run_id = p_ingestion_run_id;

    INSERT INTO knowledge.ingestion_events (
        workspace_id,
        ingestion_run_id,
        event_number,
        event_type,
        payload
    ) VALUES (
        p_workspace_id,
        p_ingestion_run_id,
        v_event_number,
        CASE
            WHEN p_terminal THEN 'INGESTION_FAILED'
            ELSE 'INGESTION_RETRY_SCHEDULED'
        END,
        pg_catalog.jsonb_build_object(
            'jobId', p_job_id::text,
            'leaseVersion', p_lease_version,
            'failureCode', p_failure_code,
            'terminal', p_terminal,
            'detail', p_failure_detail
        )
    );

    RETURN QUERY
    SELECT p_terminal,
           CASE WHEN p_terminal THEN 'FAILED' ELSE 'QUEUED' END::text;
END
$function$;

-- Generic queue code can dead-letter an exhausted/expired job without invoking
-- its handler. Reconcile that terminal state so no ingestion remains stuck in
-- PROCESSING after its only durable work item has died.
CREATE FUNCTION knowledge.terminalize_ingestion_on_job_dead_letter()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_ingestion_run_id uuid;
    v_document_version_id uuid;
    v_event_number integer;
BEGIN
    IF NEW.status <> 'DEAD_LETTER'
       OR OLD.status = 'DEAD_LETTER'
       OR NEW.job_type <> 'knowledge.source.ingest' THEN
        RETURN NEW;
    END IF;

    UPDATE knowledge.ingestion_runs AS run
       SET status = 'FAILED',
           failure_code = 'KNOWLEDGE_INGESTION_JOB_DEAD_LETTERED',
           failure_detail = pg_catalog.jsonb_build_object(
               'stage', 'JOB',
               'reason', 'DURABLE_JOB_DEAD_LETTERED',
               'retryable', false,
               'attempt', NEW.attempt_count
           ),
           completed_at = pg_catalog.clock_timestamp()
     WHERE run.workspace_id = NEW.workspace_id
       AND run.job_id = NEW.job_id
       AND run.status IN ('QUEUED', 'PROCESSING')
    RETURNING run.ingestion_run_id,
              run.document_version_id
         INTO v_ingestion_run_id,
              v_document_version_id;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;

    UPDATE knowledge.document_versions AS version
       SET lifecycle_status = 'FAILED',
           failure = pg_catalog.jsonb_build_object(
               'code', 'KNOWLEDGE_INGESTION_JOB_DEAD_LETTERED',
               'detail', pg_catalog.jsonb_build_object(
                   'stage', 'JOB',
                   'reason', 'DURABLE_JOB_DEAD_LETTERED'
               )
           ),
           ready_at = NULL,
           processing_completed_at = pg_catalog.clock_timestamp()
     WHERE version.workspace_id = NEW.workspace_id
       AND version.document_version_id = v_document_version_id
       AND version.lifecycle_status IN ('DRAFT', 'PROCESSING');

    SELECT COALESCE(pg_catalog.max(event.event_number), 0) + 1
      INTO v_event_number
      FROM knowledge.ingestion_events AS event
     WHERE event.workspace_id = NEW.workspace_id
       AND event.ingestion_run_id = v_ingestion_run_id;

    INSERT INTO knowledge.ingestion_events (
        workspace_id,
        ingestion_run_id,
        event_number,
        event_type,
        payload
    ) VALUES (
        NEW.workspace_id,
        v_ingestion_run_id,
        v_event_number,
        'INGESTION_JOB_DEAD_LETTERED',
        pg_catalog.jsonb_build_object(
            'jobId', NEW.job_id::text,
            'attemptCount', NEW.attempt_count,
            'failureCode',
                'KNOWLEDGE_INGESTION_JOB_DEAD_LETTERED'
        )
    );

    RETURN NEW;
END
$function$;

CREATE TRIGGER jobs_terminalize_knowledge_ingestion
AFTER UPDATE OF status ON infra.jobs
FOR EACH ROW
WHEN (NEW.status = 'DEAD_LETTER' AND OLD.status <> 'DEAD_LETTER')
EXECUTE FUNCTION knowledge.terminalize_ingestion_on_job_dead_letter();

-- Publication is declared after every Phase 10 relation and integrity trigger
-- so PostgreSQL validates the complete schema before exposing the fenced API.
CREATE FUNCTION knowledge.publish_ingestion(
    p_workspace_id uuid,
    p_ingestion_run_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_processed_content text,
    p_processed_content_hash text,
    p_parser_version text,
    p_normalizer_version text,
    p_chunker_version text,
    p_embedding_model_version text,
    p_embedding_dimensions integer,
    p_chunks jsonb,
    p_instruction_like_pattern_count integer,
    p_outbox_max_attempts integer
)
RETURNS TABLE (
    published boolean,
    corpus_generation bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_run knowledge.ingestion_runs%ROWTYPE;
    v_source knowledge.sources%ROWTYPE;
    v_document knowledge.document_versions%ROWTYPE;
    v_source_id uuid;
    v_prior_version_id uuid;
    v_chunk jsonb;
    v_chunk_id uuid;
    v_chunk_ordinal integer;
    v_chunk_content text;
    v_chunk_content_hash text;
    v_chunk_token_count integer;
    v_chunk_metadata jsonb;
    v_expected_chunk_hash text;
    v_chunk_count integer;
    v_replay_chunk_ids uuid[] := ARRAY[]::uuid[];
    v_replay_chunk_ordinals integer[] := ARRAY[]::integer[];
    v_event_number integer;
    v_new_generation bigint;
BEGIN
    IF p_workspace_id IS NULL
       OR p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_ingestion_run_id IS NULL
       OR p_job_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'knowledge publication context is not authorized';
    END IF;

    PERFORM infra.assert_job_lease(
        p_workspace_id,
        p_job_id,
        p_worker_id,
        p_lease_version
    );

    SELECT run.source_id
      INTO v_source_id
      FROM knowledge.ingestion_runs AS run
     WHERE run.workspace_id = p_workspace_id
       AND run.ingestion_run_id = p_ingestion_run_id
       AND run.job_id = p_job_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'job does not belong to the ingestion run';
    END IF;

    -- Admission takes the source lock before the run lock. Match that ordering
    -- so an idempotent admission racing publication cannot deadlock.
    SELECT source.*
      INTO v_source
      FROM knowledge.sources AS source
     WHERE source.workspace_id = p_workspace_id
       AND source.source_id = v_source_id
    FOR UPDATE OF source;

    SELECT run.*
      INTO v_run
      FROM knowledge.ingestion_runs AS run
     WHERE run.workspace_id = p_workspace_id
       AND run.ingestion_run_id = p_ingestion_run_id
       AND run.job_id = p_job_id
    FOR UPDATE OF run;

    SELECT version.*
      INTO v_document
      FROM knowledge.document_versions AS version
     WHERE version.workspace_id = p_workspace_id
       AND version.document_version_id = v_run.document_version_id
    FOR UPDATE OF version;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'ingestion document version is missing';
    END IF;

    IF v_run.status = 'READY' THEN
        IF v_source.current_document_version_id IS DISTINCT FROM
                v_run.document_version_id
           OR v_source.corpus_generation IS DISTINCT FROM
                v_run.corpus_generation
           OR v_document.lifecycle_status <> 'READY'
           OR p_processed_content IS NULL
           OR pg_catalog.btrim(p_processed_content) = ''
           OR pg_catalog.octet_length(p_processed_content) > 4194304
           OR p_processed_content IS DISTINCT FROM v_document.content
           OR p_processed_content_hash IS DISTINCT FROM
                v_document.processed_content_hash
           OR p_processed_content_hash IS NULL
           OR p_processed_content_hash <> pg_catalog.encode(
                public.digest(
                    pg_catalog.to_json(p_processed_content)::text,
                    'sha256'
                ),
                'hex'
           )
           OR p_parser_version IS DISTINCT FROM v_document.parser_version
           OR p_normalizer_version IS DISTINCT FROM
                v_document.normalizer_version
           OR p_chunker_version IS DISTINCT FROM v_document.chunker_version
           OR p_embedding_model_version IS DISTINCT FROM
                v_document.embedding_model_version
           OR p_embedding_dimensions IS DISTINCT FROM
                v_document.embedding_dimensions
           OR p_instruction_like_pattern_count IS DISTINCT FROM
                v_document.instruction_like_pattern_count
           OR p_outbox_max_attempts IS NULL
           OR p_outbox_max_attempts NOT BETWEEN 1 AND 100
           OR p_chunks IS NULL
           OR pg_catalog.jsonb_typeof(p_chunks) <> 'array'
           OR pg_catalog.jsonb_array_length(p_chunks) IS DISTINCT FROM
                v_run.chunk_count
           OR pg_catalog.octet_length(p_chunks::text) > 4194304
           OR (
                SELECT pg_catalog.count(*)
                FROM knowledge.chunks AS chunk
                JOIN knowledge.chunk_embeddings AS embedding
                  ON embedding.workspace_id = chunk.workspace_id
                 AND embedding.chunk_id = chunk.chunk_id
                 AND embedding.embedding_model_version =
                        'durbash-local-hash-embedding-v1'
                WHERE chunk.workspace_id = p_workspace_id
                  AND chunk.document_version_id =
                        v_run.document_version_id
           ) <> v_run.chunk_count THEN
            RAISE EXCEPTION USING
                ERRCODE = '55000',
                MESSAGE = 'published ingestion replay failed integrity checks';
        END IF;

        v_chunk_count := pg_catalog.jsonb_array_length(p_chunks);
        FOR v_chunk IN
            SELECT element.value
            FROM pg_catalog.jsonb_array_elements(p_chunks)
                AS element(value)
        LOOP
            IF pg_catalog.jsonb_typeof(v_chunk) <> 'object'
               OR pg_catalog.jsonb_typeof(v_chunk -> 'embedding') <> 'array'
               OR pg_catalog.jsonb_array_length(
                    v_chunk -> 'embedding'
               ) <> 96
               OR (
                    v_chunk ? 'metadata'
                    AND pg_catalog.jsonb_typeof(
                        v_chunk -> 'metadata'
                    ) <> 'object'
               ) THEN
                RAISE EXCEPTION USING
                    ERRCODE = '55000',
                    MESSAGE = 'published ingestion replay chunk is malformed';
            END IF;

            BEGIN
                v_chunk_id := (v_chunk ->> 'chunkId')::uuid;
                v_chunk_ordinal := (v_chunk ->> 'ordinal')::integer;
                v_chunk_content := v_chunk ->> 'content';
                v_chunk_content_hash := v_chunk ->> 'contentHash';
                v_chunk_token_count := (v_chunk ->> 'tokenCount')::integer;
                v_chunk_metadata := COALESCE(
                    v_chunk -> 'metadata',
                    '{}'::jsonb
                );
            EXCEPTION
                WHEN invalid_text_representation
                    OR numeric_value_out_of_range THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '55000',
                        MESSAGE =
                            'published ingestion replay chunk is malformed';
            END;

            v_expected_chunk_hash := pg_catalog.encode(
                public.digest(
                    pg_catalog.to_json(v_chunk_content)::text,
                    'sha256'
                ),
                'hex'
            );

            IF v_chunk_id = ANY(v_replay_chunk_ids)
               OR v_chunk_ordinal = ANY(v_replay_chunk_ordinals)
               OR v_chunk_content_hash IS DISTINCT FROM
                    v_expected_chunk_hash
               OR NOT EXISTS (
                    -- chunkId is a first-write storage identity. Repository
                    -- retries allocate fresh surrogate UUIDs, so replay
                    -- identity is the deterministic ordinal and output.
                    SELECT 1
                    FROM knowledge.chunks AS chunk
                    JOIN knowledge.chunk_embeddings AS embedding
                      ON embedding.workspace_id = chunk.workspace_id
                     AND embedding.chunk_id = chunk.chunk_id
                     AND embedding.embedding_model_version =
                            p_embedding_model_version
                    WHERE chunk.workspace_id = p_workspace_id
                      AND chunk.document_version_id =
                            v_run.document_version_id
                      AND chunk.ordinal = v_chunk_ordinal
                      AND chunk.content IS NOT DISTINCT FROM v_chunk_content
                      AND chunk.content_hash IS NOT DISTINCT FROM
                            v_chunk_content_hash
                      AND chunk.token_count IS NOT DISTINCT FROM
                            v_chunk_token_count
                      AND chunk.metadata IS NOT DISTINCT FROM
                            v_chunk_metadata
                      AND embedding.embedding_dimensions IS NOT DISTINCT FROM
                            p_embedding_dimensions
                      AND embedding.content_hash IS NOT DISTINCT FROM
                            v_chunk_content_hash
                      AND embedding.embedding OPERATOR(public.=)
                            (v_chunk -> 'embedding')::text::public.vector(96)
               ) THEN
                RAISE EXCEPTION USING
                    ERRCODE = '55000',
                    MESSAGE =
                        'published ingestion replay input does not match stored publication';
            END IF;

            v_replay_chunk_ids := pg_catalog.array_append(
                v_replay_chunk_ids,
                v_chunk_id
            );
            v_replay_chunk_ordinals := pg_catalog.array_append(
                v_replay_chunk_ordinals,
                v_chunk_ordinal
            );
        END LOOP;

        RETURN QUERY
        SELECT false, v_run.corpus_generation;
        RETURN;
    END IF;

    IF v_run.status <> 'PROCESSING' OR v_source.status <> 'ACTIVE' THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'ingestion is not publishable';
    END IF;

    -- A retry may resume after another version of the same source has already
    -- been admitted. The source row lock serializes this check with admission
    -- and every other publication, so activation can only move forward by
    -- document version. FAILED newer attempts do not suppress an older valid
    -- retry because they can never become current.
    IF EXISTS (
        SELECT 1
        FROM knowledge.document_versions AS newer_version
        WHERE newer_version.workspace_id = p_workspace_id
          AND newer_version.source_id = v_run.source_id
          AND newer_version.version > v_document.version
          AND newer_version.lifecycle_status <> 'FAILED'
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'knowledge ingestion version was superseded';
    END IF;

    IF v_document.lifecycle_status <> 'PROCESSING'
       OR v_document.processing_pipeline_version IS DISTINCT FROM
            'phase10-governed-ingestion-v1'
       OR v_run.pipeline_version IS DISTINCT FROM
            v_document.processing_pipeline_version
       OR p_parser_version IS DISTINCT FROM v_document.parser_version
       OR p_normalizer_version IS DISTINCT FROM
            'phase10-nfkc-normalizer-v1'
       OR p_chunker_version IS DISTINCT FROM
            'phase10-structural-chunker-v1'
       OR p_embedding_model_version IS DISTINCT FROM
            'durbash-local-hash-embedding-v1'
       OR p_embedding_dimensions IS DISTINCT FROM 96 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'ingestion component provenance does not match policy';
    END IF;

    IF p_processed_content IS NULL
       OR pg_catalog.btrim(p_processed_content) = ''
       -- The application bound is 1,048,576 Unicode code points. Four bytes
       -- per code point is the corresponding worst-case UTF-8 storage bound.
       OR pg_catalog.octet_length(p_processed_content) > 4194304
       OR p_processed_content_hash IS NULL
       OR p_processed_content_hash !~ '^[0-9a-f]{64}$'
       OR p_processed_content_hash <> pg_catalog.encode(
            public.digest(
                pg_catalog.to_json(p_processed_content)::text,
                'sha256'
            ),
            'hex'
       )
       OR p_chunks IS NULL
       OR pg_catalog.jsonb_typeof(p_chunks) <> 'array'
       OR pg_catalog.jsonb_array_length(p_chunks) NOT BETWEEN 1 AND 512
       OR pg_catalog.octet_length(p_chunks::text) > 4194304
       OR p_instruction_like_pattern_count IS NULL
       OR p_instruction_like_pattern_count NOT BETWEEN 0 AND 1000000
       OR p_outbox_max_attempts IS NULL
       OR p_outbox_max_attempts NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid bounded ingestion publication';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM knowledge.chunks AS chunk
        WHERE chunk.workspace_id = p_workspace_id
          AND chunk.document_version_id = v_run.document_version_id
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'processing version already has unpublished chunks';
    END IF;

    v_chunk_count := pg_catalog.jsonb_array_length(p_chunks);

    FOR v_chunk IN
        SELECT element.value
        FROM pg_catalog.jsonb_array_elements(p_chunks) AS element(value)
    LOOP
        IF pg_catalog.jsonb_typeof(v_chunk) <> 'object'
           OR pg_catalog.jsonb_typeof(v_chunk -> 'embedding') <> 'array'
           OR pg_catalog.jsonb_array_length(v_chunk -> 'embedding') <> 96
           OR (
                v_chunk ? 'metadata'
                AND pg_catalog.jsonb_typeof(v_chunk -> 'metadata') <> 'object'
           ) THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid ingestion chunk shape';
        END IF;

        BEGIN
            v_chunk_id := (v_chunk ->> 'chunkId')::uuid;
            v_chunk_ordinal := (v_chunk ->> 'ordinal')::integer;
            v_chunk_content := v_chunk ->> 'content';
            v_chunk_content_hash := v_chunk ->> 'contentHash';
            v_chunk_token_count := (v_chunk ->> 'tokenCount')::integer;
            v_chunk_metadata := COALESCE(
                v_chunk -> 'metadata',
                '{}'::jsonb
            );
        EXCEPTION
            WHEN invalid_text_representation OR numeric_value_out_of_range THEN
                RAISE EXCEPTION USING
                    ERRCODE = '22023',
                    MESSAGE = 'invalid ingestion chunk scalar';
        END;

        v_expected_chunk_hash := pg_catalog.encode(
            public.digest(
                pg_catalog.to_json(v_chunk_content)::text,
                'sha256'
            ),
            'hex'
        );

        IF v_chunk_id IS NULL
           OR v_chunk_ordinal < 0
           OR v_chunk_ordinal >= v_chunk_count
           OR v_chunk_content IS NULL
           OR pg_catalog.btrim(v_chunk_content) = ''
           OR pg_catalog.octet_length(v_chunk_content) > 65536
           OR v_chunk_content_hash IS DISTINCT FROM v_expected_chunk_hash
           OR v_chunk_token_count NOT BETWEEN 1 AND 32768
           OR pg_catalog.octet_length(v_chunk_metadata::text) > 8192 THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid ingestion chunk content or metadata';
        END IF;

        INSERT INTO knowledge.chunks (
            workspace_id,
            chunk_id,
            knowledge_base_id,
            source_id,
            document_version_id,
            ordinal,
            content,
            content_hash,
            token_count,
            metadata
        ) VALUES (
            p_workspace_id,
            v_chunk_id,
            v_run.knowledge_base_id,
            v_run.source_id,
            v_run.document_version_id,
            v_chunk_ordinal,
            v_chunk_content,
            v_chunk_content_hash,
            v_chunk_token_count,
            v_chunk_metadata
        );

        INSERT INTO knowledge.chunk_embeddings (
            workspace_id,
            chunk_id,
            embedding_model_version,
            embedding_dimensions,
            content_hash,
            embedding
        ) VALUES (
            p_workspace_id,
            v_chunk_id,
            p_embedding_model_version,
            p_embedding_dimensions,
            v_chunk_content_hash,
            (v_chunk -> 'embedding')::text::public.vector(96)
        );
    END LOOP;

    IF (
        SELECT pg_catalog.count(DISTINCT chunk.ordinal)
        FROM knowledge.chunks AS chunk
        WHERE chunk.workspace_id = p_workspace_id
          AND chunk.document_version_id = v_run.document_version_id
    ) <> v_chunk_count
       OR NOT EXISTS (
            SELECT 1
            FROM knowledge.chunks AS chunk
            WHERE chunk.workspace_id = p_workspace_id
              AND chunk.document_version_id = v_run.document_version_id
              AND chunk.ordinal = 0
       )
       OR NOT EXISTS (
            SELECT 1
            FROM knowledge.chunks AS chunk
            WHERE chunk.workspace_id = p_workspace_id
              AND chunk.document_version_id = v_run.document_version_id
              AND chunk.ordinal = v_chunk_count - 1
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'ingestion chunk ordinals are not contiguous';
    END IF;

    UPDATE knowledge.document_versions AS version
       SET lifecycle_status = 'READY',
           content = p_processed_content,
           normalizer_version = p_normalizer_version,
           chunker_version = p_chunker_version,
           embedding_model_version = p_embedding_model_version,
           embedding_dimensions = p_embedding_dimensions,
           processed_content_hash = p_processed_content_hash,
           instruction_like_pattern_count =
                p_instruction_like_pattern_count,
           failure = NULL,
           ready_at = pg_catalog.clock_timestamp(),
           processing_completed_at = pg_catalog.clock_timestamp()
     WHERE version.workspace_id = p_workspace_id
       AND version.document_version_id = v_run.document_version_id
       AND version.lifecycle_status = 'PROCESSING';

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '40001',
            MESSAGE = 'ingestion version changed before publication';
    END IF;

    v_prior_version_id := v_source.current_document_version_id;
    v_new_generation := v_source.corpus_generation + 1;

    UPDATE knowledge.sources AS source
       SET current_document_version_id = v_run.document_version_id,
           corpus_generation = v_new_generation
     WHERE source.workspace_id = p_workspace_id
       AND source.source_id = v_run.source_id
       AND source.status = 'ACTIVE';

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '40001',
            MESSAGE = 'knowledge source changed before publication';
    END IF;

    IF v_prior_version_id IS NOT NULL
       AND v_prior_version_id <> v_run.document_version_id THEN
        UPDATE knowledge.document_versions AS version
           SET lifecycle_status = 'ARCHIVED'
         WHERE version.workspace_id = p_workspace_id
           AND version.document_version_id = v_prior_version_id
           AND version.lifecycle_status = 'READY';

        IF NOT FOUND THEN
            RAISE EXCEPTION USING
                ERRCODE = '55000',
                MESSAGE = 'prior current version is not READY';
        END IF;
    END IF;

    UPDATE knowledge.ingestion_runs AS run
       SET status = 'READY',
           chunk_count = v_chunk_count,
           instruction_like_pattern_count =
                p_instruction_like_pattern_count,
           corpus_generation = v_new_generation,
           failure_code = NULL,
           failure_detail = NULL,
           completed_at = pg_catalog.clock_timestamp()
     WHERE run.workspace_id = p_workspace_id
       AND run.ingestion_run_id = p_ingestion_run_id
       AND run.status = 'PROCESSING';

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '40001',
            MESSAGE = 'ingestion run changed before publication';
    END IF;

    SELECT COALESCE(pg_catalog.max(event.event_number), 0) + 1
      INTO v_event_number
      FROM knowledge.ingestion_events AS event
     WHERE event.workspace_id = p_workspace_id
       AND event.ingestion_run_id = p_ingestion_run_id;

    INSERT INTO knowledge.ingestion_events (
        workspace_id,
        ingestion_run_id,
        event_number,
        event_type,
        payload
    ) VALUES (
        p_workspace_id,
        p_ingestion_run_id,
        v_event_number,
        'INGESTION_READY',
        pg_catalog.jsonb_build_object(
            'sourceId', v_run.source_id::text,
            'documentVersionId', v_run.document_version_id::text,
            'jobId', p_job_id::text,
            'pipelineVersion', v_run.pipeline_version,
            'parserVersion', p_parser_version,
            'normalizerVersion', p_normalizer_version,
            'chunkerVersion', p_chunker_version,
            'embeddingModelVersion', p_embedding_model_version,
            'embeddingDimensions', p_embedding_dimensions,
            'chunkCount', v_chunk_count,
            'instructionLikePatternCount',
                p_instruction_like_pattern_count,
            'corpusGeneration', v_new_generation
        )
    );

    INSERT INTO infra.outbox_events (
        workspace_id,
        event_type,
        aggregate_type,
        aggregate_id,
        aggregate_version,
        trace_id,
        correlation_id,
        causation_id,
        payload,
        headers,
        dedupe_key,
        max_attempts
    ) VALUES (
        p_workspace_id,
        'knowledge.version.activated',
        'KNOWLEDGE_SOURCE',
        v_run.source_id::text,
        v_new_generation,
        v_run.trace_id,
        v_run.trace_id,
        p_job_id::text,
        pg_catalog.jsonb_build_object(
            'ingestionId', p_ingestion_run_id::text,
            'knowledgeBaseId', v_run.knowledge_base_id::text,
            'sourceId', v_run.source_id::text,
            'documentVersionId', v_run.document_version_id::text,
            'artifactId', v_run.artifact_id::text,
            'pipelineVersion', v_run.pipeline_version,
            'parserVersion', p_parser_version,
            'normalizerVersion', p_normalizer_version,
            'chunkerVersion', p_chunker_version,
            'embeddingModelVersion', p_embedding_model_version,
            'embeddingDimensions', p_embedding_dimensions,
            'chunkCount', v_chunk_count,
            'instructionLikePatternCount',
                p_instruction_like_pattern_count,
            'corpusGeneration', v_new_generation
        ),
        pg_catalog.jsonb_build_object('schemaVersion', 1),
        'knowledge-version-activated:' ||
            v_run.document_version_id::text,
        p_outbox_max_attempts
    );

    RETURN QUERY SELECT true, v_new_generation;
END
$function$;

ALTER FUNCTION knowledge.admit_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    text,
    text,
    text,
    text[],
    timestamp with time zone,
    timestamp with time zone,
    jsonb,
    jsonb,
    text,
    bytea,
    text,
    text,
    integer,
    integer,
    text
) OWNER TO durbash_owner;
ALTER FUNCTION knowledge.begin_ingestion(uuid, uuid, uuid, text, bigint)
    OWNER TO durbash_owner;
ALTER FUNCTION knowledge.publish_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    bigint,
    text,
    text,
    text,
    text,
    text,
    text,
    integer,
    jsonb,
    integer,
    integer
) OWNER TO durbash_owner;
ALTER FUNCTION knowledge.fail_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    bigint,
    text,
    jsonb,
    boolean
) OWNER TO durbash_owner;

REVOKE ALL ON FUNCTION knowledge.enforce_chunk_content_hash()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION knowledge.reject_artifact_update()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION knowledge.enforce_source_governance_immutability()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION knowledge.enforce_document_version_immutability()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION knowledge.reject_ingestion_event_update()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION knowledge.terminalize_ingestion_on_job_dead_letter()
FROM PUBLIC, durbash_app, durbash_worker;

REVOKE ALL ON knowledge.source_artifacts,
              knowledge.ingestion_runs,
              knowledge.ingestion_events
FROM PUBLIC, durbash_app, durbash_worker;

-- Historical Phase 1 grants allowed future ingestion code to mutate tables
-- directly. Phase 10 replaces those ambient writes with narrow reviewed
-- functions; retrieval writes remain unchanged.
REVOKE INSERT, UPDATE ON knowledge.sources, knowledge.document_versions
FROM durbash_worker;
REVOKE INSERT ON knowledge.chunks FROM durbash_worker;

GRANT SELECT ON knowledge.ingestion_runs TO durbash_app, durbash_worker;

REVOKE ALL ON FUNCTION knowledge.admit_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    text,
    text,
    text,
    text[],
    timestamp with time zone,
    timestamp with time zone,
    jsonb,
    jsonb,
    text,
    bytea,
    text,
    text,
    integer,
    integer,
    text
) FROM PUBLIC, durbash_worker;
GRANT EXECUTE ON FUNCTION knowledge.admit_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    text,
    text,
    text,
    text[],
    timestamp with time zone,
    timestamp with time zone,
    jsonb,
    jsonb,
    text,
    bytea,
    text,
    text,
    integer,
    integer,
    text
) TO durbash_app;

REVOKE ALL ON FUNCTION knowledge.begin_ingestion(
    uuid, uuid, uuid, text, bigint
) FROM PUBLIC, durbash_app;
REVOKE ALL ON FUNCTION knowledge.publish_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    bigint,
    text,
    text,
    text,
    text,
    text,
    text,
    integer,
    jsonb,
    integer,
    integer
) FROM PUBLIC, durbash_app;
REVOKE ALL ON FUNCTION knowledge.fail_ingestion(
    uuid, uuid, uuid, text, bigint, text, jsonb, boolean
) FROM PUBLIC, durbash_app;

GRANT EXECUTE ON FUNCTION knowledge.begin_ingestion(
    uuid, uuid, uuid, text, bigint
) TO durbash_worker;
GRANT EXECUTE ON FUNCTION knowledge.publish_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    bigint,
    text,
    text,
    text,
    text,
    text,
    text,
    integer,
    jsonb,
    integer,
    integer
) TO durbash_worker;
GRANT EXECUTE ON FUNCTION knowledge.fail_ingestion(
    uuid, uuid, uuid, text, bigint, text, jsonb, boolean
) TO durbash_worker;

COMMENT ON FUNCTION knowledge.admit_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    text,
    text,
    text,
    text[],
    timestamp with time zone,
    timestamp with time zone,
    jsonb,
    jsonb,
    text,
    bytea,
    text,
    text,
    integer,
    integer,
    text
) IS
    'Authorizes and atomically persists a bounded artifact, immutable version, idempotent run, durable job, lifecycle event, and queued outbox event.';
COMMENT ON FUNCTION knowledge.begin_ingestion(uuid, uuid, uuid, text, bigint) IS
    'Returns raw artifact bytes only to the worker holding the matching unexpired job lease; terminal replays return no bytes.';
COMMENT ON FUNCTION knowledge.publish_ingestion(
    uuid,
    uuid,
    uuid,
    text,
    bigint,
    text,
    text,
    text,
    text,
    text,
    text,
    integer,
    jsonb,
    integer,
    integer
) IS
    'Atomically publishes chunks and exact-model embeddings, switches the current pointer, archives the prior version, and emits bounded evidence under a job fence.';
COMMENT ON FUNCTION knowledge.fail_ingestion(
    uuid, uuid, uuid, text, bigint, text, jsonb, boolean
) IS
    'Records a bounded retry or terminal ingestion failure only under the current job lease.';
