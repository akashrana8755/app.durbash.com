-- Migration 0020: governed manual knowledge corpus and deterministic lexical retrieval trace.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE knowledge.knowledge_bases (
    workspace_id uuid NOT NULL,
    knowledge_base_id uuid NOT NULL DEFAULT uuidv7(),
    slug text NOT NULL
        CHECK (slug = pg_catalog.lower(slug))
        CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'),
    display_name text NOT NULL CHECK (pg_catalog.btrim(display_name) <> ''),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, knowledge_base_id),
    UNIQUE (workspace_id, slug),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE
);

COMMENT ON TABLE knowledge.knowledge_bases IS
    '@tenant Governed collection of approved reference knowledge.';

CREATE TRIGGER knowledge_bases_touch_updated_at
BEFORE UPDATE ON knowledge.knowledge_bases
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.agent_knowledge_bases (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    knowledge_base_id uuid NOT NULL,
    assigned_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    assigned_by_principal_id uuid,
    PRIMARY KEY (workspace_id, agent_id, knowledge_base_id),
    FOREIGN KEY (workspace_id, agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, knowledge_base_id)
        REFERENCES knowledge.knowledge_bases (workspace_id, knowledge_base_id) ON DELETE CASCADE,
    FOREIGN KEY (assigned_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL
);

COMMENT ON TABLE knowledge.agent_knowledge_bases IS
    '@tenant Explicit agent visibility assignments applied before retrieval.';

CREATE TABLE knowledge.sources (
    workspace_id uuid NOT NULL,
    source_id uuid NOT NULL DEFAULT uuidv7(),
    knowledge_base_id uuid NOT NULL,
    source_type text NOT NULL CHECK (source_type IN ('TEXT', 'MARKDOWN')),
    title text NOT NULL CHECK (pg_catalog.btrim(title) <> ''),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    sensitivity text NOT NULL DEFAULT 'INTERNAL'
        CHECK (sensitivity IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(metadata) = 'object'),
    created_by_principal_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, source_id),
    UNIQUE (workspace_id, knowledge_base_id, source_id),
    FOREIGN KEY (workspace_id, knowledge_base_id)
        REFERENCES knowledge.knowledge_bases (workspace_id, knowledge_base_id) ON DELETE RESTRICT,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL
);

COMMENT ON TABLE knowledge.sources IS
    '@tenant Approved manual source identity; operational/live state is forbidden here.';

CREATE INDEX knowledge_sources_active_idx
ON knowledge.sources (workspace_id, knowledge_base_id, created_at, source_id)
WHERE status = 'ACTIVE';

CREATE TRIGGER knowledge_sources_touch_updated_at
BEFORE UPDATE ON knowledge.sources
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.document_versions (
    workspace_id uuid NOT NULL,
    document_version_id uuid NOT NULL DEFAULT uuidv7(),
    knowledge_base_id uuid NOT NULL,
    source_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    lifecycle_status text NOT NULL DEFAULT 'DRAFT'
        CHECK (lifecycle_status IN ('DRAFT', 'PROCESSING', 'READY', 'FAILED', 'ARCHIVED')),
    content text NOT NULL CHECK (pg_catalog.btrim(content) <> ''),
    content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    parser_version text NOT NULL CHECK (pg_catalog.btrim(parser_version) <> ''),
    failure jsonb CHECK (failure IS NULL OR pg_catalog.jsonb_typeof(failure) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    ready_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, document_version_id),
    UNIQUE (workspace_id, source_id, version),
    UNIQUE (workspace_id, knowledge_base_id, source_id, document_version_id),
    FOREIGN KEY (workspace_id, knowledge_base_id, source_id)
        REFERENCES knowledge.sources (workspace_id, knowledge_base_id, source_id) ON DELETE RESTRICT,
    CHECK ((lifecycle_status = 'READY') = (ready_at IS NOT NULL)),
    CHECK ((lifecycle_status = 'FAILED') = (failure IS NOT NULL))
);

COMMENT ON TABLE knowledge.document_versions IS
    '@tenant Immutable-content knowledge versions with explicit ingestion lifecycle.';

CREATE INDEX document_versions_ready_idx
ON knowledge.document_versions (workspace_id, knowledge_base_id, source_id, version DESC)
WHERE lifecycle_status = 'READY';

CREATE TRIGGER document_versions_touch_updated_at
BEFORE UPDATE ON knowledge.document_versions
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.chunks (
    workspace_id uuid NOT NULL,
    chunk_id uuid NOT NULL DEFAULT uuidv7(),
    knowledge_base_id uuid NOT NULL,
    source_id uuid NOT NULL,
    document_version_id uuid NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    content text NOT NULL
        CHECK (pg_catalog.btrim(content) <> '')
        CHECK (pg_catalog.octet_length(content) <= 65536),
    token_count integer NOT NULL CHECK (token_count > 0),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(metadata) = 'object'),
    search_vector tsvector GENERATED ALWAYS AS (
        pg_catalog.to_tsvector('english'::regconfig, content)
    ) STORED,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, chunk_id),
    UNIQUE (workspace_id, document_version_id, ordinal),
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
    ) ON DELETE RESTRICT
);

COMMENT ON TABLE knowledge.chunks IS
    '@tenant Immutable governed evidence chunks with deterministic PostgreSQL full-text indexing.';

CREATE INDEX knowledge_chunks_search_idx
ON knowledge.chunks USING gin (search_vector);

CREATE INDEX knowledge_chunks_version_idx
ON knowledge.chunks (workspace_id, document_version_id, ordinal);

CREATE TABLE knowledge.retrieval_runs (
    workspace_id uuid NOT NULL,
    retrieval_run_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    knowledge_base_id uuid NOT NULL,
    query_text text NOT NULL
        CHECK (pg_catalog.btrim(query_text) <> '')
        CHECK (pg_catalog.octet_length(query_text) <= 8192),
    normalized_query text NOT NULL
        CHECK (pg_catalog.btrim(normalized_query) <> '')
        CHECK (pg_catalog.octet_length(normalized_query) <= 8192),
    status text NOT NULL DEFAULT 'RUNNING'
        CHECK (status IN (
            'RUNNING', 'FOUND', 'NO_RELIABLE_EVIDENCE',
            'KNOWLEDGE_CONFLICT', 'FAILED'
        )),
    max_results integer NOT NULL CHECK (max_results BETWEEN 1 AND 50),
    result_count integer NOT NULL DEFAULT 0 CHECK (result_count BETWEEN 0 AND 50),
    error jsonb CHECK (error IS NULL OR pg_catalog.jsonb_typeof(error) = 'object'),
    started_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    completed_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, retrieval_run_id),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, agent_id, knowledge_base_id)
        REFERENCES knowledge.agent_knowledge_bases (
            workspace_id,
            agent_id,
            knowledge_base_id
        ) ON DELETE RESTRICT,
    CHECK (result_count <= max_results),
    CHECK ((status = 'RUNNING') = (completed_at IS NULL)),
    CHECK ((status = 'FAILED') = (error IS NOT NULL))
);

COMMENT ON TABLE knowledge.retrieval_runs IS
    '@tenant Retrieval decision trace with explicit no-evidence and conflict terminal states.';

CREATE INDEX retrieval_runs_agent_run_idx
ON knowledge.retrieval_runs (workspace_id, agent_run_id, started_at, retrieval_run_id);

CREATE TRIGGER retrieval_runs_touch_updated_at
BEFORE UPDATE ON knowledge.retrieval_runs
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.retrieval_candidates (
    workspace_id uuid NOT NULL,
    retrieval_candidate_id uuid NOT NULL DEFAULT uuidv7(),
    retrieval_run_id uuid NOT NULL,
    chunk_id uuid NOT NULL,
    rank integer NOT NULL CHECK (rank > 0),
    score numeric NOT NULL,
    selected boolean NOT NULL DEFAULT false,
    exclusion_reason text,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, retrieval_candidate_id),
    UNIQUE (workspace_id, retrieval_run_id, rank),
    UNIQUE (workspace_id, retrieval_run_id, chunk_id),
    FOREIGN KEY (workspace_id, retrieval_run_id)
        REFERENCES knowledge.retrieval_runs (workspace_id, retrieval_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, chunk_id)
        REFERENCES knowledge.chunks (workspace_id, chunk_id) ON DELETE RESTRICT,
    CHECK ((selected AND exclusion_reason IS NULL) OR NOT selected),
    CHECK (exclusion_reason IS NULL OR pg_catalog.btrim(exclusion_reason) <> '')
);

COMMENT ON TABLE knowledge.retrieval_candidates IS
    '@tenant Append-only ranked retrieval candidates, selections, and exclusion reasons.';
