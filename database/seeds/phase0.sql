-- Deterministic Phase 0 local/evaluation seed. Safe to run repeatedly after migrations.
-- Existing deterministic records are preserved except for explicitly versioned
-- fixture grants added below.

INSERT INTO platform.workspaces (
    workspace_id,
    slug,
    display_name,
    status,
    settings,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        'workspace-a',
        'Workspace A',
        'ACTIVE',
        '{"environment":"development","locale":"en-US"}'::jsonb,
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        'workspace-b',
        'Workspace B',
        'ACTIVE',
        '{"environment":"evaluation","locale":"en-US"}'::jsonb,
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO iam.principals (
    principal_id,
    principal_type,
    identity_provider,
    external_subject,
    email,
    display_name,
    status,
    metadata,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000101',
        'HUMAN',
        'development',
        'durbash-demo-owner',
        'owner@demo.durbash.local',
        'Demo Owner',
        'ACTIVE',
        '{"fixture":"demo"}'::jsonb,
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000102',
        'HUMAN',
        'development',
        'durbash-evaluation-runner',
        NULL,
        'Evaluation Runner',
        'ACTIVE',
        '{"fixture":"evaluation"}'::jsonb,
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000900',
        'SERVICE',
        'development',
        'durbash-global-worker',
        NULL,
        'Durbash Global Worker',
        'ACTIVE',
        '{"fixture":"phase0-worker"}'::jsonb,
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO iam.workspace_memberships (
    workspace_id,
    principal_id,
    role,
    permissions,
    permissions_version,
    status,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000101',
        'OWNER',
        ARRAY['foundation:read', 'foundation:probe', 'agent:read'],
        1,
        'ACTIVE',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000102',
        'OWNER',
        ARRAY['foundation:read', 'foundation:probe', 'agent:read'],
        1,
        'ACTIVE',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000900',
        'SERVICE',
        ARRAY['foundation:read', 'job:execute', 'outbox:dispatch'],
        1,
        'ACTIVE',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000900',
        'SERVICE',
        ARRAY['foundation:read', 'job:execute', 'outbox:dispatch'],
        1,
        'ACTIVE',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

-- Keep an already-created Phase 0 fixture compatible when the seed contract
-- gains a permission. Customer/member data is never managed by this seed.
UPDATE iam.workspace_memberships
   SET permissions = pg_catalog.array_append(permissions, 'foundation:probe')
 WHERE workspace_id IN (
           '00000000-0000-7000-8000-000000000001',
           '00000000-0000-7000-8000-000000000002'
       )
   AND principal_id IN (
           '00000000-0000-7000-8000-000000000101',
           '00000000-0000-7000-8000-000000000102'
       )
   AND NOT (permissions @> ARRAY['foundation:probe']);

-- The active configuration FK is deferred, allowing each stable agent and its
-- first immutable configuration snapshot to be inserted in the same transaction.
INSERT INTO agent.agents (
    workspace_id,
    agent_id,
    slug,
    display_name,
    description,
    status,
    active_config_version_id,
    created_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000201',
        'demo-assistant',
        'Demo Assistant',
        'Deterministic local-development agent.',
        'ACTIVE',
        '00000000-0000-7000-8000-000000000301',
        '00000000-0000-7000-8000-000000000101',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000202',
        'evaluation-assistant',
        'Evaluation Assistant',
        'Deterministic regression-evaluation agent.',
        'ACTIVE',
        '00000000-0000-7000-8000-000000000302',
        '00000000-0000-7000-8000-000000000102',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO agent.agent_config_versions (
    workspace_id,
    agent_config_version_id,
    agent_id,
    version,
    lifecycle_status,
    system_prompt,
    model_provider,
    model_name,
    config,
    created_by_principal_id,
    created_at,
    published_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000301',
        '00000000-0000-7000-8000-000000000201',
        1,
        'PUBLISHED',
        'You are the deterministic Durbash demo assistant.',
        'openai',
        'gpt-5.6-terra',
        '{"temperature":0,"tool_policy":"development"}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000302',
        '00000000-0000-7000-8000-000000000202',
        1,
        'PUBLISHED',
        'You are the deterministic Durbash evaluation assistant.',
        'openai',
        'gpt-5.6-terra',
        '{"temperature":0,"tool_policy":"evaluation"}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;
