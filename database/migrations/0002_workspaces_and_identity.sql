-- Migration 0002: workspaces, principals, and workspace membership.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE platform.workspaces (
    workspace_id uuid PRIMARY KEY DEFAULT uuidv7(),
    slug text NOT NULL UNIQUE
        CHECK (slug = pg_catalog.lower(slug))
        CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'),
    display_name text NOT NULL CHECK (pg_catalog.btrim(display_name) <> ''),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DELETING')),
    capabilities_version bigint NOT NULL DEFAULT 1 CHECK (capabilities_version >= 1),
    settings jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(settings) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    deleted_at timestamp with time zone,
    CHECK (status <> 'DELETING' OR deleted_at IS NOT NULL)
);

COMMENT ON TABLE platform.workspaces IS '@tenant-root Workspace/tenant registry.';

CREATE TRIGGER workspaces_touch_updated_at
BEFORE UPDATE ON platform.workspaces
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE iam.principals (
    principal_id uuid PRIMARY KEY DEFAULT uuidv7(),
    principal_type text NOT NULL
        CHECK (principal_type IN ('HUMAN', 'SERVICE')),
    identity_provider text NOT NULL CHECK (pg_catalog.btrim(identity_provider) <> ''),
    external_subject text NOT NULL CHECK (pg_catalog.btrim(external_subject) <> ''),
    email text,
    display_name text NOT NULL CHECK (pg_catalog.btrim(display_name) <> ''),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'REVOKED')),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(metadata) = 'object'),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    UNIQUE (identity_provider, external_subject),
    CHECK (email IS NULL OR email = pg_catalog.lower(pg_catalog.btrim(email)))
);

COMMENT ON TABLE iam.principals IS
    'Global authentication subjects; visibility is derived from tenant memberships.';

CREATE UNIQUE INDEX principals_email_unique
ON iam.principals (pg_catalog.lower(email))
WHERE email IS NOT NULL;

CREATE TRIGGER principals_touch_updated_at
BEFORE UPDATE ON iam.principals
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE iam.workspace_memberships (
    workspace_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    role text NOT NULL
        CHECK (role IN ('OWNER', 'OPERATOR', 'SERVICE')),
    permissions text[] NOT NULL DEFAULT '{}'::text[]
        CHECK (pg_catalog.array_position(permissions, NULL) IS NULL),
    permissions_version bigint NOT NULL DEFAULT 1 CHECK (permissions_version >= 1),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'SUSPENDED')),
    invited_by_principal_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, principal_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL
);

COMMENT ON TABLE iam.workspace_memberships IS
    '@tenant Maps global principals into a workspace and grants a coarse role.';

CREATE INDEX workspace_memberships_principal_idx
ON iam.workspace_memberships (principal_id, workspace_id)
WHERE status = 'ACTIVE';

CREATE TRIGGER workspace_memberships_touch_updated_at
BEFORE UPDATE ON iam.workspace_memberships
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
