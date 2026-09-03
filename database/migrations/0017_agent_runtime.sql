-- Migration 0017: bounded durable AgentRun lifecycle and append-only execution trace.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE agent_runtime.agent_runs (
    workspace_id uuid NOT NULL,
    agent_run_id uuid NOT NULL DEFAULT uuidv7(),
    conversation_id uuid NOT NULL,
    input_message_id uuid NOT NULL,
    output_message_id uuid,
    agent_id uuid NOT NULL,
    agent_config_version_id uuid NOT NULL,
    initiated_by_principal_id uuid,
    status text NOT NULL DEFAULT 'CREATED'
        CHECK (status IN (
            'CREATED', 'PREPARING', 'CONTEXT_READY', 'MODEL_RUNNING',
            'TOOL_REQUESTED', 'TOOL_RUNNING', 'FINALIZING', 'COMPLETED',
            'FAILED', 'ESCALATED', 'CANCELLED', 'LIMIT_REACHED'
        )),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    execution_provider text NOT NULL CHECK (pg_catalog.btrim(execution_provider) <> ''),
    execution_model text NOT NULL CHECK (pg_catalog.btrim(execution_model) <> ''),
    tool_registry_version integer NOT NULL CHECK (tool_registry_version >= 1),
    context_policy_version integer NOT NULL CHECK (context_policy_version >= 1),
    limits jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(limits) = 'object'),
    model_call_count integer NOT NULL DEFAULT 0 CHECK (model_call_count >= 0),
    tool_call_count integer NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0),
    step_count integer NOT NULL DEFAULT 0 CHECK (step_count >= 0),
    trace_id uuid NOT NULL DEFAULT uuidv7(),
    correlation_id text NOT NULL CHECK (pg_catalog.btrim(correlation_id) <> ''),
    lease_owner text,
    lease_until timestamp with time zone,
    lease_version bigint NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
    failure_code text,
    failure_detail jsonb
        CHECK (failure_detail IS NULL OR pg_catalog.jsonb_typeof(failure_detail) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, agent_run_id),
    UNIQUE (workspace_id, input_message_id),
    FOREIGN KEY (workspace_id, conversation_id)
        REFERENCES conversation.conversations (workspace_id, conversation_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, conversation_id, input_message_id)
        REFERENCES conversation.messages (workspace_id, conversation_id, message_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, conversation_id, output_message_id)
        REFERENCES conversation.messages (workspace_id, conversation_id, message_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, agent_id, agent_config_version_id)
        REFERENCES agent.agent_config_versions (
            workspace_id,
            agent_id,
            agent_config_version_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (initiated_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
    CHECK (lease_owner IS NULL OR pg_catalog.btrim(lease_owner) <> ''),
    CHECK (output_message_id IS NULL OR status = 'COMPLETED'),
    CHECK (
        status NOT IN ('COMPLETED', 'FAILED', 'ESCALATED', 'CANCELLED', 'LIMIT_REACHED')
        OR completed_at IS NOT NULL
    ),
    CHECK (started_at IS NULL OR started_at >= created_at),
    CHECK (completed_at IS NULL OR completed_at >= created_at)
);

COMMENT ON TABLE agent_runtime.agent_runs IS
    '@tenant Durable bounded execution aggregate with immutable provider/config snapshots and fenced leases.';

CREATE UNIQUE INDEX agent_runs_one_active_execution_per_conversation
ON agent_runtime.agent_runs (workspace_id, conversation_id)
WHERE status IN (
    'PREPARING', 'CONTEXT_READY', 'MODEL_RUNNING',
    'TOOL_REQUESTED', 'TOOL_RUNNING', 'FINALIZING'
);

CREATE INDEX agent_runs_created_queue_idx
ON agent_runtime.agent_runs (workspace_id, conversation_id, created_at, agent_run_id)
WHERE status = 'CREATED';

CREATE INDEX agent_runs_trace_idx
ON agent_runtime.agent_runs (workspace_id, trace_id);

CREATE TRIGGER agent_runs_touch_updated_at
BEFORE UPDATE ON agent_runtime.agent_runs
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE agent_runtime.agent_run_events (
    workspace_id uuid NOT NULL,
    agent_run_event_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    event_number integer NOT NULL CHECK (event_number > 0),
    event_type text NOT NULL CHECK (pg_catalog.btrim(event_type) <> ''),
    from_status text,
    to_status text NOT NULL CHECK (pg_catalog.btrim(to_status) <> ''),
    lease_version bigint CHECK (lease_version IS NULL OR lease_version >= 0),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(payload) = 'object'),
    occurred_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, agent_run_event_id),
    UNIQUE (workspace_id, agent_run_id, event_number),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    CHECK (from_status IS NULL OR pg_catalog.btrim(from_status) <> '')
);

COMMENT ON TABLE agent_runtime.agent_run_events IS
    '@tenant Append-only normalized AgentRun transition history; no hidden reasoning is stored.';

CREATE INDEX agent_run_events_timeline_idx
ON agent_runtime.agent_run_events (workspace_id, agent_run_id, event_number);

CREATE TABLE agent_runtime.model_invocations (
    workspace_id uuid NOT NULL,
    model_invocation_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    invocation_number integer NOT NULL CHECK (invocation_number > 0),
    context_build_id uuid,
    provider text NOT NULL CHECK (pg_catalog.btrim(provider) <> ''),
    model_name text NOT NULL CHECK (pg_catalog.btrim(model_name) <> ''),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED', 'TIMED_OUT')),
    output_type text NOT NULL
        CHECK (output_type IN (
            'FINAL_RESPONSE', 'TOOL_CALLS', 'ESCALATION',
            'INVALID', 'REFUSAL', 'ERROR'
        )),
    tool_call_count integer NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0),
    usage jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(usage) = 'object'),
    duration_ms integer NOT NULL CHECK (duration_ms >= 0),
    error jsonb CHECK (error IS NULL OR pg_catalog.jsonb_typeof(error) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, model_invocation_id),
    UNIQUE (workspace_id, agent_run_id, invocation_number),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    CHECK ((status = 'SUCCEEDED') = (error IS NULL))
);

COMMENT ON TABLE agent_runtime.model_invocations IS
    '@tenant Append-only normalized model metadata; raw prompts and chain-of-thought are intentionally absent.';

CREATE INDEX model_invocations_run_idx
ON agent_runtime.model_invocations (workspace_id, agent_run_id, invocation_number);

ALTER TABLE conversation.messages
ADD CONSTRAINT messages_producer_agent_run_fk
FOREIGN KEY (workspace_id, producer_agent_run_id)
REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id)
ON DELETE RESTRICT;

ALTER TABLE crm.contact_field_values
ADD CONSTRAINT contact_field_values_source_agent_run_fk
FOREIGN KEY (workspace_id, source_agent_run_id)
REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id)
ON DELETE RESTRICT;

ALTER TABLE crm.crm_changes
ADD CONSTRAINT crm_changes_source_agent_run_fk
FOREIGN KEY (workspace_id, source_agent_run_id)
REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id)
ON DELETE RESTRICT;
