-- Migration 0023: serialize durable jobs by tenant/queue/partition.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

-- Pre-0023 databases may already contain sibling RUNNING jobs. Freeze writes
-- while the invariant is established, keep the strongest current lease in
-- each tenant/queue/partition, and make every loser safely retryable (or
-- terminal when it has exhausted its attempt budget). The winner ordering is
-- total and deterministic; an unexpired lease always wins over an expired one.
LOCK TABLE infra.jobs IN SHARE ROW EXCLUSIVE MODE;

WITH migration_clock AS (
    SELECT pg_catalog.clock_timestamp() AS reconciled_at
),
ranked_running AS (
    SELECT job.workspace_id,
           job.job_id,
           pg_catalog.first_value(job.job_id) OVER (
               PARTITION BY job.workspace_id,
                            job.queue_name,
                            job.partition_key
               ORDER BY
                   (job.lease_until > migration_clock.reconciled_at) DESC NULLS LAST,
                   job.lease_until DESC NULLS LAST,
                   job.leased_at DESC NULLS LAST,
                   job.lease_version DESC,
                   job.created_at ASC,
                   job.job_id ASC
           ) AS winner_job_id,
           pg_catalog.row_number() OVER (
               PARTITION BY job.workspace_id,
                            job.queue_name,
                            job.partition_key
               ORDER BY
                   (job.lease_until > migration_clock.reconciled_at) DESC NULLS LAST,
                   job.lease_until DESC NULLS LAST,
                   job.leased_at DESC NULLS LAST,
                   job.lease_version DESC,
                   job.created_at ASC,
                   job.job_id ASC
           ) AS partition_rank,
           migration_clock.reconciled_at
    FROM infra.jobs AS job
    CROSS JOIN migration_clock
    WHERE job.status = 'RUNNING'
),
duplicate_losers AS (
    SELECT ranked.workspace_id,
           ranked.job_id,
           ranked.winner_job_id,
           ranked.reconciled_at
    FROM ranked_running AS ranked
    WHERE ranked.partition_rank > 1
)
UPDATE infra.jobs AS job
SET status = CASE
        WHEN job.attempt_count >= job.max_attempts THEN 'DEAD_LETTER'
        ELSE 'FAILED'
    END,
    available_at = loser.reconciled_at,
    completed_at = CASE
        WHEN job.attempt_count >= job.max_attempts THEN loser.reconciled_at
        ELSE NULL
    END,
    last_error = pg_catalog.jsonb_build_object(
        'code',
        'DUPLICATE_RUNNING_PARTITION_RECONCILED',
        'winnerJobId',
        loser.winner_job_id,
        'previousLeaseOwner',
        job.lease_owner,
        'previousLeaseVersion',
        job.lease_version,
        'previousError',
        job.last_error
    ),
    lease_owner = NULL,
    lease_until = NULL
FROM duplicate_losers AS loser
WHERE job.workspace_id = loser.workspace_id
  AND job.job_id = loser.job_id;

-- This is the final concurrency backstop. Claim functions also select only one
-- due job per partition, but the index prevents two future claim paths from
-- ever making sibling jobs RUNNING at the same time.
CREATE UNIQUE INDEX jobs_one_running_per_partition
ON infra.jobs (workspace_id, queue_name, partition_key)
WHERE status = 'RUNNING';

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

    -- Claim decisions for one queue are short and serialized. The transaction
    -- lock closes the select/update race; it is released before handlers run.
    IF NOT pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended('durbash:jobs:' || p_queue_name, 0)
    ) THEN
        RETURN;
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
    WITH eligible AS (
        SELECT job.workspace_id,
               job.job_id,
               pg_catalog.row_number() OVER (
                   PARTITION BY job.workspace_id,
                                job.queue_name,
                                job.partition_key
                   ORDER BY
                       CASE WHEN job.status = 'RUNNING' THEN 0 ELSE 1 END,
                       job.priority ASC,
                       job.available_at ASC,
                       job.created_at ASC,
                       job.job_id ASC
               ) AS partition_rank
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
          AND NOT EXISTS (
              SELECT 1
              FROM infra.jobs AS sibling
              WHERE sibling.workspace_id = job.workspace_id
                AND sibling.queue_name = job.queue_name
                AND sibling.partition_key = job.partition_key
                AND sibling.job_id <> job.job_id
                AND sibling.status = 'RUNNING'
          )
    ),
    candidates AS (
        SELECT job.workspace_id, job.job_id
        FROM infra.jobs AS job
        JOIN eligible
          ON eligible.workspace_id = job.workspace_id
         AND eligible.job_id = job.job_id
         AND eligible.partition_rank = 1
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

CREATE OR REPLACE FUNCTION infra.claim_job_by_id(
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

    IF NOT pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended('durbash:jobs:' || p_queue_name, 0)
    ) THEN
        RETURN;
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
          AND NOT EXISTS (
              SELECT 1
              FROM infra.jobs AS sibling
              WHERE sibling.workspace_id = job.workspace_id
                AND sibling.queue_name = job.queue_name
                AND sibling.partition_key = job.partition_key
                AND sibling.job_id <> job.job_id
                AND sibling.status = 'RUNNING'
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

ALTER FUNCTION infra.claim_jobs(text, text, integer, interval)
    OWNER TO durbash_owner;
ALTER FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval)
    OWNER TO durbash_owner;

REVOKE ALL ON FUNCTION infra.claim_jobs(text, text, integer, interval)
    FROM PUBLIC, durbash_app;
REVOKE ALL ON FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval)
    FROM PUBLIC, durbash_app;

GRANT EXECUTE ON FUNCTION infra.claim_jobs(text, text, integer, interval)
    TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval)
    TO durbash_worker;

COMMENT ON FUNCTION infra.claim_jobs(text, text, integer, interval) IS
    'Claims at most one due job per tenant queue partition with a durable single-RUNNING invariant.';
COMMENT ON FUNCTION infra.claim_job_by_id(text, text, uuid, uuid, interval) IS
    'Claims an exact tenant job only when no sibling in its queue partition is RUNNING.';
