-- Migration 0007: narrow, concurrency-safe worker claim entry points.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE FUNCTION infra.claim_jobs(
    p_worker_id text,
    p_queue_name text,
    p_batch_size integer DEFAULT 25,
    p_lease_duration interval DEFAULT interval '5 minutes'
)
RETURNS SETOF infra.jobs
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_now timestamp with time zone := pg_catalog.clock_timestamp();
BEGIN
    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'worker_id must contain 1 to 128 characters';
    END IF;

    IF p_queue_name IS NULL
       OR pg_catalog.btrim(p_queue_name) = ''
       OR pg_catalog.length(p_queue_name) > 128 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'queue_name must contain 1 to 128 characters';
    END IF;

    IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 100 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'batch_size must be between 1 and 100';
    END IF;

    IF p_lease_duration IS NULL
       OR p_lease_duration < interval '1 second'
       OR p_lease_duration > interval '15 minutes' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'lease_duration must be between 1 second and 15 minutes';
    END IF;

    RETURN QUERY
    WITH candidates AS (
        SELECT job.workspace_id, job.job_id
        FROM infra.jobs AS job
        WHERE job.queue_name = p_queue_name
          AND job.available_at <= v_now
          AND job.attempt_count < job.max_attempts
          AND (
              job.status IN ('QUEUED', 'FAILED')
              OR (
                  job.status = 'RUNNING'
                  AND COALESCE(job.lease_until, '-infinity'::timestamp with time zone) <= v_now
              )
          )
        ORDER BY job.priority ASC, job.available_at ASC, job.created_at ASC, job.job_id ASC
        FOR UPDATE OF job SKIP LOCKED
        LIMIT p_batch_size
    )
    UPDATE infra.jobs AS job
       SET status = 'RUNNING',
           attempt_count = job.attempt_count + 1,
           leased_at = v_now,
           lease_until = v_now + LEAST(
               p_lease_duration,
               pg_catalog.make_interval(secs => job.timeout_seconds)
           ),
           lease_owner = p_worker_id,
           lease_version = job.lease_version + 1,
           completed_at = NULL
      FROM candidates
     WHERE job.workspace_id = candidates.workspace_id
       AND job.job_id = candidates.job_id
    RETURNING job.*;
END
$function$;

ALTER FUNCTION infra.claim_jobs(text, text, integer, interval) OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.claim_jobs(text, text, integer, interval) FROM PUBLIC;

COMMENT ON FUNCTION infra.claim_jobs(text, text, integer, interval) IS
    'Claims due jobs across tenants with UPDATE ... FOR UPDATE SKIP LOCKED. Validates bounded worker input and lease duration.';

CREATE FUNCTION infra.claim_outbox_events(
    p_worker_id text,
    p_batch_size integer DEFAULT 50,
    p_lease_duration interval DEFAULT interval '30 seconds'
)
RETURNS SETOF infra.outbox_events
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_now timestamp with time zone := pg_catalog.clock_timestamp();
BEGIN
    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'worker_id must contain 1 to 128 characters';
    END IF;

    IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 100 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'batch_size must be between 1 and 100';
    END IF;

    IF p_lease_duration IS NULL
       OR p_lease_duration < interval '1 second'
       OR p_lease_duration > interval '15 minutes' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'lease_duration must be between 1 second and 15 minutes';
    END IF;

    RETURN QUERY
    WITH candidates AS (
        SELECT event.workspace_id, event.event_id
        FROM infra.outbox_events AS event
        WHERE event.available_at <= v_now
          AND event.attempt_count < event.max_attempts
          AND (
              event.status IN ('PENDING', 'FAILED')
              OR (
                  event.status = 'PROCESSING'
                  AND COALESCE(event.lease_until, '-infinity'::timestamp with time zone) <= v_now
              )
          )
        ORDER BY event.available_at ASC, event.created_at ASC, event.event_id ASC
        FOR UPDATE OF event SKIP LOCKED
        LIMIT p_batch_size
    )
    UPDATE infra.outbox_events AS event
       SET status = 'PROCESSING',
           attempt_count = event.attempt_count + 1,
           leased_at = v_now,
           lease_until = v_now + p_lease_duration,
           lease_owner = p_worker_id,
           lease_version = event.lease_version + 1,
           published_at = NULL
      FROM candidates
     WHERE event.workspace_id = candidates.workspace_id
       AND event.event_id = candidates.event_id
    RETURNING event.*;
END
$function$;

ALTER FUNCTION infra.claim_outbox_events(text, integer, interval) OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.claim_outbox_events(text, integer, interval) FROM PUBLIC;

COMMENT ON FUNCTION infra.claim_outbox_events(text, integer, interval) IS
    'Claims due outbox rows across tenants with UPDATE ... FOR UPDATE SKIP LOCKED and a bounded lease.';

-- Completion functions run as the worker (not as the owner), and therefore
-- require the worker to re-enter the row's tenant context first. The
-- lease_version predicate is a fencing token: a stale worker cannot complete a
-- row after another worker has reclaimed it.
CREATE FUNCTION infra.complete_job(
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
       AND job.lease_version = p_lease_version;

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

ALTER FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) FROM PUBLIC;

COMMENT ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) IS
    'Completes one tenant-scoped RUNNING job only when worker identity and lease fencing token still match.';

CREATE FUNCTION infra.complete_outbox_event(
    p_workspace_id uuid,
    p_event_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_publish_reference text DEFAULT NULL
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
            MESSAGE = 'outbox completion workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid outbox completion fence';
    END IF;

    UPDATE infra.outbox_events AS event
       SET status = 'PUBLISHED',
           published_at = pg_catalog.clock_timestamp(),
           completed_at = pg_catalog.clock_timestamp(),
           publish_reference = p_publish_reference,
           lease_owner = NULL,
           lease_until = NULL
     WHERE event.workspace_id = p_workspace_id
       AND event.event_id = p_event_id
       AND event.status = 'PROCESSING'
       AND event.lease_owner = p_worker_id
       AND event.lease_version = p_lease_version;

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

ALTER FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) FROM PUBLIC;

COMMENT ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) IS
    'Publishes one tenant-scoped PROCESSING outbox event only when worker identity and lease fencing token still match.';

CREATE FUNCTION infra.fail_job(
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
       AND job.lease_version = p_lease_version;

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

ALTER FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.fail_job(
    uuid,
    uuid,
    text,
    bigint,
    text,
    timestamp with time zone
) FROM PUBLIC;

COMMENT ON FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone) IS
    'Fails one fenced RUNNING job; schedules retry or moves the exhausted job to DEAD_LETTER.';

CREATE FUNCTION infra.fail_outbox_event(
    p_workspace_id uuid,
    p_event_id uuid,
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
            MESSAGE = 'outbox failure workspace does not match tenant context';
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
            MESSAGE = 'invalid outbox failure fence or retry metadata';
    END IF;

    UPDATE infra.outbox_events AS event
       SET status = CASE
               WHEN event.attempt_count >= event.max_attempts THEN 'DEAD_LETTER'
               ELSE 'FAILED'
           END,
           available_at = p_available_at,
           last_error = pg_catalog.jsonb_build_object('code', p_error_code),
           completed_at = CASE
               WHEN event.attempt_count >= event.max_attempts
                   THEN pg_catalog.clock_timestamp()
               ELSE NULL
           END,
           lease_owner = NULL,
           lease_until = NULL
     WHERE event.workspace_id = p_workspace_id
       AND event.event_id = p_event_id
       AND event.status = 'PROCESSING'
       AND event.lease_owner = p_worker_id
       AND event.lease_version = p_lease_version;

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

ALTER FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone)
    OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.fail_outbox_event(
    uuid,
    uuid,
    text,
    bigint,
    text,
    timestamp with time zone
) FROM PUBLIC;

COMMENT ON FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone) IS
    'Fails one fenced PROCESSING outbox event; schedules retry or moves the exhausted event to DEAD_LETTER.';
