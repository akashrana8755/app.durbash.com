-- Migration 0021: deterministic context package builds and selection trace.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE context_engine.context_builds (
    workspace_id uuid NOT NULL,
    context_build_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    build_number integer NOT NULL CHECK (build_number > 0),
    reason text NOT NULL CHECK (reason IN ('INITIAL', 'AFTER_TOOL', 'REPAIR')),
    triggering_tool_execution_id uuid,
    policy_version integer NOT NULL CHECK (policy_version >= 1),
    status text NOT NULL DEFAULT 'BUILDING'
        CHECK (status IN ('BUILDING', 'COMPLETED', 'FAILED')),
    max_tokens integer NOT NULL CHECK (max_tokens > 0),
    used_tokens integer NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
    package_hash text CHECK (package_hash IS NULL OR package_hash ~ '^[0-9a-f]{64}$'),
    error jsonb CHECK (error IS NULL OR pg_catalog.jsonb_typeof(error) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    completed_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, context_build_id),
    UNIQUE (workspace_id, agent_run_id, build_number),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, triggering_tool_execution_id)
        REFERENCES tool_runtime.tool_executions (workspace_id, tool_execution_id) ON DELETE RESTRICT,
    CHECK (used_tokens <= max_tokens),
    CHECK ((reason = 'AFTER_TOOL') = (triggering_tool_execution_id IS NOT NULL)),
    CHECK ((status = 'BUILDING') = (completed_at IS NULL)),
    CHECK (status <> 'COMPLETED' OR package_hash IS NOT NULL),
    CHECK ((status = 'FAILED') = (error IS NOT NULL))
);

COMMENT ON TABLE context_engine.context_builds IS
    '@tenant Deterministic context package lifecycle, budget, version, and integrity hash.';

CREATE INDEX context_builds_run_idx
ON context_engine.context_builds (workspace_id, agent_run_id, build_number);

CREATE TRIGGER context_builds_touch_updated_at
BEFORE UPDATE ON context_engine.context_builds
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE context_engine.context_items (
    workspace_id uuid NOT NULL,
    context_item_id uuid NOT NULL DEFAULT uuidv7(),
    context_build_id uuid NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    section text NOT NULL CHECK (pg_catalog.btrim(section) <> ''),
    source_type text NOT NULL
        CHECK (source_type IN (
            'SYSTEM_POLICY', 'AGENT_CONFIG', 'CONVERSATION', 'CRM',
            'MEMORY', 'KNOWLEDGE', 'TOOL_DEFINITION', 'TOOL_RESULT'
        )),
    source_id text NOT NULL CHECK (pg_catalog.btrim(source_id) <> ''),
    authority text NOT NULL
        CHECK (authority IN ('SYSTEM', 'AUTHORITATIVE', 'CURATED', 'USER_PROVIDED', 'DERIVED')),
    freshness text NOT NULL
        CHECK (freshness IN ('CURRENT', 'RECENT', 'HISTORICAL', 'UNKNOWN')),
    confidence numeric(5,4) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    sensitivity text NOT NULL
        CHECK (sensitivity IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')),
    token_estimate integer NOT NULL CHECK (token_estimate >= 0),
    selected boolean NOT NULL,
    exclusion_reason text,
    content_projection jsonb
        CHECK (content_projection IS NULL OR pg_catalog.jsonb_typeof(content_projection) = 'object'),
    provenance jsonb NOT NULL
        CHECK (pg_catalog.jsonb_typeof(provenance) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, context_item_id),
    UNIQUE (workspace_id, context_build_id, ordinal),
    FOREIGN KEY (workspace_id, context_build_id)
        REFERENCES context_engine.context_builds (workspace_id, context_build_id) ON DELETE RESTRICT,
    CHECK ((selected AND exclusion_reason IS NULL) OR NOT selected),
    CHECK (NOT selected OR content_projection IS NOT NULL),
    CHECK (exclusion_reason IS NULL OR pg_catalog.btrim(exclusion_reason) <> '')
);

COMMENT ON TABLE context_engine.context_items IS
    '@tenant Append-only selected/excluded context trace with provenance; no chain-of-thought is stored.';

CREATE INDEX context_items_build_idx
ON context_engine.context_items (workspace_id, context_build_id, ordinal);

ALTER TABLE agent_runtime.model_invocations
ADD CONSTRAINT model_invocations_context_build_fk
FOREIGN KEY (workspace_id, context_build_id)
REFERENCES context_engine.context_builds (workspace_id, context_build_id)
ON DELETE RESTRICT;
