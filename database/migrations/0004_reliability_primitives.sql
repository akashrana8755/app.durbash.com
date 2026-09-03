-- Migration 0004: idempotency, inbox/outbox, and durable background jobs.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE infra.idempotency_keys (
    workspace_id uuid NOT NULL,
    scope text NOT NULL CHECK (pg_catalog.btrim(scope) <> ''),
    idempotency_key text NOT NULL CHECK (pg_catalog.btrim(idempotency_key) <> ''),
    request_hash text NOT NULL
        CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'IN_PROGRESS'
        CHECK (status IN (
            'IN_PROGRESS',
            'SUCCEEDED',
            'FAILED_RETRYABLE',
            'FAILED_FINAL',
            'RECONCILIATION_REQUIRED'
        )),
    resource_type text,
    resource_id text,
    response_status integer CHECK (response_status BETWEEN 100 AND 599),
    response_headers jsonb
        CHECK (response_headers IS NULL OR pg_catalog.jsonb_typeof(response_headers) = 'object'),
    response_body jsonb,
    lease_owner text,
    lease_until timestamp with time zone,
    result_reference text,
    error_code text,
    completed_at timestamp with time zone,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, scope, idempotency_key),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    CHECK (expires_at > created_at),
    CHECK (status <> 'SUCCEEDED' OR completed_at IS NOT NULL),
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

COMMENT ON TABLE infra.idempotency_keys IS
    '@tenant Durable replay record. request_hash detects reuse of a key with different input.';

CREATE INDEX idempotency_keys_expiry_idx
ON infra.idempotency_keys (expires_at);

CREATE INDEX idempotency_keys_lease_idx
ON infra.idempotency_keys (lease_until)
WHERE status IN ('IN_PROGRESS', 'FAILED_RETRYABLE', 'RECONCILIATION_REQUIRED');

CREATE TRIGGER idempotency_keys_touch_updated_at
BEFORE UPDATE ON infra.idempotency_keys
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE infra.inbox_receipts (
    workspace_id uuid NOT NULL,
    consumer_name text NOT NULL CHECK (pg_catalog.btrim(consumer_name) <> ''),
    message_id text NOT NULL CHECK (pg_catalog.btrim(message_id) <> ''),
    payload_fingerprint text
        CHECK (payload_fingerprint IS NULL OR payload_fingerprint ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'RECEIVED'
        CHECK (status IN ('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED')),
    first_received_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    processed_at timestamp with time zone,
    last_error jsonb,
    PRIMARY KEY (workspace_id, consumer_name, message_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    CHECK (status <> 'PROCESSED' OR processed_at IS NOT NULL)
);

COMMENT ON TABLE infra.inbox_receipts IS '@tenant Exactly-once receipt boundary for at-least-once inputs.';

CREATE INDEX inbox_receipts_processing_idx
ON infra.inbox_receipts (workspace_id, consumer_name, first_received_at)
WHERE status IN ('RECEIVED', 'FAILED');

CREATE TABLE infra.outbox_events (
    workspace_id uuid NOT NULL,
    event_id uuid NOT NULL DEFAULT uuidv7(),
    event_version integer NOT NULL DEFAULT 1 CHECK (event_version >= 1),
    event_type text NOT NULL CHECK (pg_catalog.btrim(event_type) <> ''),
    aggregate_type text NOT NULL CHECK (pg_catalog.btrim(aggregate_type) <> ''),
    aggregate_id text NOT NULL CHECK (pg_catalog.btrim(aggregate_id) <> ''),
    aggregate_version bigint NOT NULL CHECK (aggregate_version >= 1),
    trace_id text,
    correlation_id text,
    causation_id text,
    payload jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(payload) = 'object'),
    headers jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(headers) = 'object'),
    dedupe_key text,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED', 'DEAD_LETTER')),
    available_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts integer NOT NULL DEFAULT 10 CHECK (max_attempts > 0),
    leased_at timestamp with time zone,
    lease_owner text,
    lease_until timestamp with time zone,
    lease_version bigint NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
    published_at timestamp with time zone,
    completed_at timestamp with time zone,
    publish_reference text,
    last_error jsonb,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, event_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    CHECK (attempt_count <= max_attempts),
    CHECK (status <> 'PUBLISHED' OR published_at IS NOT NULL),
    CHECK (status <> 'DEAD_LETTER' OR completed_at IS NOT NULL),
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

COMMENT ON TABLE infra.outbox_events IS '@tenant Transactional outbox with lease-based dispatch.';

CREATE UNIQUE INDEX outbox_events_dedupe_unique
ON infra.outbox_events (workspace_id, dedupe_key)
WHERE dedupe_key IS NOT NULL;

CREATE INDEX outbox_events_claim_idx
ON infra.outbox_events (available_at, created_at, workspace_id, event_id)
WHERE status IN ('PENDING', 'FAILED', 'PROCESSING');

CREATE TRIGGER outbox_events_touch_updated_at
BEFORE UPDATE ON infra.outbox_events
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE infra.jobs (
    workspace_id uuid NOT NULL,
    job_id uuid NOT NULL DEFAULT uuidv7(),
    queue_name text NOT NULL CHECK (pg_catalog.btrim(queue_name) <> ''),
    partition_key text NOT NULL DEFAULT 'default'
        CHECK (pg_catalog.btrim(partition_key) <> ''),
    job_type text NOT NULL CHECK (pg_catalog.btrim(job_type) <> ''),
    payload_version integer NOT NULL DEFAULT 1 CHECK (payload_version >= 1),
    payload jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(payload) = 'object'),
    dedupe_key text,
    status text NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'DEAD_LETTER', 'CANCELLED')),
    priority smallint NOT NULL DEFAULT 100,
    available_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
    timeout_seconds integer NOT NULL DEFAULT 300
        CHECK (timeout_seconds BETWEEN 1 AND 86400),
    leased_at timestamp with time zone,
    lease_owner text,
    lease_until timestamp with time zone,
    lease_version bigint NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
    result jsonb,
    last_error jsonb,
    completed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, job_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    CHECK (attempt_count <= max_attempts),
    CHECK (status NOT IN ('SUCCEEDED', 'DEAD_LETTER', 'CANCELLED') OR completed_at IS NOT NULL),
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

COMMENT ON TABLE infra.jobs IS '@tenant Durable lease-based background job queue.';

CREATE UNIQUE INDEX jobs_dedupe_unique
ON infra.jobs (workspace_id, queue_name, dedupe_key)
WHERE dedupe_key IS NOT NULL;

CREATE INDEX jobs_claim_idx
ON infra.jobs (queue_name, priority, available_at, created_at, workspace_id, job_id)
WHERE status IN ('QUEUED', 'FAILED', 'RUNNING');

CREATE TRIGGER jobs_touch_updated_at
BEFORE UPDATE ON infra.jobs
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
