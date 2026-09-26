-- Migration 0040: narrowly discover this tenant's publication work without
-- granting the runtime worker direct access to the global jobs table.
SET LOCAL ROLE durbash_owner;

CREATE FUNCTION knowledge.next_publication_job_id(p_workspace_id uuid, p_principal_id uuid)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE v_job_id uuid;
BEGIN
    IF p_workspace_id IS NULL OR p_principal_id IS NULL
       OR p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_principal_id IS DISTINCT FROM platform.current_principal_id() THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Knowledge worker tenant identity does not match';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM platform.workspaces AS w
        JOIN iam.workspace_memberships AS m ON m.workspace_id = w.workspace_id
        JOIN iam.principals AS p ON p.principal_id = m.principal_id
        WHERE w.workspace_id = p_workspace_id AND w.status = 'ACTIVE' AND w.deleted_at IS NULL
          AND p.principal_id = p_principal_id AND p.principal_type = 'SERVICE' AND p.status = 'ACTIVE'
          AND m.role = 'SERVICE' AND m.status = 'ACTIVE' AND m.permissions @> ARRAY['job:execute']::text[]
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Knowledge worker is not authorized';
    END IF;
    SELECT job.job_id INTO v_job_id FROM infra.jobs AS job
    WHERE job.workspace_id = p_workspace_id
      AND job.queue_name = 'knowledge-ingestion' AND job.job_type = 'knowledge.source.ingest'
      AND job.payload_version = 1 AND job.available_at <= clock_timestamp()
      AND ((job.status IN ('QUEUED', 'FAILED') AND job.attempt_count < job.max_attempts)
           OR (job.status = 'RUNNING' AND coalesce(job.lease_until, '-infinity'::timestamptz) <= clock_timestamp()))
    ORDER BY job.available_at, job.created_at, job.job_id LIMIT 1;
    -- Discovery is advisory. The existing exact-ID claim function remains the
    -- sole authority for atomic partition admission, recovery and lease fencing.
    RETURN v_job_id;
END
$function$;
REVOKE ALL ON FUNCTION knowledge.next_publication_job_id(uuid,uuid) FROM PUBLIC, durbash_app, durbash_worker;
GRANT EXECUTE ON FUNCTION knowledge.next_publication_job_id(uuid,uuid) TO durbash_worker;
COMMENT ON FUNCTION knowledge.next_publication_job_id(uuid,uuid) IS
    'Worker-only discovery of a single authorized tenant knowledge publication candidate; grants no jobs table reads or message dispatch.';
