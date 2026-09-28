-- Migration 0039: reviewed document-to-Q&A knowledge curation.
-- Reviewed document-to-Q&A drafts. Publication uses the existing fenced
-- ingestion pipeline; these tables never make draft content retrievable.
SET LOCAL ROLE durbash_owner;

ALTER TABLE knowledge.agent_knowledge_bases ADD COLUMN revoked_at timestamptz;

ALTER TABLE knowledge.knowledge_bases ADD COLUMN description text NOT NULL DEFAULT ''
    CHECK (length(description) <= 2000);

CREATE TABLE knowledge.curated_documents (
    workspace_id uuid NOT NULL,
    document_id uuid NOT NULL,
    knowledge_base_id uuid NOT NULL,
    title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 256),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, document_id),
    FOREIGN KEY (workspace_id, knowledge_base_id)
        REFERENCES knowledge.knowledge_bases (workspace_id, knowledge_base_id) ON DELETE RESTRICT
);
COMMENT ON TABLE knowledge.curated_documents IS '@tenant Curated reference document identity; document_id is the stable published source_id.';

CREATE TABLE knowledge.curated_versions (
    workspace_id uuid NOT NULL,
    document_id uuid NOT NULL,
    version_id uuid NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal > 0),
    status text NOT NULL CHECK (status IN ('PROCESSING', 'REVIEW', 'FAILED', 'PUBLISHING')),
    source_type text NOT NULL CHECK (source_type IN ('TEXT', 'MARKDOWN', 'PDF', 'MANUAL_FAQ')),
    media_type text NOT NULL,
    file_name text,
    artifact bytea NOT NULL CHECK (octet_length(artifact) BETWEEN 1 AND 524288),
    artifact_hash text NOT NULL CHECK (artifact_hash ~ '^[a-f0-9]{64}$'),
    metadata jsonb NOT NULL CHECK (jsonb_typeof(metadata) = 'object'),
    generation jsonb CHECK (jsonb_typeof(generation) = 'object'),
    normalized_content text,
    chunks jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(chunks) = 'array'),
    failure_code text,
    processing_token uuid,
    processing_until timestamptz,
    ingestion_run_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, document_id, version_id),
    UNIQUE (workspace_id, version_id),
    UNIQUE (workspace_id, document_id, ordinal),
    FOREIGN KEY (workspace_id, document_id)
        REFERENCES knowledge.curated_documents (workspace_id, document_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, ingestion_run_id)
        REFERENCES knowledge.ingestion_runs (workspace_id, ingestion_run_id) ON DELETE RESTRICT,
    CHECK (artifact_hash = encode(public.digest(artifact, 'sha256'), 'hex')),
    CHECK ((status = 'PROCESSING' AND processing_token IS NOT NULL AND processing_until IS NOT NULL)
        OR (status <> 'PROCESSING' AND processing_token IS NULL AND processing_until IS NULL)),
    CHECK ((status = 'PUBLISHING') = (ingestion_run_id IS NOT NULL))
);
COMMENT ON TABLE knowledge.curated_versions IS '@tenant Immutable uploaded bytes and extracted evidence retained for reviewed Q&A versions.';
CREATE INDEX curated_versions_document_idx ON knowledge.curated_versions (workspace_id, document_id, ordinal DESC);

CREATE TABLE knowledge.curated_qas (
    workspace_id uuid NOT NULL,
    document_id uuid NOT NULL,
    version_id uuid NOT NULL,
    qa_id uuid NOT NULL,
    question text NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 1000),
    answer text NOT NULL CHECK (length(btrim(answer)) BETWEEN 1 AND 20000),
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) BETWEEN 1 AND 16),
    evidence_embedding public.vector(96) NOT NULL,
    embedding_model_version text NOT NULL CHECK (embedding_model_version = 'durbash-local-hash-embedding-v1'),
    embedding_content_hash text NOT NULL CHECK (embedding_content_hash ~ '^[a-f0-9]{64}$'),
    status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'REJECTED')),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    reviewed_at timestamptz,
    reviewed_by_principal_id uuid REFERENCES iam.principals(principal_id) ON DELETE RESTRICT,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', question || ' ' || answer || ' ' || evidence::text)) STORED,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (public.vector_norm(evidence_embedding) > 0),
    PRIMARY KEY (workspace_id, qa_id),
    FOREIGN KEY (workspace_id, document_id, version_id)
        REFERENCES knowledge.curated_versions (workspace_id, document_id, version_id) ON DELETE RESTRICT,
    CHECK ((status = 'DRAFT' AND reviewed_at IS NULL AND reviewed_by_principal_id IS NULL)
        OR (status <> 'DRAFT' AND reviewed_at IS NOT NULL AND reviewed_by_principal_id IS NOT NULL))
);
COMMENT ON TABLE knowledge.curated_qas IS '@tenant Reviewed Q&A with exact source quotes; frozen when submitted for publication.';
CREATE INDEX curated_qas_version_idx ON knowledge.curated_qas (workspace_id, version_id);
CREATE INDEX curated_qas_search_idx ON knowledge.curated_qas USING gin (search_vector);

CREATE FUNCTION knowledge.guard_curated_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, knowledge AS $body$
BEGIN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.version_id IS DISTINCT FROM OLD.version_id
       OR NEW.ordinal IS DISTINCT FROM OLD.ordinal
       OR NEW.source_type IS DISTINCT FROM OLD.source_type
       OR NEW.media_type IS DISTINCT FROM OLD.media_type
       OR NEW.file_name IS DISTINCT FROM OLD.file_name
       OR NEW.artifact IS DISTINCT FROM OLD.artifact
       OR NEW.artifact_hash IS DISTINCT FROM OLD.artifact_hash
       OR NEW.metadata IS DISTINCT FROM OLD.metadata
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR OLD.ingestion_run_id IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'curated source evidence and published versions are immutable';
    END IF;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$body$;
CREATE TRIGGER curated_version_immutable BEFORE UPDATE ON knowledge.curated_versions
FOR EACH ROW EXECUTE FUNCTION knowledge.guard_curated_version();

CREATE FUNCTION knowledge.guard_curated_qa() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, knowledge AS $body$
DECLARE v_status text;
BEGIN
    SELECT version.status INTO STRICT v_status FROM knowledge.curated_versions AS version
    WHERE version.workspace_id = NEW.workspace_id AND version.document_id = NEW.document_id AND version.version_id = NEW.version_id
    FOR UPDATE;
    IF v_status NOT IN ('PROCESSING', 'REVIEW') THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'published Q&A is immutable';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
        OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.version_id IS DISTINCT FROM OLD.version_id
        OR NEW.qa_id IS DISTINCT FROM OLD.qa_id OR NEW.evidence IS DISTINCT FROM OLD.evidence
        OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR NEW.evidence_embedding::text IS DISTINCT FROM OLD.evidence_embedding::text
        OR NEW.embedding_model_version IS DISTINCT FROM OLD.embedding_model_version
        OR NEW.embedding_content_hash IS DISTINCT FROM OLD.embedding_content_hash) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Q&A source evidence is immutable';
    END IF;
    RETURN NEW;
END;
$body$;
CREATE TRIGGER curated_qa_guard BEFORE INSERT OR UPDATE ON knowledge.curated_qas
FOR EACH ROW EXECUTE FUNCTION knowledge.guard_curated_qa();

DO $rls$
DECLARE v_table text;
BEGIN
    FOREACH v_table IN ARRAY ARRAY['curated_documents', 'curated_versions', 'curated_qas'] LOOP
        EXECUTE format('ALTER TABLE knowledge.%I ENABLE ROW LEVEL SECURITY', v_table);
        EXECUTE format('ALTER TABLE knowledge.%I FORCE ROW LEVEL SECURITY', v_table);
        EXECUTE format('CREATE POLICY %I ON knowledge.%I FOR ALL TO durbash_owner USING (true) WITH CHECK (true)', v_table || '_owner', v_table);
        EXECUTE format('CREATE POLICY %I ON knowledge.%I FOR ALL TO durbash_app, durbash_worker USING (workspace_id = platform.current_workspace_id()) WITH CHECK (workspace_id = platform.current_workspace_id())', v_table || '_tenant', v_table);
        EXECUTE format('REVOKE ALL ON knowledge.%I FROM PUBLIC, durbash_app, durbash_worker', v_table);
    END LOOP;
END;
$rls$;
REVOKE ALL ON FUNCTION knowledge.guard_curated_version(), knowledge.guard_curated_qa() FROM PUBLIC, durbash_app, durbash_worker;
GRANT SELECT, INSERT ON knowledge.curated_documents TO durbash_app;
GRANT SELECT, INSERT, UPDATE ON knowledge.curated_versions, knowledge.curated_qas TO durbash_app;
GRANT INSERT ON knowledge.knowledge_bases TO durbash_app;
GRANT INSERT ON knowledge.agent_knowledge_bases TO durbash_app;
GRANT UPDATE (revoked_at) ON knowledge.agent_knowledge_bases TO durbash_app;
