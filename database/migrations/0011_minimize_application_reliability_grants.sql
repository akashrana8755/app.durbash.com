-- Migration 0011: reduce the API role to its exact Phase 0 reliability grants.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

REVOKE ALL ON
    infra.idempotency_keys,
    infra.inbox_receipts,
    infra.outbox_events,
    infra.jobs
FROM durbash_app;

GRANT SELECT, INSERT, UPDATE ON infra.idempotency_keys TO durbash_app;
GRANT SELECT, INSERT ON infra.outbox_events, infra.jobs TO durbash_app;

COMMENT ON TABLE infra.idempotency_keys IS
    '@tenant Durable replay record. API may reserve/complete keys but cannot delete them.';
COMMENT ON TABLE infra.inbox_receipts IS
    '@tenant Exactly-once receipt boundary; API has no direct Phase 0 capability.';
