-- Migration 0026: preserve the least-privilege definer boundary for job fences.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

-- Migration 0010 intentionally removed direct UPDATE on infra.jobs from the
-- worker. These narrow functions therefore execute as their owner while still
-- requiring tenant context, worker identity, lease version, and lease expiry.
ALTER FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb)
    SECURITY DEFINER;
ALTER FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    SECURITY DEFINER;

REVOKE ALL ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb)
    FROM PUBLIC, durbash_app;
REVOKE ALL ON FUNCTION infra.fail_job(
    uuid,
    uuid,
    text,
    bigint,
    text,
    timestamp with time zone
) FROM PUBLIC, durbash_app;
GRANT EXECUTE ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb)
    TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.fail_job(
    uuid,
    uuid,
    text,
    bigint,
    text,
    timestamp with time zone
) TO durbash_worker;
