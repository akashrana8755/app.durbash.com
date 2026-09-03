-- Migration 0018: authorized and replay-safe tool execution records.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE tool_runtime.tool_executions (
    workspace_id uuid NOT NULL,
    tool_execution_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    model_invocation_id uuid,
    call_sequence integer NOT NULL CHECK (call_sequence > 0),
    tool_call_id text NOT NULL CHECK (pg_catalog.btrim(tool_call_id) <> ''),
    tool_name text NOT NULL CHECK (pg_catalog.btrim(tool_name) <> ''),
    tool_version integer NOT NULL CHECK (tool_version >= 1),
    risk_level text NOT NULL
        CHECK (risk_level IN ('READ', 'LOW_RISK_WRITE', 'MEDIUM_RISK', 'HIGH_RISK')),
    authorization_decision text NOT NULL
        CHECK (authorization_decision IN (
            'EXECUTE', 'REQUIRE_USER_CONFIRMATION',
            'REQUIRE_HUMAN_APPROVAL', 'DENY'
        )),
    status text NOT NULL DEFAULT 'PROPOSED'
        CHECK (status IN (
            'PROPOSED', 'AUTHORIZED', 'RUNNING', 'SUCCEEDED', 'FAILED',
            'DENIED', 'RECONCILIATION_REQUIRED'
        )),
    arguments_hash text NOT NULL CHECK (arguments_hash ~ '^[0-9a-f]{64}$'),
    arguments_redacted jsonb NOT NULL
        CHECK (pg_catalog.jsonb_typeof(arguments_redacted) = 'object'),
    idempotency_key text NOT NULL CHECK (pg_catalog.btrim(idempotency_key) <> ''),
    result jsonb CHECK (result IS NULL OR pg_catalog.jsonb_typeof(result) = 'object'),
    error jsonb CHECK (error IS NULL OR pg_catalog.jsonb_typeof(error) = 'object'),
    context_invalidations jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (pg_catalog.jsonb_typeof(context_invalidations) = 'array'),
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, tool_execution_id),
    UNIQUE (workspace_id, agent_run_id, tool_call_id, tool_version),
    UNIQUE (workspace_id, agent_run_id, call_sequence),
    UNIQUE (workspace_id, idempotency_key),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, model_invocation_id)
        REFERENCES agent_runtime.model_invocations (workspace_id, model_invocation_id) ON DELETE RESTRICT,
    CHECK (authorization_decision = 'EXECUTE' OR status IN ('PROPOSED', 'DENIED')),
    CHECK (status <> 'SUCCEEDED' OR result IS NOT NULL),
    CHECK (status NOT IN ('FAILED', 'RECONCILIATION_REQUIRED') OR error IS NOT NULL),
    CHECK (
        status NOT IN ('SUCCEEDED', 'FAILED', 'DENIED', 'RECONCILIATION_REQUIRED')
        OR completed_at IS NOT NULL
    ),
    CHECK (started_at IS NULL OR started_at >= created_at),
    CHECK (completed_at IS NULL OR completed_at >= created_at)
);

COMMENT ON TABLE tool_runtime.tool_executions IS
    '@tenant Tool trust-boundary record with authorization, redacted arguments, result, and replay identity.';

CREATE INDEX tool_executions_run_idx
ON tool_runtime.tool_executions (workspace_id, agent_run_id, call_sequence);

CREATE INDEX tool_executions_reconcile_idx
ON tool_runtime.tool_executions (workspace_id, updated_at, tool_execution_id)
WHERE status = 'RECONCILIATION_REQUIRED';

CREATE TRIGGER tool_executions_touch_updated_at
BEFORE UPDATE ON tool_runtime.tool_executions
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE crm.crm_changes
ADD CONSTRAINT crm_changes_tool_execution_fk
FOREIGN KEY (workspace_id, tool_execution_id)
REFERENCES tool_runtime.tool_executions (workspace_id, tool_execution_id)
ON DELETE RESTRICT;
