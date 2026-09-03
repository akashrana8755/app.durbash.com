-- Migration 0008: explicit runtime grants and secure defaults.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

REVOKE ALL ON SCHEMA platform, iam, agent, infra, audit FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA platform, iam, agent, infra, audit FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA platform, iam, agent, infra, audit FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform, iam, agent, infra, audit FROM PUBLIC;

GRANT USAGE ON SCHEMA platform, iam, agent, infra, audit TO durbash_app, durbash_worker;
-- Catalog audits resolve qualified relation/function names. USAGE reveals no
-- rows and grants no object privilege, but lets the migrator resolve them.
GRANT USAGE ON SCHEMA platform, iam, agent, infra, audit TO durbash_migrator;

-- The request/worker transaction sets tenant context before any scoped query.
GRANT EXECUTE ON FUNCTION platform.current_workspace_id() TO durbash_app, durbash_worker;
GRANT EXECUTE ON FUNCTION platform.current_principal_id() TO durbash_app, durbash_worker;
GRANT EXECUTE ON FUNCTION platform.set_tenant_context(uuid, uuid) TO durbash_app, durbash_worker;

-- Authentication and agent resolution are read-only at runtime in Phase 0.
GRANT SELECT ON platform.workspaces TO durbash_app, durbash_worker;
GRANT SELECT ON platform.schema_migrations TO durbash_app, durbash_worker;
GRANT SELECT ON iam.principals TO durbash_app, durbash_worker;
GRANT SELECT ON iam.workspace_memberships TO durbash_app, durbash_worker;
GRANT SELECT ON agent.agents TO durbash_app, durbash_worker;
GRANT SELECT ON agent.agent_config_versions TO durbash_app, durbash_worker;

-- Reliability state is tenant-scoped by FORCE RLS. Both process roles can
-- create, inspect, reconcile, and expire their tenant's records. Claiming due
-- cross-tenant work is only exposed to the worker through the functions below.
GRANT SELECT, INSERT, UPDATE, DELETE ON infra.idempotency_keys TO durbash_app, durbash_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON infra.inbox_receipts TO durbash_app, durbash_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON infra.outbox_events TO durbash_app, durbash_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON infra.jobs TO durbash_app, durbash_worker;

GRANT EXECUTE ON FUNCTION infra.claim_jobs(text, text, integer, interval) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.claim_outbox_events(text, integer, interval) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.complete_job(uuid, uuid, text, bigint, jsonb) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.fail_job(uuid, uuid, text, bigint, text, timestamp with time zone)
    TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone)
    TO durbash_worker;

-- Audit is append-only to runtime roles.
GRANT SELECT, INSERT ON audit.audit_events TO durbash_app, durbash_worker;

GRANT SELECT, INSERT ON platform.schema_migrations TO durbash_migrator;

-- New objects owned by the application owner begin closed to PUBLIC. A later
-- migration must grant every runtime capability deliberately.
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA platform
    REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA iam
    REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA agent
    REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA infra
    REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA audit
    REVOKE ALL ON TABLES FROM PUBLIC;

ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA platform
    REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA iam
    REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA agent
    REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA infra
    REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA audit
    REVOKE ALL ON FUNCTIONS FROM PUBLIC;

ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA platform
    REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA iam
    REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA agent
    REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA infra
    REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA audit
    REVOKE ALL ON SEQUENCES FROM PUBLIC;
