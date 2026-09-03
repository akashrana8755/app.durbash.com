-- Migration 0009: dead-letter work whose final claimed lease expired.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE OR REPLACE FUNCTION infra.claim_jobs(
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

    -- A worker can crash after claiming its last allowed attempt. Such a row
    -- cannot be claimed again without violating attempt_count <= max_attempts,
    -- so the next polling worker terminalizes the expired lease first.
    UPDATE infra.jobs AS job
       SET status = 'DEAD_LETTER',
           completed_at = v_now,
           last_error = pg_catalog.jsonb_build_object(
               'code',
               'LEASE_EXPIRED_AFTER_FINAL_ATTEMPT'
           ),
           lease_owner = NULL,
           lease_until = NULL
     WHERE job.queue_name = p_queue_name
       AND job.status = 'RUNNING'
       AND COALESCE(
               job.lease_until,
               '-infinity'::timestamp with time zone
           ) <= v_now
       AND job.attempt_count >= job.max_attempts;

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
                  AND COALESCE(
                      job.lease_until,
                      '-infinity'::timestamp with time zone
                  ) <= v_now
              )
          )
        ORDER BY job.priority ASC, job.available_at ASC,
                 job.created_at ASC, job.job_id ASC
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
GRANT EXECUTE ON FUNCTION infra.claim_jobs(text, text, integer, interval) TO durbash_worker;

COMMENT ON FUNCTION infra.claim_jobs(text, text, integer, interval) IS
    'Dead-letters expired final attempts, then claims due jobs with SKIP LOCKED and bounded leases.';

CREATE OR REPLACE FUNCTION infra.claim_outbox_events(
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

    UPDATE infra.outbox_events AS event
       SET status = 'DEAD_LETTER',
           completed_at = v_now,
           last_error = pg_catalog.jsonb_build_object(
               'code',
               'LEASE_EXPIRED_AFTER_FINAL_ATTEMPT'
           ),
           lease_owner = NULL,
           lease_until = NULL
     WHERE event.status = 'PROCESSING'
       AND COALESCE(
               event.lease_until,
               '-infinity'::timestamp with time zone
           ) <= v_now
       AND event.attempt_count >= event.max_attempts;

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
                  AND COALESCE(
                      event.lease_until,
                      '-infinity'::timestamp with time zone
                  ) <= v_now
              )
          )
        ORDER BY event.available_at ASC, event.created_at ASC,
                 event.event_id ASC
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
GRANT EXECUTE ON FUNCTION infra.claim_outbox_events(text, integer, interval) TO durbash_worker;

COMMENT ON FUNCTION infra.claim_outbox_events(text, integer, interval) IS
    'Dead-letters expired final attempts, then claims due outbox events with SKIP LOCKED and bounded leases.';
