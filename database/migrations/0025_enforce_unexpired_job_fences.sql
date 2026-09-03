-- Migration 0025: make lease expiry part of job completion and failure fences.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE OR REPLACE FUNCTION infra.complete_job(
    p_workspace_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_result jsonb DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_updated_count integer;
BEGIN
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'job completion workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid job completion fence';
    END IF;

    UPDATE infra.jobs AS job
       SET status = 'SUCCEEDED',
           result = p_result,
           completed_at = pg_catalog.clock_timestamp(),
           lease_owner = NULL,
           lease_until = NULL
     WHERE job.workspace_id = p_workspace_id
       AND job.job_id = p_job_id
       AND job.status = 'RUNNING'
       AND job.lease_owner = p_worker_id
       AND job.lease_version = p_lease_version
       AND job.lease_until > pg_catalog.clock_timestamp();

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

CREATE OR REPLACE FUNCTION infra.fail_job(
    p_workspace_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_error_code text,
    p_available_at timestamp with time zone
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_updated_count integer;
BEGIN
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'job failure workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1
       OR p_error_code IS NULL
       OR pg_catalog.btrim(p_error_code) = ''
       OR pg_catalog.length(p_error_code) > 128
       OR p_available_at IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid job failure fence or retry metadata';
    END IF;

    UPDATE infra.jobs AS job
       SET status = CASE
               WHEN job.attempt_count >= job.max_attempts THEN 'DEAD_LETTER'
               ELSE 'FAILED'
           END,
           available_at = p_available_at,
           last_error = pg_catalog.jsonb_build_object('code', p_error_code),
           completed_at = CASE
               WHEN job.attempt_count >= job.max_attempts
                   THEN pg_catalog.clock_timestamp()
               ELSE NULL
           END,
           lease_owner = NULL,
           lease_until = NULL
     WHERE job.workspace_id = p_workspace_id
       AND job.job_id = p_job_id
       AND job.status = 'RUNNING'
       AND job.lease_owner = p_worker_id
       AND job.lease_version = p_lease_version
       AND job.lease_until > pg_catalog.clock_timestamp();

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

ALTER FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb)
    OWNER TO durbash_owner;
ALTER FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    OWNER TO durbash_owner;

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

COMMENT ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) IS
    'Completes one tenant RUNNING job only under the matching unexpired worker lease fence.';
COMMENT ON FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone) IS
    'Fails one tenant RUNNING job only under the matching unexpired worker lease fence.';
