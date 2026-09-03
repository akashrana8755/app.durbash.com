-- Migration 0019: curated relationship memory and deterministic post-turn candidates.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE memory.memory_records (
    workspace_id uuid NOT NULL,
    memory_id uuid NOT NULL DEFAULT uuidv7(),
    contact_id uuid NOT NULL,
    kind text NOT NULL
        CHECK (kind IN ('SUMMARY', 'EPISODIC', 'SEMANTIC_RELATIONSHIP')),
    content text NOT NULL
        CHECK (pg_catalog.btrim(content) <> '')
        CHECK (pg_catalog.octet_length(content) <= 16384),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'SUPERSEDED', 'RETRACTED', 'EXPIRED')),
    confidence numeric(5,4) NOT NULL DEFAULT 1
        CHECK (confidence >= 0 AND confidence <= 1),
    importance smallint NOT NULL DEFAULT 50 CHECK (importance BETWEEN 0 AND 100),
    sensitivity text NOT NULL DEFAULT 'INTERNAL'
        CHECK (sensitivity IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')),
    entity_type text,
    entity_reference text,
    evidence_type text NOT NULL CHECK (pg_catalog.btrim(evidence_type) <> ''),
    evidence_id text NOT NULL CHECK (pg_catalog.btrim(evidence_id) <> ''),
    source_agent_run_id uuid,
    supersedes_memory_id uuid,
    expires_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, memory_id),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, source_agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, supersedes_memory_id)
        REFERENCES memory.memory_records (workspace_id, memory_id) ON DELETE RESTRICT,
    CHECK ((entity_type IS NULL) = (entity_reference IS NULL)),
    CHECK (entity_type IS NULL OR pg_catalog.btrim(entity_type) <> ''),
    CHECK (entity_reference IS NULL OR pg_catalog.btrim(entity_reference) <> ''),
    CHECK (supersedes_memory_id IS NULL OR supersedes_memory_id <> memory_id),
    CHECK (expires_at IS NULL OR expires_at > created_at)
);

COMMENT ON TABLE memory.memory_records IS
    '@tenant Curated relationship intelligence with evidence, confidence, sensitivity, and lifecycle.';

CREATE INDEX memory_records_contact_active_idx
ON memory.memory_records (
    workspace_id, contact_id, importance DESC, confidence DESC, created_at DESC, memory_id
)
WHERE status = 'ACTIVE';

CREATE INDEX memory_records_entity_active_idx
ON memory.memory_records (workspace_id, contact_id, entity_type, entity_reference, memory_id)
WHERE status = 'ACTIVE' AND entity_reference IS NOT NULL;

CREATE TRIGGER memory_records_touch_updated_at
BEFORE UPDATE ON memory.memory_records
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE memory.memory_evidence (
    workspace_id uuid NOT NULL,
    memory_evidence_id uuid NOT NULL DEFAULT uuidv7(),
    memory_id uuid NOT NULL,
    evidence_type text NOT NULL CHECK (pg_catalog.btrim(evidence_type) <> ''),
    evidence_id text NOT NULL CHECK (pg_catalog.btrim(evidence_id) <> ''),
    excerpt text CHECK (excerpt IS NULL OR pg_catalog.octet_length(excerpt) <= 2048),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, memory_evidence_id),
    UNIQUE (workspace_id, memory_id, evidence_type, evidence_id),
    FOREIGN KEY (workspace_id, memory_id)
        REFERENCES memory.memory_records (workspace_id, memory_id) ON DELETE RESTRICT
);

COMMENT ON TABLE memory.memory_evidence IS
    '@tenant Append-only evidence links for curated memories.';

CREATE TABLE memory.conversation_summaries (
    workspace_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    summary text NOT NULL
        CHECK (pg_catalog.btrim(summary) <> '')
        CHECK (pg_catalog.octet_length(summary) <= 16384),
    through_sequence bigint NOT NULL CHECK (through_sequence >= 0),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    source_agent_run_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, conversation_id),
    FOREIGN KEY (workspace_id, conversation_id)
        REFERENCES conversation.conversations (workspace_id, conversation_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, source_agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT
);

COMMENT ON TABLE memory.conversation_summaries IS
    '@tenant Bounded replaceable conversation summary with sequence and optimistic version.';

CREATE TRIGGER conversation_summaries_touch_updated_at
BEFORE UPDATE ON memory.conversation_summaries
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE memory.memory_candidates (
    workspace_id uuid NOT NULL,
    memory_candidate_id uuid NOT NULL DEFAULT uuidv7(),
    contact_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    source_agent_run_id uuid NOT NULL,
    proposed_kind text NOT NULL
        CHECK (proposed_kind IN ('EPISODIC', 'SEMANTIC_RELATIONSHIP')),
    proposed_content text NOT NULL
        CHECK (pg_catalog.btrim(proposed_content) <> '')
        CHECK (pg_catalog.octet_length(proposed_content) <= 16384),
    evidence_type text NOT NULL CHECK (pg_catalog.btrim(evidence_type) <> ''),
    evidence_id text NOT NULL CHECK (pg_catalog.btrim(evidence_id) <> ''),
    confidence numeric(5,4) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    dedupe_key text NOT NULL CHECK (pg_catalog.btrim(dedupe_key) <> ''),
    status text NOT NULL DEFAULT 'CANDIDATE'
        CHECK (status IN ('CANDIDATE', 'ACCEPTED', 'REJECTED', 'DUPLICATE')),
    decision_reason text,
    accepted_memory_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    decided_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, memory_candidate_id),
    UNIQUE (workspace_id, contact_id, dedupe_key),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, conversation_id)
        REFERENCES conversation.conversations (workspace_id, conversation_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, source_agent_run_id)
        REFERENCES agent_runtime.agent_runs (workspace_id, agent_run_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, accepted_memory_id)
        REFERENCES memory.memory_records (workspace_id, memory_id) ON DELETE RESTRICT,
    CHECK ((status = 'ACCEPTED') = (accepted_memory_id IS NOT NULL)),
    CHECK ((status = 'CANDIDATE') = (decided_at IS NULL)),
    CHECK (decision_reason IS NULL OR pg_catalog.btrim(decision_reason) <> '')
);

COMMENT ON TABLE memory.memory_candidates IS
    '@tenant Deterministic post-turn memory proposals and their auditable policy decisions.';

CREATE INDEX memory_candidates_pending_idx
ON memory.memory_candidates (workspace_id, created_at, memory_candidate_id)
WHERE status = 'CANDIDATE';

CREATE TRIGGER memory_candidates_touch_updated_at
BEFORE UPDATE ON memory.memory_candidates
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
