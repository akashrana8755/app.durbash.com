-- Explicit, bounded upgrade of this deployment's operator and worker identity.
-- Requires migration 0039 and the existing production workspace bootstrap.
\set ON_ERROR_STOP on
\getenv workspace_id DURBASH_WORKSPACE_ID
\getenv principal_id DURBASH_PRINCIPAL_ID
\getenv worker_id LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID

BEGIN;
SET LOCAL ROLE durbash_owner;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '30s';
CREATE TEMP TABLE knowledge_bootstrap_identity (
    workspace_id uuid NOT NULL, principal_id uuid NOT NULL, worker_id uuid NOT NULL
) ON COMMIT DROP;
INSERT INTO knowledge_bootstrap_identity VALUES (
    :'workspace_id'::uuid, :'principal_id'::uuid, :'worker_id'::uuid
);
DO $bootstrap$
DECLARE configured record;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(1146442323, 1280262478);
    SELECT * INTO STRICT configured FROM knowledge_bootstrap_identity;
    IF configured.worker_id IN (configured.workspace_id, configured.principal_id)
       OR configured.worker_id::text LIKE '00000000-%' THEN
        RAISE EXCEPTION 'A distinct production knowledge worker UUID is required';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM platform.workspaces AS w
        JOIN iam.workspace_memberships AS m USING (workspace_id)
        JOIN iam.principals AS p ON p.principal_id = m.principal_id
        WHERE w.workspace_id = configured.workspace_id AND w.status = 'ACTIVE' AND w.deleted_at IS NULL
          AND m.principal_id = configured.principal_id
          AND p.principal_type = 'HUMAN' AND p.status = 'ACTIVE'
          AND p.identity_provider = 'durbash-loan-login'
          AND (
            (m.status='ACTIVE' AND m.role='OPERATOR' AND m.permissions @> ARRAY['loan:read','loan:write']::text[]
             AND (cardinality(m.permissions) = 2 OR (cardinality(m.permissions) = 4
                 AND m.permissions @> ARRAY['knowledge:read','knowledge:write']::text[])))
            OR (m.role IN ('OWNER','OPERATOR') AND EXISTS (
              SELECT 1 FROM loan.staff_bindings b WHERE b.workspace_id=configured.workspace_id AND b.principal_id=configured.principal_id
            ))
          )
    ) THEN
        RAISE EXCEPTION 'The configured active loan operator was not found';
    END IF;
    UPDATE iam.workspace_memberships
    SET permissions = ARRAY['loan:read','loan:write','knowledge:read','knowledge:write']::text[],
        permissions_version = permissions_version + 1
    WHERE workspace_id = configured.workspace_id AND principal_id = configured.principal_id
      AND cardinality(permissions) = 2
      AND NOT EXISTS(SELECT 1 FROM loan.staff_bindings b WHERE b.workspace_id=configured.workspace_id AND b.principal_id=configured.principal_id);

    INSERT INTO iam.principals (principal_id, principal_type, identity_provider, external_subject, display_name)
    VALUES (configured.worker_id, 'SERVICE', 'durbash-loan-knowledge-worker', configured.worker_id::text, 'Knowledge publication worker')
    ON CONFLICT (principal_id) DO NOTHING;
    IF NOT EXISTS (
        SELECT 1 FROM iam.principals WHERE principal_id = configured.worker_id
          AND principal_type = 'SERVICE' AND status = 'ACTIVE'
          AND identity_provider = 'durbash-loan-knowledge-worker' AND external_subject = configured.worker_id::text
    ) THEN
        RAISE EXCEPTION 'The configured worker identity conflicts with an existing principal';
    END IF;
    INSERT INTO iam.workspace_memberships (workspace_id, principal_id, role, permissions)
    VALUES (configured.workspace_id, configured.worker_id, 'SERVICE', ARRAY['job:execute']::text[])
    ON CONFLICT (workspace_id, principal_id) DO NOTHING;
    IF NOT EXISTS (
        SELECT 1 FROM iam.workspace_memberships
        WHERE workspace_id = configured.workspace_id AND principal_id = configured.worker_id
          AND role = 'SERVICE' AND status = 'ACTIVE' AND permissions = ARRAY['job:execute']::text[]
    ) THEN
        RAISE EXCEPTION 'The configured publication worker must have only job execution permission';
    END IF;
END
$bootstrap$;
COMMIT;
