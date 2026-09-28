-- Run after the normal migrator, against this deployment's isolated database.
-- This creates only one authenticated operator and an empty workspace.
\set ON_ERROR_STOP on
\getenv workspace_id DURBASH_WORKSPACE_ID
\getenv workspace_slug DURBASH_WORKSPACE_SLUG
\getenv workspace_name DURBASH_WORKSPACE_NAME
\getenv principal_id DURBASH_PRINCIPAL_ID
\getenv principal_name DURBASH_PRINCIPAL_NAME

BEGIN;
SET LOCAL ROLE durbash_owner;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '30s';

CREATE TEMP TABLE loan_bootstrap_identity (
    workspace_id uuid NOT NULL,
    workspace_slug text NOT NULL,
    workspace_name text NOT NULL,
    principal_id uuid NOT NULL,
    principal_name text NOT NULL
) ON COMMIT DROP;
INSERT INTO loan_bootstrap_identity VALUES (
    :'workspace_id'::uuid, :'workspace_slug', :'workspace_name',
    :'principal_id'::uuid, :'principal_name'
);

-- Serialize only this bootstrap operation. Production saves use their own
-- tenant-scoped revision row and are unaffected.
DO $bootstrap$
DECLARE
    configured record;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(1146442323, 1280262478);
    SELECT * INTO STRICT configured FROM loan_bootstrap_identity;

    IF configured.workspace_id = configured.principal_id
       OR configured.workspace_id::text LIKE '00000000-%'
       OR configured.principal_id::text LIKE '00000000-%' THEN
        RAISE EXCEPTION 'Distinct production workspace and principal UUIDs are required';
    END IF;

    INSERT INTO platform.workspaces (workspace_id, slug, display_name)
    VALUES (configured.workspace_id, configured.workspace_slug, configured.workspace_name)
    ON CONFLICT (workspace_id) DO NOTHING;

    IF NOT EXISTS (
        SELECT 1 FROM platform.workspaces
        WHERE workspace_id = configured.workspace_id
          AND slug = configured.workspace_slug
          AND display_name = configured.workspace_name
          AND status = 'ACTIVE' AND deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'Configured workspace differs from the existing active workspace';
    END IF;

    INSERT INTO iam.principals (
        principal_id, principal_type, identity_provider, external_subject, display_name
    ) VALUES (
        configured.principal_id, 'HUMAN', 'durbash-loan-login',
        configured.principal_id::text, configured.principal_name
    ) ON CONFLICT (principal_id) DO NOTHING;

    IF NOT EXISTS (
        SELECT 1 FROM iam.principals
        WHERE principal_id = configured.principal_id
          AND principal_type = 'HUMAN' AND status = 'ACTIVE'
          AND identity_provider = 'durbash-loan-login'
          AND external_subject = configured.principal_id::text
          AND display_name = configured.principal_name
    ) THEN
        RAISE EXCEPTION 'Configured principal differs from the existing active loan operator';
    END IF;

    INSERT INTO iam.workspace_memberships (
        workspace_id, principal_id, role, permissions
    ) VALUES (
        configured.workspace_id, configured.principal_id,
        'OPERATOR', ARRAY['loan:read', 'loan:write']::text[]
    ) ON CONFLICT (workspace_id, principal_id) DO NOTHING;

    IF NOT EXISTS (
        SELECT 1 FROM iam.workspace_memberships
        WHERE workspace_id = configured.workspace_id
          AND principal_id = configured.principal_id
          AND (
            (role = 'OPERATOR' AND status = 'ACTIVE'
             AND permissions @> ARRAY['loan:read', 'loan:write']::text[]
             AND (pg_catalog.cardinality(permissions) = 2 OR (
                 pg_catalog.cardinality(permissions) = 4
                 AND permissions @> ARRAY['knowledge:read', 'knowledge:write']::text[]
             )))
            OR (role IN ('OWNER','OPERATOR') AND EXISTS (
              SELECT 1 FROM loan.staff_bindings b
              WHERE b.workspace_id=configured.workspace_id AND b.principal_id=configured.principal_id
            ))
          )
    ) THEN
        RAISE EXCEPTION 'Existing membership must be the initial operator or a registered staff identity';
    END IF;
END
$bootstrap$;

COMMIT;
