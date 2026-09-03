-- Migration 0010: bound lease reaping and remove unfenced worker table writes.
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

    WITH expired AS (
        SELECT job.workspace_id, job.job_id
        FROM infra.jobs AS job
        WHERE job.queue_name = p_queue_name
          AND job.status = 'RUNNING'
          AND COALESCE(
                  job.lease_until,
                  '-infinity'::timestamp with time zone
              ) <= v_now
          AND job.attempt_count >= job.max_attempts
        ORDER BY job.lease_until ASC NULLS FIRST,
                 job.workspace_id ASC, job.job_id ASC
        FOR UPDATE OF job SKIP LOCKED
        LIMIT p_batch_size
    )
    UPDATE infra.jobs AS job
       SET status = 'DEAD_LETTER',
           completed_at = v_now,
           last_error = pg_catalog.jsonb_build_object(
               'code',
               'LEASE_EXPIRED_AFTER_FINAL_ATTEMPT'
           ),
           lease_owner = NULL,
           lease_until = NULL
      FROM expired
     WHERE job.workspace_id = expired.workspace_id
       AND job.job_id = expired.job_id;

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

    WITH expired AS (
        SELECT event.workspace_id, event.event_id
        FROM infra.outbox_events AS event
        WHERE event.status = 'PROCESSING'
          AND COALESCE(
                  event.lease_until,
                  '-infinity'::timestamp with time zone
              ) <= v_now
          AND event.attempt_count >= event.max_attempts
        ORDER BY event.lease_until ASC NULLS FIRST,
                 event.workspace_id ASC, event.event_id ASC
        FOR UPDATE OF event SKIP LOCKED
        LIMIT p_batch_size
    )
    UPDATE infra.outbox_events AS event
       SET status = 'DEAD_LETTER',
           completed_at = v_now,
           last_error = pg_catalog.jsonb_build_object(
               'code',
               'LEASE_EXPIRED_AFTER_FINAL_ATTEMPT'
           ),
           lease_owner = NULL,
           lease_until = NULL
      FROM expired
     WHERE event.workspace_id = expired.workspace_id
       AND event.event_id = expired.event_id;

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

ALTER FUNCTION infra.claim_jobs(text, text, integer, interval) OWNER TO durbash_owner;
ALTER FUNCTION infra.claim_outbox_events(text, integer, interval) OWNER TO durbash_owner;
ALTER FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) SECURITY DEFINER;
ALTER FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) SECURITY DEFINER;
ALTER FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    SECURITY DEFINER;
ALTER FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone)
    SECURITY DEFINER;

REVOKE ALL ON FUNCTION infra.claim_jobs(text, text, integer, interval) FROM PUBLIC;
REVOKE ALL ON FUNCTION infra.claim_outbox_events(text, integer, interval) FROM PUBLIC;
REVOKE ALL ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    FROM PUBLIC;
REVOKE ALL ON FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone)
    FROM PUBLIC;

GRANT EXECUTE ON FUNCTION infra.claim_jobs(text, text, integer, interval) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.claim_outbox_events(text, integer, interval) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone)
    TO durbash_worker;

-- A worker may claim only through audited cross-tenant functions and may
-- transition only through lease-fenced functions. It writes inbox receipts in
-- the same transaction as a fenced outbox completion.
REVOKE ALL ON infra.idempotency_keys, infra.outbox_events, infra.jobs
    FROM durbash_worker;
REVOKE ALL ON infra.inbox_receipts FROM durbash_worker;
GRANT SELECT, INSERT ON infra.inbox_receipts TO durbash_worker;

-- Membership resolution needs IAM/workspace reads; domain state does not.
REVOKE SELECT ON agent.agents, agent.agent_config_versions FROM durbash_worker;

COMMENT ON FUNCTION infra.claim_jobs(text, text, integer, interval) IS
    'Boundedly dead-letters expired final attempts, then claims due jobs with SKIP LOCKED.';
COMMENT ON FUNCTION infra.claim_outbox_events(text, integer, interval) IS
    'Boundedly dead-letters expired final attempts, then claims due outbox events with SKIP LOCKED.';
