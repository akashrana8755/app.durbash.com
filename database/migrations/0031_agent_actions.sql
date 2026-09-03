-- Migration 0031: CRM-owned agent actions and durable task state.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE crm.crm_changes
DROP CONSTRAINT crm_changes_entity_type_check,
ADD CONSTRAINT crm_changes_entity_type_check
    CHECK (entity_type IN ('CONTACT_FIELD', 'OPPORTUNITY', 'TASK'));

-- Supports a tenant-safe task relationship that also proves the opportunity
-- belongs to the same contact.
ALTER TABLE crm.opportunities
ADD CONSTRAINT opportunities_workspace_opportunity_contact_unique
    UNIQUE (workspace_id, opportunity_id, contact_id);

-- Supports a single composite lineage foreign key from the business mutation
-- back to the exact tool execution and AgentRun that authorized it.
ALTER TABLE tool_runtime.tool_executions
ADD CONSTRAINT tool_executions_workspace_execution_run_unique
    UNIQUE (workspace_id, tool_execution_id, agent_run_id);

CREATE TABLE crm.tasks (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL DEFAULT uuidv7(),
    contact_id uuid NOT NULL,
    opportunity_id uuid,
    title text NOT NULL
        CHECK (pg_catalog.btrim(title) <> '')
        CHECK (pg_catalog.length(title) <= 200)
        CHECK (title !~ '[[:cntrl:]]'),
    status text NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'COMPLETED', 'CANCELLED')),
    due_at timestamp with time zone,
    assignee_type text NOT NULL DEFAULT 'UNASSIGNED'
        CHECK (assignee_type IN ('HUMAN', 'AGENT', 'UNASSIGNED')),
    assignee_id uuid,
    human_assignee_id uuid GENERATED ALWAYS AS (
        CASE WHEN assignee_type = 'HUMAN' THEN assignee_id END
    ) STORED,
    agent_assignee_id uuid GENERATED ALWAYS AS (
        CASE WHEN assignee_type = 'AGENT' THEN assignee_id END
    ) STORED,
    created_by_principal_id uuid NOT NULL,
    source_agent_run_id uuid NOT NULL,
    tool_execution_id uuid NOT NULL,
    idempotency_key text NOT NULL
        CHECK (pg_catalog.btrim(idempotency_key) <> '')
        CHECK (pg_catalog.length(idempotency_key) <= 200)
        CHECK (idempotency_key !~ '[[:cntrl:]]'),
    command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, task_id),
    UNIQUE (workspace_id, idempotency_key),
    UNIQUE (workspace_id, tool_execution_id),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, opportunity_id, contact_id)
        REFERENCES crm.opportunities (
            workspace_id, opportunity_id, contact_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, human_assignee_id)
        REFERENCES iam.workspace_memberships (
            workspace_id, principal_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, agent_assignee_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, created_by_principal_id)
        REFERENCES iam.workspace_memberships (
            workspace_id, principal_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, tool_execution_id, source_agent_run_id)
        REFERENCES tool_runtime.tool_executions (
            workspace_id, tool_execution_id, agent_run_id
        ) ON DELETE RESTRICT,
    CHECK (
        (assignee_type = 'UNASSIGNED' AND assignee_id IS NULL)
        OR (assignee_type IN ('HUMAN', 'AGENT') AND assignee_id IS NOT NULL)
    )
);

COMMENT ON TABLE crm.tasks IS
    '@tenant CRM-owned actionable task state with optimistic version, exact tool lineage, and replay identity.';
COMMENT ON COLUMN crm.tasks.due_at IS
    'Explicit timestamp only; relative date interpretation and scheduling are outside this table.';
COMMENT ON COLUMN crm.tasks.command_hash IS
    'SHA-256 of the normalized business command used to reject changed-input idempotency replays.';
COMMENT ON COLUMN crm.tasks.human_assignee_id IS
    'Generated conditional foreign-key projection; application contracts expose assignee_id.';
COMMENT ON COLUMN crm.tasks.agent_assignee_id IS
    'Generated conditional foreign-key projection; application contracts expose assignee_id.';

CREATE INDEX tasks_contact_actionable_idx
ON crm.tasks (workspace_id, contact_id, due_at, task_id)
WHERE status = 'OPEN';

CREATE INDEX tasks_assignee_actionable_idx
ON crm.tasks (
    workspace_id, assignee_type, assignee_id, due_at, task_id
)
WHERE status = 'OPEN' AND assignee_id IS NOT NULL;

CREATE INDEX tasks_source_run_idx
ON crm.tasks (workspace_id, source_agent_run_id, created_at, task_id);

CREATE TRIGGER tasks_touch_updated_at
BEFORE UPDATE ON crm.tasks
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE crm.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY crm_tasks_owner_maintenance
ON crm.tasks
FOR ALL TO durbash_owner
USING (true)
WITH CHECK (true);

CREATE POLICY crm_tasks_tenant_access
ON crm.tasks
FOR ALL TO durbash_app, durbash_worker
USING (workspace_id = platform.current_workspace_id())
WITH CHECK (workspace_id = platform.current_workspace_id());

REVOKE ALL ON crm.tasks FROM PUBLIC, durbash_app, durbash_worker;

GRANT SELECT ON crm.tasks TO durbash_app;
GRANT SELECT, INSERT ON crm.tasks TO durbash_worker;

-- Align the durable store with the Phase 4 Tool Runtime vocabulary without
-- rewriting immutable migration 0018.
ALTER TABLE tool_runtime.tool_executions
DROP CONSTRAINT tool_executions_risk_level_check,
DROP CONSTRAINT tool_executions_status_check,
DROP CONSTRAINT tool_executions_result_check;

UPDATE tool_runtime.tool_executions
SET risk_level = CASE risk_level
        WHEN 'MEDIUM_RISK' THEN 'MEDIUM_RISK_WRITE'
        WHEN 'HIGH_RISK' THEN 'HIGH_RISK_WRITE'
        ELSE risk_level
    END;

ALTER TABLE tool_runtime.tool_executions
ADD COLUMN tool_registry_version integer NOT NULL DEFAULT 1
    CHECK (tool_registry_version > 0),
ADD COLUMN authorization_policy_version integer NOT NULL DEFAULT 1
    CHECK (authorization_policy_version > 0),
ADD COLUMN side_effect_class text,
ADD COLUMN validation_status text NOT NULL DEFAULT 'PASSED'
    CHECK (validation_status IN ('PENDING', 'PASSED', 'FAILED', 'SKIPPED')),
ADD COLUMN idempotency_policy jsonb NOT NULL DEFAULT
    '{"identity":"AGENT_RUN_TOOL_CALL","replay":"EXACT_INPUT"}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(idempotency_policy) = 'object')
    CHECK (pg_catalog.octet_length(idempotency_policy::text) <= 4096),
ADD COLUMN timeout_ms integer NOT NULL DEFAULT 5000
    CHECK (timeout_ms BETWEEN 1 AND 120000),
ADD COLUMN max_result_bytes integer NOT NULL DEFAULT 262144
    CHECK (max_result_bytes BETWEEN 1 AND 1048576),
ADD COLUMN max_attempts integer NOT NULL DEFAULT 1
    CHECK (max_attempts BETWEEN 1 AND 5),
ADD COLUMN retry_policy jsonb NOT NULL DEFAULT
    '{"maxAttempts":1,"retryableErrorCodes":[],"backoffMs":0}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(retry_policy) = 'object')
    CHECK (pg_catalog.octet_length(retry_policy::text) <= 8192),
ADD COLUMN attempt_count integer NOT NULL DEFAULT 0
    CHECK (attempt_count BETWEEN 0 AND 5),
ADD COLUMN replay_count integer NOT NULL DEFAULT 0
    CHECK (replay_count >= 0),
ADD COLUMN last_replayed_at timestamp with time zone,
ADD COLUMN result_bytes integer CHECK (result_bytes BETWEEN 0 AND 1048576),
ADD COLUMN result_hash text CHECK (result_hash ~ '^[0-9a-f]{64}$'),
ADD COLUMN terminal_reason_code text
    CHECK (
        terminal_reason_code IS NULL OR (
            terminal_reason_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
        )
    ),
ADD COLUMN handler_name text NOT NULL DEFAULT 'legacy.phase1'
    CHECK (handler_name ~ '^[a-z][a-z0-9._-]{0,127}$'),
ADD COLUMN lifecycle_version bigint NOT NULL DEFAULT 1
    CHECK (lifecycle_version >= 1);

UPDATE tool_runtime.tool_executions
SET side_effect_class = CASE
        WHEN risk_level = 'READ' THEN 'NONE'
        ELSE 'INTERNAL_WRITE'
    END;

UPDATE tool_runtime.tool_executions
SET attempt_count = 1,
    result_bytes = pg_catalog.octet_length(result::text),
    result_hash = pg_catalog.encode(
        public.digest(result::text, 'sha256'),
        'hex'
    )
WHERE status = 'SUCCEEDED';

UPDATE tool_runtime.tool_executions
SET attempt_count = 1,
    terminal_reason_code = CASE
        WHEN error ->> 'code' ~ '^[A-Z][A-Z0-9_]{0,127}$'
            THEN error ->> 'code'
        ELSE 'LEGACY_TOOL_FAILURE'
    END
WHERE status IN ('FAILED', 'RECONCILIATION_REQUIRED');

ALTER TABLE tool_runtime.tool_executions
ALTER COLUMN side_effect_class SET NOT NULL,
ADD CONSTRAINT tool_executions_side_effect_class_check CHECK (
    side_effect_class IN ('NONE', 'INTERNAL_WRITE', 'EXTERNAL_WRITE')
),
ADD CONSTRAINT tool_executions_risk_level_phase4_check CHECK (
    risk_level IN (
        'READ', 'LOW_RISK_WRITE', 'MEDIUM_RISK_WRITE',
        'HIGH_RISK_WRITE', 'DESTRUCTIVE'
    )
),
ADD CONSTRAINT tool_executions_status_phase4_check CHECK (
    status IN (
        'PROPOSED', 'AUTHORIZED', 'RUNNING', 'SUCCEEDED', 'FAILED',
        'FAILED_FINAL', 'FAILED_RETRYABLE', 'DENIED',
        'APPROVAL_REQUIRED', 'RECONCILIATION_REQUIRED'
    )
),
ADD CONSTRAINT tool_executions_result_json_size_check CHECK (
    result IS NULL OR pg_catalog.octet_length(result::text) <= 1048576
),
ADD CONSTRAINT tool_executions_error_json_size_check CHECK (
    error IS NULL OR (
        pg_catalog.jsonb_typeof(error) = 'object'
        AND pg_catalog.octet_length(error::text) <= 32768
    )
),
ADD CONSTRAINT tool_executions_attempt_bound_check
    CHECK (attempt_count <= max_attempts),
ADD CONSTRAINT tool_executions_result_metadata_check CHECK (
    (result IS NULL) = (result_bytes IS NULL)
    AND (result IS NULL) = (result_hash IS NULL)
    AND (result_bytes IS NULL OR result_bytes <= max_result_bytes)
),
ADD CONSTRAINT tool_executions_phase4_success_check CHECK (
    status <> 'SUCCEEDED' OR (
        result IS NOT NULL
        AND error IS NULL
        AND terminal_reason_code IS NULL
        AND attempt_count > 0
    )
),
ADD CONSTRAINT tool_executions_phase4_failure_check CHECK (
    status NOT IN (
        'FAILED', 'FAILED_FINAL', 'FAILED_RETRYABLE',
        'RECONCILIATION_REQUIRED'
    ) OR (
        error IS NOT NULL
        AND terminal_reason_code IS NOT NULL
        AND attempt_count > 0
    )
),
ADD CONSTRAINT tool_executions_phase4_terminal_time_check CHECK (
    status NOT IN (
        'SUCCEEDED', 'FAILED', 'FAILED_FINAL', 'FAILED_RETRYABLE',
        'DENIED', 'APPROVAL_REQUIRED', 'RECONCILIATION_REQUIRED'
    ) OR completed_at IS NOT NULL
),
ADD CONSTRAINT tool_executions_read_side_effect_check CHECK (
    risk_level <> 'READ' OR side_effect_class = 'NONE'
),
ADD CONSTRAINT tool_executions_run_call_unique
    UNIQUE (workspace_id, agent_run_id, tool_call_id);

COMMENT ON COLUMN tool_runtime.tool_executions.tool_registry_version IS
    'Immutable registry snapshot that admitted the exact tool contract.';
COMMENT ON COLUMN tool_runtime.tool_executions.authorization_policy_version IS
    'Immutable server-side authorization and risk policy version.';
COMMENT ON COLUMN tool_runtime.tool_executions.side_effect_class IS
    'Retry semantic: NONE may retry declared not-executed failures; writes may not.';
COMMENT ON COLUMN tool_runtime.tool_executions.max_result_bytes IS
    'Immutable serialized JSON result-size limit admitted by the tool registry.';
COMMENT ON COLUMN tool_runtime.tool_executions.result_hash IS
    'SHA-256 of the normalized authoritative JSON result.';
COMMENT ON COLUMN tool_runtime.tool_executions.replay_count IS
    'Count of exact terminal replays returned without re-executing the handler.';

CREATE INDEX tool_executions_terminal_reason_idx
ON tool_runtime.tool_executions (
    workspace_id, terminal_reason_code, completed_at, tool_execution_id
)
WHERE terminal_reason_code IS NOT NULL;

CREATE FUNCTION tool_runtime.enforce_tool_execution_transition()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_old_terminal boolean := OLD.status IN (
        'SUCCEEDED', 'FAILED', 'FAILED_FINAL', 'FAILED_RETRYABLE',
        'DENIED', 'APPROVAL_REQUIRED', 'RECONCILIATION_REQUIRED'
    );
BEGIN
    IF ROW(
        NEW.workspace_id,
        NEW.tool_execution_id,
        NEW.agent_run_id,
        NEW.model_invocation_id,
        NEW.call_sequence,
        NEW.tool_call_id,
        NEW.tool_name,
        NEW.tool_version,
        NEW.tool_registry_version,
        NEW.authorization_policy_version,
        NEW.risk_level,
        NEW.side_effect_class,
        NEW.authorization_decision,
        NEW.arguments_hash,
        NEW.arguments_redacted,
        NEW.idempotency_key,
        NEW.idempotency_policy,
        NEW.timeout_ms,
        NEW.max_result_bytes,
        NEW.max_attempts,
        NEW.retry_policy,
        NEW.handler_name,
        NEW.created_at
    ) IS DISTINCT FROM ROW(
        OLD.workspace_id,
        OLD.tool_execution_id,
        OLD.agent_run_id,
        OLD.model_invocation_id,
        OLD.call_sequence,
        OLD.tool_call_id,
        OLD.tool_name,
        OLD.tool_version,
        OLD.tool_registry_version,
        OLD.authorization_policy_version,
        OLD.risk_level,
        OLD.side_effect_class,
        OLD.authorization_decision,
        OLD.arguments_hash,
        OLD.arguments_redacted,
        OLD.idempotency_key,
        OLD.idempotency_policy,
        OLD.timeout_ms,
        OLD.max_result_bytes,
        OLD.max_attempts,
        OLD.retry_policy,
        OLD.handler_name,
        OLD.created_at
    ) THEN
        RAISE EXCEPTION 'tool execution identity and policy are immutable';
    END IF;

    IF v_old_terminal THEN
        IF NEW.status <> OLD.status
           OR NEW.result IS DISTINCT FROM OLD.result
           OR NEW.error IS DISTINCT FROM OLD.error
           OR NEW.result_hash IS DISTINCT FROM OLD.result_hash
           OR NEW.result_bytes IS DISTINCT FROM OLD.result_bytes
           OR NEW.attempt_count IS DISTINCT FROM OLD.attempt_count
           OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
           OR NEW.terminal_reason_code IS DISTINCT FROM OLD.terminal_reason_code
           OR NEW.context_invalidations IS DISTINCT FROM OLD.context_invalidations
           OR NEW.replay_count <> OLD.replay_count + 1
           OR NEW.last_replayed_at IS NULL
           OR NEW.lifecycle_version <> OLD.lifecycle_version + 1 THEN
            RAISE EXCEPTION 'terminal tool execution is immutable except exact replay evidence';
        END IF;
        RETURN NEW;
    END IF;

    IF NOT (
        (OLD.status = 'PROPOSED' AND NEW.status IN (
            'AUTHORIZED', 'DENIED', 'APPROVAL_REQUIRED',
            'FAILED_FINAL', 'FAILED_RETRYABLE'
        ))
        OR (OLD.status = 'AUTHORIZED' AND NEW.status IN (
            'RUNNING', 'DENIED', 'APPROVAL_REQUIRED',
            'FAILED_FINAL', 'FAILED_RETRYABLE'
        ))
        OR (OLD.status = 'RUNNING' AND NEW.status IN (
            'SUCCEEDED', 'FAILED', 'FAILED_FINAL', 'FAILED_RETRYABLE',
            'RECONCILIATION_REQUIRED'
        ))
    ) THEN
        RAISE EXCEPTION 'illegal tool execution status transition % -> %',
            OLD.status, NEW.status;
    END IF;

    IF NEW.lifecycle_version <> OLD.lifecycle_version + 1 THEN
        RAISE EXCEPTION 'tool execution lifecycle fence was not advanced';
    END IF;
    RETURN NEW;
END
$function$;

REVOKE ALL ON FUNCTION tool_runtime.enforce_tool_execution_transition()
FROM PUBLIC, durbash_app, durbash_worker;

CREATE TRIGGER tool_executions_enforce_transition
BEFORE UPDATE ON tool_runtime.tool_executions
FOR EACH ROW EXECUTE FUNCTION tool_runtime.enforce_tool_execution_transition();

ALTER TABLE agent_runtime.model_invocations
ADD CONSTRAINT model_invocations_workspace_invocation_run_unique
    UNIQUE (workspace_id, model_invocation_id, agent_run_id);

CREATE TABLE tool_runtime.tool_execution_events (
    workspace_id uuid NOT NULL,
    tool_execution_event_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    tool_execution_id uuid,
    model_invocation_id uuid NOT NULL,
    call_sequence integer NOT NULL CHECK (call_sequence > 0),
    tool_call_id text NOT NULL CHECK (pg_catalog.btrim(tool_call_id) <> ''),
    tool_name text NOT NULL CHECK (pg_catalog.btrim(tool_name) <> ''),
    event_type text NOT NULL
        CHECK (event_type IN ('DECISION', 'RESERVATION', 'ATTEMPT', 'COMPLETION')),
    attempt_number integer CHECK (attempt_number BETWEEN 1 AND 5),
    reason_code text
        CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,127}$'),
    detail jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(detail) = 'object')
        CHECK (pg_catalog.octet_length(detail::text) <= 32768),
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, tool_execution_event_id),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, model_invocation_id, agent_run_id)
        REFERENCES agent_runtime.model_invocations (
            workspace_id, model_invocation_id, agent_run_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, tool_execution_id, agent_run_id)
        REFERENCES tool_runtime.tool_executions (
            workspace_id, tool_execution_id, agent_run_id
        ) ON DELETE RESTRICT,
    CHECK ((event_type = 'ATTEMPT') = (attempt_number IS NOT NULL))
);

COMMENT ON TABLE tool_runtime.tool_execution_events IS
    '@tenant Append-only content-safe decision, reservation, attempt, retry, replay, and completion trace.';
COMMENT ON COLUMN tool_runtime.tool_execution_events.detail IS
    'Bounded policy codes, hashes, counts, and timing only; raw arguments, results, and reasoning are forbidden.';

CREATE INDEX tool_execution_events_run_timeline_idx
ON tool_runtime.tool_execution_events (
    workspace_id, agent_run_id, call_sequence, occurred_at,
    tool_execution_event_id
);

CREATE INDEX tool_execution_events_execution_timeline_idx
ON tool_runtime.tool_execution_events (
    workspace_id, tool_execution_id, occurred_at, tool_execution_event_id
)
WHERE tool_execution_id IS NOT NULL;

ALTER TABLE tool_runtime.tool_execution_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_runtime.tool_execution_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tool_runtime_tool_execution_events_owner_maintenance
ON tool_runtime.tool_execution_events
FOR ALL TO durbash_owner
USING (true)
WITH CHECK (true);

CREATE POLICY tool_runtime_tool_execution_events_tenant_access
ON tool_runtime.tool_execution_events
FOR ALL TO durbash_app, durbash_worker
USING (workspace_id = platform.current_workspace_id())
WITH CHECK (workspace_id = platform.current_workspace_id());

REVOKE ALL ON tool_runtime.tool_execution_events
FROM PUBLIC, durbash_app, durbash_worker;

GRANT SELECT ON tool_runtime.tool_execution_events TO durbash_app;
GRANT SELECT, INSERT ON tool_runtime.tool_execution_events TO durbash_worker;
