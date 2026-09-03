-- Migration 0003: tenant agents and append-only configuration versions.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE agent.agents (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL DEFAULT uuidv7(),
    slug text NOT NULL
        CHECK (slug = pg_catalog.lower(slug))
        CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'),
    display_name text NOT NULL CHECK (pg_catalog.btrim(display_name) <> ''),
    description text,
    status text NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'SUSPENDED')),
    current_config_version bigint NOT NULL DEFAULT 1 CHECK (current_config_version >= 1),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    active_config_version_id uuid,
    created_by_principal_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, agent_id),
    UNIQUE (workspace_id, slug),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL
);

COMMENT ON TABLE agent.agents IS '@tenant Stable agent identity and active configuration pointer.';

CREATE TABLE agent.agent_config_versions (
    workspace_id uuid NOT NULL,
    agent_config_version_id uuid NOT NULL DEFAULT uuidv7(),
    agent_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    lifecycle_status text NOT NULL DEFAULT 'DRAFT'
        CHECK (lifecycle_status IN ('DRAFT', 'PUBLISHED', 'RETIRED')),
    system_prompt text NOT NULL CHECK (pg_catalog.btrim(system_prompt) <> ''),
    model_provider text NOT NULL CHECK (pg_catalog.btrim(model_provider) <> ''),
    model_name text NOT NULL CHECK (pg_catalog.btrim(model_name) <> ''),
    config jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(config) = 'object'),
    created_by_principal_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    published_at timestamp with time zone,
    PRIMARY KEY (workspace_id, agent_config_version_id),
    UNIQUE (workspace_id, agent_id, version),
    UNIQUE (workspace_id, agent_id, agent_config_version_id),
    FOREIGN KEY (workspace_id, agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE CASCADE,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    CHECK (
        (lifecycle_status = 'PUBLISHED' AND published_at IS NOT NULL)
        OR (lifecycle_status <> 'PUBLISHED')
    )
);

COMMENT ON TABLE agent.agent_config_versions IS
    '@tenant Append-only execution configuration snapshots; runtime roles receive no UPDATE or DELETE privilege.';

ALTER TABLE agent.agents
ADD CONSTRAINT agents_active_config_version_fk
FOREIGN KEY (workspace_id, agent_id, active_config_version_id)
REFERENCES agent.agent_config_versions (
    workspace_id,
    agent_id,
    agent_config_version_id
)
DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX agents_active_idx
ON agent.agents (workspace_id, agent_id)
WHERE status = 'ACTIVE';

CREATE INDEX agent_config_versions_agent_created_idx
ON agent.agent_config_versions (workspace_id, agent_id, created_at DESC);

CREATE TRIGGER agents_touch_updated_at
BEFORE UPDATE ON agent.agents
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
