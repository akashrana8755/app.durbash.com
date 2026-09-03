-- Migration 0032: bounded reliability payloads and product-read performance indexes.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE infra.jobs
    ADD CONSTRAINT jobs_payload_size_check
    CHECK (pg_catalog.octet_length(payload::text) <= 65536) NOT VALID;

ALTER TABLE infra.outbox_events
    ADD CONSTRAINT outbox_events_payload_size_check
    CHECK (pg_catalog.octet_length(payload::text) <= 65536) NOT VALID;

ALTER TABLE infra.jobs VALIDATE CONSTRAINT jobs_payload_size_check;
ALTER TABLE infra.outbox_events VALIDATE CONSTRAINT outbox_events_payload_size_check;

CREATE INDEX contacts_product_timeline_idx
ON crm.contacts (workspace_id, created_at, contact_id);

CREATE INDEX conversations_product_timeline_idx
ON conversation.conversations (workspace_id, updated_at DESC, conversation_id);

CREATE INDEX jobs_workspace_status_age_idx
ON infra.jobs (workspace_id, status, available_at, created_at, job_id)
WHERE status IN ('QUEUED', 'RUNNING', 'FAILED', 'DEAD_LETTER');

CREATE INDEX outbox_events_workspace_status_age_idx
ON infra.outbox_events (workspace_id, status, available_at, created_at, event_id)
WHERE status IN ('PENDING', 'PROCESSING', 'FAILED', 'DEAD_LETTER');

COMMENT ON CONSTRAINT jobs_payload_size_check ON infra.jobs IS
    'Bounds durable job payloads to 64 KiB at the storage trust boundary.';
COMMENT ON CONSTRAINT outbox_events_payload_size_check ON infra.outbox_events IS
    'Bounds durable event payloads to 64 KiB at the storage trust boundary.';
