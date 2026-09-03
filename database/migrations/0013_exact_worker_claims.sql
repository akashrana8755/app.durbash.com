-- Migration 0013: worker-only exact-ID claim entry points.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE FUNCTION infra.claim_job_by_id(
    p_worker_id text,
    p_queue_name text,
    p_workspace_id uuid,
    p_job_id uuid,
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

    IF p_workspace_id IS NULL OR p_job_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'workspace_id and job_id are required';
    END IF;

    IF p_lease_duration IS NULL
       OR p_lease_duration < interval '1 second'
       OR p_lease_duration > interval '15 minutes' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'lease_duration must be between 1 second and 15 minutes';
    END IF;

    UPDATE infra.jobs AS job
       SET status = 'DEAD_LETTER',
           completed_at = v_now,
           last_error = pg_catalog.jsonb_build_object(
               'code',
               'LEASE_EXPIRED_AFTER_FINAL_ATTEMPT'
           ),
           lease_owner = NULL,
           lease_until = NULL
     WHERE job.workspace_id = p_workspace_id
       AND job.job_id = p_job_id
       AND job.queue_name = p_queue_name
       AND job.status = 'RUNNING'
       AND COALESCE(
               job.lease_until,
               '-infinity'::timestamp with time zone
           ) <= v_now
       AND job.attempt_count >= job.max_attempts;

    RETURN QUERY
    WITH candidate AS (
        SELECT job.workspace_id, job.job_id
        FROM infra.jobs AS job
        WHERE job.workspace_id = p_workspace_id
          AND job.job_id = p_job_id
          AND job.queue_name = p_queue_name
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
        FOR UPDATE OF job SKIP LOCKED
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
      FROM candidate
     WHERE job.workspace_id = candidate.workspace_id
       AND job.job_id = candidate.job_id
    RETURNING job.*;
END
$function$;

CREATE FUNCTION infra.claim_outbox_event_by_id(
    p_worker_id text,
    p_workspace_id uuid,
    p_event_id uuid,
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

    IF p_workspace_id IS NULL OR p_event_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'workspace_id and event_id are required';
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
     WHERE event.workspace_id = p_workspace_id
       AND event.event_id = p_event_id
       AND event.status = 'PROCESSING'
       AND COALESCE(
               event.lease_until,
               '-infinity'::timestamp with time zone
           ) <= v_now
       AND event.attempt_count >= event.max_attempts;

    RETURN QUERY
    WITH candidate AS (
        SELECT event.workspace_id, event.event_id
        FROM infra.outbox_events AS event
        WHERE event.workspace_id = p_workspace_id
          AND event.event_id = p_event_id
          AND event.available_at <= v_now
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
        FOR UPDATE OF event SKIP LOCKED
    )
    UPDATE infra.outbox_events AS event
       SET status = 'PROCESSING',
           attempt_count = event.attempt_count + 1,
           leased_at = v_now,
           lease_until = v_now + p_lease_duration,
           lease_owner = p_worker_id,
           lease_version = event.lease_version + 1,
           published_at = NULL
      FROM candidate
     WHERE event.workspace_id = candidate.workspace_id
       AND event.event_id = candidate.event_id
    RETURNING event.*;
END
$function$;

ALTER FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval)
    OWNER TO durbash_owner;
ALTER FUNCTION infra.claim_outbox_event_by_id(text, uuid, uuid, interval)
    OWNER TO durbash_owner;

REVOKE ALL ON FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval)
    FROM PUBLIC, durbash_app;
REVOKE ALL ON FUNCTION infra.claim_outbox_event_by_id(text, uuid, uuid, interval)
    FROM PUBLIC, durbash_app;

GRANT EXECUTE ON FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval)
    TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.claim_outbox_event_by_id(text, uuid, uuid, interval)
    TO durbash_worker;

COMMENT ON FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval) IS
    'Claims or reaps only the identified tenant job while preserving lease fencing.';
COMMENT ON FUNCTION infra.claim_outbox_event_by_id(text, uuid, uuid, interval) IS
    'Claims or reaps only the identified tenant outbox event while preserving lease fencing.';
