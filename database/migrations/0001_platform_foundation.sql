-- Migration 0001: application schemas, migration ledger, and tenant context.
-- Immutable after application. The migration runner executes each file inside
-- one transaction as durbash_migrator.

SET LOCAL ROLE durbash_owner;

CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION durbash_owner;
CREATE SCHEMA IF NOT EXISTS iam AUTHORIZATION durbash_owner;
CREATE SCHEMA IF NOT EXISTS agent AUTHORIZATION durbash_owner;
CREATE SCHEMA IF NOT EXISTS infra AUTHORIZATION durbash_owner;
CREATE SCHEMA IF NOT EXISTS audit AUTHORIZATION durbash_owner;

REVOKE ALL ON SCHEMA platform, iam, agent, infra, audit FROM PUBLIC;

CREATE TABLE IF NOT EXISTS platform.schema_migrations (
    version integer PRIMARY KEY,
    name text NOT NULL UNIQUE,
    checksum_sha256 text NOT NULL
        CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
    applied_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    execution_ms integer NOT NULL CHECK (execution_ms >= 0)
);

COMMENT ON TABLE platform.schema_migrations IS
    'Append-only checksum ledger maintained by the migration runner.';

GRANT USAGE ON SCHEMA platform TO durbash_migrator;
GRANT SELECT, INSERT ON platform.schema_migrations TO durbash_migrator;

CREATE FUNCTION platform.current_workspace_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
    SELECT NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
$function$;

CREATE FUNCTION platform.current_principal_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
    SELECT NULLIF(pg_catalog.current_setting('app.principal_id', true), '')::uuid
$function$;

CREATE FUNCTION platform.set_tenant_context(
    p_workspace_id uuid,
    p_principal_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF p_workspace_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22004',
            MESSAGE = 'workspace_id is required';
    END IF;

    -- is_local=true is deliberate: context disappears at COMMIT/ROLLBACK and
    -- therefore cannot leak when a pooled connection is reused.
    PERFORM pg_catalog.set_config('app.workspace_id', p_workspace_id::text, true);
    PERFORM pg_catalog.set_config(
        'app.principal_id',
        COALESCE(p_principal_id::text, ''),
        true
    );
END
$function$;

CREATE FUNCTION platform.touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    NEW.updated_at := pg_catalog.clock_timestamp();
    RETURN NEW;
END
$function$;

ALTER FUNCTION platform.current_workspace_id() OWNER TO durbash_owner;
ALTER FUNCTION platform.current_principal_id() OWNER TO durbash_owner;
ALTER FUNCTION platform.set_tenant_context(uuid, uuid) OWNER TO durbash_owner;
ALTER FUNCTION platform.touch_updated_at() OWNER TO durbash_owner;

COMMENT ON FUNCTION platform.set_tenant_context(uuid, uuid) IS
    'Sets transaction-local app.workspace_id and app.principal_id GUCs; call after BEGIN and before tenant queries.';
