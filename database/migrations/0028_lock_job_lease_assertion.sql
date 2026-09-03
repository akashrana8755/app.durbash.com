-- Migration 0028: hold the asserted job lease stable for the transaction.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE OR REPLACE FUNCTION infra.assert_job_lease(
    p_workspace_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_locked_job_id uuid;
    v_locked_lease_until timestamp with time zone;
BEGIN
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'job fence workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid job fence';
    END IF;

    -- The row lock is held until transaction end. A successful assertion and
    -- the domain writes it fences therefore cannot race a reclaim, completion,
    -- failure, or cancellation that changes ownership of the same job.
    SELECT job.job_id,
           job.lease_until
      INTO v_locked_job_id,
           v_locked_lease_until
      FROM infra.jobs AS job
     WHERE job.workspace_id = p_workspace_id
       AND job.job_id = p_job_id
       AND job.status = 'RUNNING'
       AND job.lease_owner = p_worker_id
       AND job.lease_version = p_lease_version
       AND job.lease_until > pg_catalog.clock_timestamp()
    FOR UPDATE OF job;

    -- Recheck wall-clock expiry after acquiring the lock. The first predicate
    -- can be evaluated before waiting on a concurrent row locker.
    IF NOT FOUND
       OR v_locked_lease_until IS NULL
       OR v_locked_lease_until <= pg_catalog.clock_timestamp() THEN
        RAISE EXCEPTION USING
            ERRCODE = '40001',
            MESSAGE = 'job lease is no longer current';
    END IF;
END
$function$;

ALTER FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint)
    OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint)
    FROM PUBLIC, durbash_app;
GRANT EXECUTE ON FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint)
    TO durbash_worker;

COMMENT ON FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint) IS
    'Fails unless the tenant job is RUNNING under the supplied unexpired worker fence.';
