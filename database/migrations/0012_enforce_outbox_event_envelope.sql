-- Migration 0012: make the durable outbox satisfy the public event envelope.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE infra.outbox_events
    ADD COLUMN occurred_at timestamp with time zone;

UPDATE infra.outbox_events
SET occurred_at = created_at,
    trace_id = CASE
        WHEN trace_id IS NULL
          OR trace_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN uuidv7()::text
        ELSE trace_id
    END,
    correlation_id = CASE
        WHEN correlation_id IS NULL OR pg_catalog.btrim(correlation_id) = ''
        THEN event_id::text
        ELSE correlation_id
    END;

ALTER TABLE infra.outbox_events
    ALTER COLUMN occurred_at SET DEFAULT pg_catalog.clock_timestamp(),
    ALTER COLUMN occurred_at SET NOT NULL,
    ALTER COLUMN trace_id SET NOT NULL,
    ALTER COLUMN correlation_id SET NOT NULL,
    ADD CONSTRAINT outbox_events_trace_id_uuid_check CHECK (
        trace_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ),
    ADD CONSTRAINT outbox_events_correlation_id_not_blank CHECK (
        pg_catalog.btrim(correlation_id) <> ''
    ),
    ADD CONSTRAINT outbox_events_causation_id_not_blank CHECK (
        causation_id IS NULL OR pg_catalog.btrim(causation_id) <> ''
    );

COMMENT ON COLUMN infra.outbox_events.occurred_at IS
    'Immutable business-event time exposed in the versioned event envelope.';
