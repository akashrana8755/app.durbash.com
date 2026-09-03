-- Migration 0030: versioned deterministic Phase 3 state-intelligence
-- persistence, decision trace, and lifecycle identities.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE agent_runtime.agent_runs
ADD COLUMN state_policy_version integer NOT NULL DEFAULT 0
    CHECK (state_policy_version >= 0),
ADD COLUMN state_processing_status text NOT NULL DEFAULT 'NOT_REQUESTED'
    CHECK (state_processing_status IN (
        'NOT_REQUESTED', 'PENDING', 'RUNNING',
        'COMPLETED', 'FAILED', 'SKIPPED'
    )),
ADD COLUMN state_processing_trace jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(state_processing_trace) = 'object')
    CHECK (pg_catalog.octet_length(state_processing_trace::text) <= 32768),
ADD COLUMN state_processed_at timestamp with time zone,
ADD CONSTRAINT agent_runs_state_processing_terminal_check CHECK (
    (state_processing_status IN ('COMPLETED', 'FAILED', 'SKIPPED'))
    = (state_processed_at IS NOT NULL)
);

COMMENT ON COLUMN agent_runtime.agent_runs.state_policy_version IS
    'Immutable state-policy snapshot; zero preserves legacy candidate-only processing.';
COMMENT ON COLUMN agent_runtime.agent_runs.state_processing_status IS
    'Post-turn state-processing lifecycle independent of the completed response lifecycle.';
COMMENT ON COLUMN agent_runtime.agent_runs.state_processing_trace IS
    'Bounded content-safe state outcome summary; raw messages, values, prompts, and reasoning are forbidden.';
COMMENT ON COLUMN agent_runtime.agent_runs.state_processed_at IS
    'Terminal timestamp for completed, failed, or skipped state processing.';

CREATE TABLE agent_runtime.state_processing_runs (
    workspace_id uuid NOT NULL,
    state_processing_run_id uuid NOT NULL DEFAULT uuidv7(),
    agent_run_id uuid NOT NULL,
    policy_version integer NOT NULL CHECK (policy_version > 0),
    extractor_version text NOT NULL
        CHECK (extractor_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'),
    status text NOT NULL DEFAULT 'RUNNING'
        CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
    attempt_count integer NOT NULL DEFAULT 1
        CHECK (attempt_count BETWEEN 1 AND 1000),
    crm_candidate_count integer NOT NULL DEFAULT 0
        CHECK (crm_candidate_count BETWEEN 0 AND 1000),
    memory_candidate_count integer NOT NULL DEFAULT 0
        CHECK (memory_candidate_count BETWEEN 0 AND 1000),
    applied_count integer NOT NULL DEFAULT 0
        CHECK (applied_count BETWEEN 0 AND 2000),
    rejected_count integer NOT NULL DEFAULT 0
        CHECK (rejected_count BETWEEN 0 AND 2000),
    conflict_count integer NOT NULL DEFAULT 0
        CHECK (conflict_count BETWEEN 0 AND 2000),
    decision_trace jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(decision_trace) = 'object')
        CHECK (pg_catalog.octet_length(decision_trace::text) <= 65536),
    started_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    completed_at timestamp with time zone,
    PRIMARY KEY (workspace_id, state_processing_run_id),
    UNIQUE (workspace_id, agent_run_id),
    FOREIGN KEY (workspace_id, agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    CHECK ((status = 'RUNNING') = (completed_at IS NULL)),
    CHECK (completed_at IS NULL OR completed_at >= started_at)
);

COMMENT ON TABLE agent_runtime.state_processing_runs IS
    '@tenant One bounded content-safe deterministic state-decision trace per AgentRun.';
COMMENT ON COLUMN agent_runtime.state_processing_runs.decision_trace IS
    'Content-free decision codes, hashes, counts, and references; no raw state values or hidden reasoning.';

CREATE INDEX state_processing_runs_active_idx
ON agent_runtime.state_processing_runs (workspace_id, started_at, state_processing_run_id)
WHERE status = 'RUNNING';

CREATE TABLE crm.field_candidates (
    workspace_id uuid NOT NULL,
    crm_field_candidate_id uuid NOT NULL DEFAULT uuidv7(),
    contact_id uuid NOT NULL,
    source_agent_run_id uuid NOT NULL,
    source_message_id uuid NOT NULL,
    field_key text NOT NULL
        CHECK (field_key ~ '^[a-z][a-z0-9_]{1,62}$'),
    proposed_value jsonb NOT NULL
        CHECK (proposed_value <> 'null'::jsonb)
        CHECK (pg_catalog.octet_length(proposed_value::text) <= 16384),
    classification text NOT NULL
        CHECK (classification IN ('OBSERVED', 'INFERRED', 'CONFIRMED')),
    confidence numeric(5,4) NOT NULL
        CHECK (confidence >= 0 AND confidence <= 1),
    evidence_type text NOT NULL
        CHECK (pg_catalog.btrim(evidence_type) <> '')
        CHECK (pg_catalog.octet_length(evidence_type) <= 128),
    evidence_id text NOT NULL
        CHECK (pg_catalog.btrim(evidence_id) <> '')
        CHECK (pg_catalog.octet_length(evidence_id) <= 1024),
    extractor_version text NOT NULL
        CHECK (extractor_version ~ '^[a-z0-9][a-z0-9._-]{0,127}$'),
    status text NOT NULL DEFAULT 'CANDIDATE'
        CHECK (status IN (
            'CANDIDATE', 'APPLIED', 'NO_CHANGE', 'REJECTED', 'CONFLICT'
        )),
    decision_reason text
        CHECK (
            decision_reason IS NULL OR (
                pg_catalog.btrim(decision_reason) <> ''
                AND pg_catalog.octet_length(decision_reason) <= 1024
            )
        ),
    applied_change_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    decided_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, crm_field_candidate_id),
    UNIQUE (workspace_id, source_agent_run_id, field_key),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, source_agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, source_message_id)
        REFERENCES conversation.messages (workspace_id, message_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, field_key)
        REFERENCES crm.field_definitions (workspace_id, field_key) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, applied_change_id)
        REFERENCES crm.crm_changes (workspace_id, change_id) ON DELETE RESTRICT,
    CHECK ((status = 'APPLIED') = (applied_change_id IS NOT NULL)),
    CHECK ((status = 'CANDIDATE') = (decided_at IS NULL)),
    CHECK (status = 'CANDIDATE' OR decision_reason IS NOT NULL),
    CHECK (decided_at IS NULL OR decided_at >= created_at)
);

COMMENT ON TABLE crm.field_candidates IS
    '@tenant Versioned typed CRM extraction proposals and their auditable policy decisions.';
COMMENT ON COLUMN crm.field_candidates.proposed_value IS
    'Typed candidate value validated against the referenced CRM field definition before application.';

CREATE INDEX field_candidates_contact_timeline_idx
ON crm.field_candidates (workspace_id, contact_id, created_at DESC, crm_field_candidate_id);

CREATE INDEX field_candidates_pending_idx
ON crm.field_candidates (workspace_id, created_at, crm_field_candidate_id)
WHERE status = 'CANDIDATE';

CREATE TRIGGER field_candidates_touch_updated_at
BEFORE UPDATE ON crm.field_candidates
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE memory.memory_candidates
DROP CONSTRAINT memory_candidates_workspace_id_contact_id_dedupe_key_key,
DROP CONSTRAINT memory_candidates_status_check,
ADD COLUMN semantic_key text
    CHECK (
        semantic_key IS NULL
        OR semantic_key ~ '^[a-z][a-z0-9._:-]{0,127}$'
    ),
ADD COLUMN semantic_value_hash text
    CHECK (
        semantic_value_hash IS NULL
        OR semantic_value_hash ~ '^[0-9a-f]{64}$'
    ),
ADD COLUMN entity_type text,
ADD COLUMN entity_reference text,
ADD COLUMN importance smallint NOT NULL DEFAULT 50
    CHECK (importance BETWEEN 0 AND 100),
ADD COLUMN durability text NOT NULL DEFAULT 'LONG_TERM'
    CHECK (durability IN ('SESSION', 'LONG_TERM')),
ADD COLUMN sensitivity text NOT NULL DEFAULT 'INTERNAL'
    CHECK (sensitivity IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')),
ADD COLUMN extraction_reason text NOT NULL DEFAULT 'legacy_phase1_candidate'
    CHECK (
        pg_catalog.btrim(extraction_reason) <> ''
        AND pg_catalog.octet_length(extraction_reason) <= 256
    ),
ADD COLUMN policy_version integer NOT NULL DEFAULT 0
    CHECK (policy_version >= 0),
ADD CONSTRAINT memory_candidates_status_check CHECK (
    status IN ('CANDIDATE', 'ACCEPTED', 'REJECTED', 'DUPLICATE', 'CONFLICT')
),
ADD CONSTRAINT memory_candidates_semantic_identity_check CHECK (
    (semantic_key IS NULL) = (semantic_value_hash IS NULL)
    AND (policy_version = 0 OR semantic_key IS NOT NULL)
),
ADD CONSTRAINT memory_candidates_entity_reference_check CHECK (
    (entity_type IS NULL) = (entity_reference IS NULL)
    AND (
        entity_type IS NULL OR (
            pg_catalog.btrim(entity_type) <> ''
            AND pg_catalog.octet_length(entity_type) <= 100
            AND pg_catalog.btrim(entity_reference) <> ''
            AND pg_catalog.octet_length(entity_reference) <= 200
        )
    )
),
ADD CONSTRAINT memory_candidates_source_run_dedupe_unique
    UNIQUE (workspace_id, source_agent_run_id, dedupe_key);

COMMENT ON COLUMN memory.memory_candidates.semantic_key IS
    'Bounded normalized fact identity used for deterministic comparison and consolidation.';
COMMENT ON COLUMN memory.memory_candidates.semantic_value_hash IS
    'SHA-256 of the canonical proposed value; the hash is safe for content-free traces.';
COMMENT ON COLUMN memory.memory_candidates.durability IS
    'Closed policy classification distinguishing session-only from long-term utility.';
COMMENT ON COLUMN memory.memory_candidates.policy_version IS
    'State-policy version that extracted and decided this candidate; zero is legacy Phase 1.';

CREATE INDEX memory_candidates_semantic_timeline_idx
ON memory.memory_candidates (
    workspace_id, contact_id, semantic_key, created_at DESC, memory_candidate_id
)
WHERE semantic_key IS NOT NULL;

ALTER TABLE memory.memory_records
ADD COLUMN semantic_key text
    CHECK (
        semantic_key IS NULL
        OR semantic_key ~ '^[a-z][a-z0-9._:-]{0,127}$'
    ),
ADD COLUMN semantic_value_hash text
    CHECK (
        semantic_value_hash IS NULL
        OR semantic_value_hash ~ '^[0-9a-f]{64}$'
    ),
ADD COLUMN reinforcement_count integer NOT NULL DEFAULT 0
    CHECK (reinforcement_count >= 0),
ADD COLUMN last_reinforced_at timestamp with time zone,
ADD CONSTRAINT memory_records_semantic_identity_check CHECK (
    (semantic_key IS NULL) = (semantic_value_hash IS NULL)
),
ADD CONSTRAINT memory_records_reinforcement_timestamp_check CHECK (
    (reinforcement_count = 0) = (last_reinforced_at IS NULL)
    AND (last_reinforced_at IS NULL OR last_reinforced_at >= created_at)
),
ADD CONSTRAINT memory_records_entity_bounds_check CHECK (
    entity_type IS NULL OR (
        pg_catalog.octet_length(entity_type) <= 100
        AND pg_catalog.octet_length(entity_reference) <= 200
    )
);

COMMENT ON COLUMN memory.memory_records.semantic_key IS
    'Bounded normalized fact identity; at most one matching record may be active per contact.';
COMMENT ON COLUMN memory.memory_records.semantic_value_hash IS
    'SHA-256 of the canonical active value used to distinguish reinforcement from correction.';
COMMENT ON COLUMN memory.memory_records.reinforcement_count IS
    'Count of independent evidence observations appended after initial creation.';
COMMENT ON COLUMN memory.memory_records.last_reinforced_at IS
    'Timestamp of the latest independent reinforcement, if any.';

CREATE UNIQUE INDEX memory_records_one_active_semantic_key
ON memory.memory_records (workspace_id, contact_id, semantic_key)
WHERE status = 'ACTIVE' AND semantic_key IS NOT NULL;

ALTER TABLE agent_runtime.state_processing_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_runtime.state_processing_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_runtime_state_processing_runs_owner_maintenance
ON agent_runtime.state_processing_runs
FOR ALL TO durbash_owner
USING (true)
WITH CHECK (true);
CREATE POLICY agent_runtime_state_processing_runs_tenant_access
ON agent_runtime.state_processing_runs
FOR ALL TO durbash_app, durbash_worker
USING (workspace_id = platform.current_workspace_id())
WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE crm.field_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.field_candidates FORCE ROW LEVEL SECURITY;
CREATE POLICY crm_field_candidates_owner_maintenance
ON crm.field_candidates
FOR ALL TO durbash_owner
USING (true)
WITH CHECK (true);
CREATE POLICY crm_field_candidates_tenant_access
ON crm.field_candidates
FOR ALL TO durbash_app, durbash_worker
USING (workspace_id = platform.current_workspace_id())
WITH CHECK (workspace_id = platform.current_workspace_id());

REVOKE ALL ON agent_runtime.state_processing_runs, crm.field_candidates
FROM PUBLIC, durbash_app, durbash_worker;

GRANT SELECT ON agent_runtime.state_processing_runs, crm.field_candidates
TO durbash_app;

GRANT SELECT, INSERT, UPDATE
ON agent_runtime.state_processing_runs, crm.field_candidates
TO durbash_worker;

CREATE FUNCTION agent_runtime.skip_state_processing_for_terminal_run()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_reason text;
BEGIN
    IF NEW.state_policy_version > 0
       AND NEW.status IN ('FAILED', 'LIMIT_REACHED', 'CANCELLED', 'ESCALATED')
       AND NEW.state_processing_status NOT IN ('COMPLETED', 'FAILED', 'SKIPPED') THEN
        v_reason := CASE
            WHEN NEW.failure_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
                THEN NEW.failure_code
            ELSE 'AGENT_RUN_TERMINAL_WITHOUT_RESPONSE'
        END;
        NEW.state_processing_status := 'SKIPPED';
        NEW.state_processing_trace := pg_catalog.jsonb_build_object(
            'policyVersion', NEW.state_policy_version,
            'outcome', 'SKIPPED',
            'reason', v_reason
        );
        NEW.state_processed_at := COALESCE(
            NEW.completed_at,
            pg_catalog.clock_timestamp()
        );
    END IF;
    RETURN NEW;
END
$function$;

ALTER FUNCTION agent_runtime.skip_state_processing_for_terminal_run()
    OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION agent_runtime.skip_state_processing_for_terminal_run()
    FROM PUBLIC, durbash_app, durbash_worker;

CREATE TRIGGER agent_runs_skip_state_processing
BEFORE UPDATE OF status ON agent_runtime.agent_runs
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION agent_runtime.skip_state_processing_for_terminal_run();

CREATE FUNCTION agent_runtime.fail_state_processing_on_dead_letter()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_agent_run_id uuid;
    v_completed_at timestamp with time zone := pg_catalog.clock_timestamp();
    v_failure_code text := CASE
        WHEN NEW.last_error ->> 'code' ~ '^[A-Z][A-Z0-9_]{0,127}$'
            THEN NEW.last_error ->> 'code'
        ELSE 'POST_TURN_DEAD_LETTER'
    END;
    v_attempt_count integer := CASE
        WHEN NEW.attempt_count < 1 THEN 1
        WHEN NEW.attempt_count > 1000 THEN 1000
        ELSE NEW.attempt_count
    END;
    v_trace jsonb;
BEGIN
    IF NEW.status <> 'DEAD_LETTER'
       OR NEW.queue_name <> 'post-turn'
       OR NEW.job_type <> 'memory.post_turn'
       OR NEW.payload_version <> 1
       OR NOT COALESCE(
           NEW.payload ->> 'agentRunId' ~
               '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
           false
       ) THEN
        RETURN NEW;
    END IF;

    v_agent_run_id := (NEW.payload ->> 'agentRunId')::uuid;
    v_trace := pg_catalog.jsonb_build_object(
        'policyVersion', 1,
        'outcome', 'FAILED',
        'failureCode', v_failure_code,
        'attemptCount', v_attempt_count,
        'attemptCountCapped', NEW.attempt_count > 1000
    );

    INSERT INTO agent_runtime.state_processing_runs (
        workspace_id,
        state_processing_run_id,
        agent_run_id,
        policy_version,
        extractor_version,
        status,
        attempt_count,
        decision_trace,
        started_at,
        completed_at
    )
    SELECT NEW.workspace_id,
           uuidv7(),
           run.agent_run_id,
           run.state_policy_version,
           'deterministic-state-extractor-v1',
           'FAILED',
           v_attempt_count,
           v_trace,
           CASE
               WHEN NEW.created_at <= v_completed_at THEN NEW.created_at
               ELSE v_completed_at
           END,
           v_completed_at
    FROM agent_runtime.agent_runs AS run
    WHERE run.workspace_id = NEW.workspace_id
      AND run.agent_run_id = v_agent_run_id
      AND run.state_policy_version = 1
    ON CONFLICT (workspace_id, agent_run_id) DO UPDATE
    SET status = 'FAILED',
        attempt_count = EXCLUDED.attempt_count,
        decision_trace = EXCLUDED.decision_trace,
        completed_at = CASE
            WHEN agent_runtime.state_processing_runs.started_at
                 > EXCLUDED.completed_at
                THEN agent_runtime.state_processing_runs.started_at
            ELSE EXCLUDED.completed_at
        END
    WHERE agent_runtime.state_processing_runs.status <> 'COMPLETED';

    UPDATE agent_runtime.agent_runs AS run
    SET state_processing_status = 'FAILED',
        state_processing_trace = v_trace,
        state_processed_at = v_completed_at
    WHERE run.workspace_id = NEW.workspace_id
      AND run.agent_run_id = v_agent_run_id
      AND run.state_policy_version = 1
      AND run.state_processing_status <> 'COMPLETED';

    RETURN NEW;
END
$function$;

ALTER FUNCTION agent_runtime.fail_state_processing_on_dead_letter()
    OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION agent_runtime.fail_state_processing_on_dead_letter()
    FROM PUBLIC, durbash_app, durbash_worker;

CREATE TRIGGER jobs_fail_state_processing_on_dead_letter
AFTER UPDATE OF status ON infra.jobs
FOR EACH ROW
WHEN (
    OLD.status IS DISTINCT FROM NEW.status
    AND NEW.status = 'DEAD_LETTER'
)
EXECUTE FUNCTION agent_runtime.fail_state_processing_on_dead_letter();
