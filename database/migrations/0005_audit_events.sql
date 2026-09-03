-- Migration 0005: append-only tenant audit trail.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE audit.audit_events (
    workspace_id uuid NOT NULL,
    audit_event_id uuid NOT NULL DEFAULT uuidv7(),
    occurred_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    actor_type text NOT NULL
        CHECK (actor_type IN ('HUMAN', 'SERVICE', 'AGENT', 'WORKER', 'SYSTEM')),
    actor_principal_id uuid,
    actor_agent_id uuid,
    action text NOT NULL CHECK (pg_catalog.btrim(action) <> ''),
    target_type text NOT NULL CHECK (pg_catalog.btrim(target_type) <> ''),
    target_id text,
    request_id text,
    correlation_id text,
    source_ip inet,
    before_state jsonb
        CHECK (before_state IS NULL OR pg_catalog.jsonb_typeof(before_state) = 'object'),
    after_state jsonb
        CHECK (after_state IS NULL OR pg_catalog.jsonb_typeof(after_state) = 'object'),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(metadata) = 'object'),
    PRIMARY KEY (workspace_id, audit_event_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    FOREIGN KEY (workspace_id, actor_agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT
);

COMMENT ON TABLE audit.audit_events IS
    '@tenant Append-only security and business audit trail; runtime roles receive no UPDATE or DELETE privilege.';

CREATE INDEX audit_events_timeline_idx
ON audit.audit_events (workspace_id, occurred_at DESC, audit_event_id);

CREATE INDEX audit_events_target_idx
ON audit.audit_events (workspace_id, target_type, target_id, occurred_at DESC);

CREATE INDEX audit_events_correlation_idx
ON audit.audit_events (workspace_id, correlation_id)
WHERE correlation_id IS NOT NULL;
