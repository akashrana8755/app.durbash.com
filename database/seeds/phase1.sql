-- Deterministic Phase 1 local/evaluation seed.
-- Requires phase0.sql first. Fixed-key inserts are safe to run repeatedly.

-- Extend only the fixture memberships, and only when a permission is missing.
UPDATE iam.workspace_memberships AS membership
SET permissions = ARRAY(
        SELECT DISTINCT permission
        FROM pg_catalog.unnest(
            membership.permissions || ARRAY[
                'conversation:read',
                'conversation:write',
                'crm:read',
                'memory:read',
                'knowledge:read',
                'knowledge:write',
                'agent:execute',
                'agent:trace'
            ]::text[]
        ) AS permission
        ORDER BY permission
    ),
    permissions_version = GREATEST(membership.permissions_version, 2)
WHERE membership.workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND membership.principal_id IN (
          '00000000-0000-7000-8000-000000000101',
          '00000000-0000-7000-8000-000000000102'
      )
  AND NOT membership.permissions @> ARRAY[
      'conversation:read',
      'conversation:write',
      'crm:read',
      'memory:read',
      'knowledge:read',
      'knowledge:write',
      'agent:execute',
      'agent:trace'
  ]::text[];

UPDATE iam.workspace_memberships AS membership
SET permissions = ARRAY(
        SELECT DISTINCT permission
        FROM pg_catalog.unnest(
            membership.permissions || ARRAY[
                'agent:execute',
                'crm:read',
                'crm:write',
                'memory:read',
                'memory:write',
                'knowledge:read',
                'tool:execute'
            ]::text[]
        ) AS permission
        ORDER BY permission
    ),
    permissions_version = GREATEST(membership.permissions_version, 2)
WHERE membership.workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND membership.principal_id = '00000000-0000-7000-8000-000000000900'
  AND NOT membership.permissions @> ARRAY[
      'agent:execute',
      'crm:read',
      'crm:write',
      'memory:read',
      'memory:write',
      'knowledge:read',
      'tool:execute'
  ]::text[];

-- Phase 1 executes only the deterministic scripted provider. Preserve the
-- Phase 0 snapshots and publish a new immutable configuration version.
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
        '00000000-0000-7000-8000-000000000303',
        '00000000-0000-7000-8000-000000000201',
        2,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 1 demo assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.get_contact_state@1","crm.update_contact_fields@1","knowledge.search@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00',
        '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000304',
        '00000000-0000-7000-8000-000000000202',
        2,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 1 evaluation assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.get_contact_state@1","crm.update_contact_fields@1","knowledge.search@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00',
        '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

-- Backfill the fixed MVP viewing-policy fixtures for databases seeded before
-- context policy v2 introduced structured action-authorizing claims.
UPDATE knowledge.chunks
SET metadata = metadata ||
    '{"claimKey":"viewing.availability.authorization","claimValue":"authoritative-check-required"}'::jsonb
WHERE (workspace_id, chunk_id) IN (
    (
        '00000000-0000-7000-8000-000000000001'::uuid,
        '10000000-0000-7000-8000-000000000531'::uuid
    ),
    (
        '00000000-0000-7000-8000-000000000002'::uuid,
        '10000000-0000-7000-8000-000000000531'::uuid
    )
);

-- Publish a new snapshot when the executable registry surface changes. Keep
-- version 2 immutable so any historical AgentRun continues to reference the
-- exact configuration it admitted.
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
        '00000000-0000-7000-8000-000000000305',
        '00000000-0000-7000-8000-000000000201',
        3,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 1 demo assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-01-03 00:00:00+00',
        '2026-01-03 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000306',
        '00000000-0000-7000-8000-000000000202',
        3,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 1 evaluation assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-01-03 00:00:00+00',
        '2026-01-03 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

UPDATE agent.agents
SET active_config_version_id = CASE workspace_id
        WHEN '00000000-0000-7000-8000-000000000001'::uuid
            THEN '00000000-0000-7000-8000-000000000305'::uuid
        ELSE '00000000-0000-7000-8000-000000000306'::uuid
    END,
    current_config_version = 3,
    version = GREATEST(version, 3)
WHERE workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND agent_id IN (
          '00000000-0000-7000-8000-000000000201',
          '00000000-0000-7000-8000-000000000202'
      )
  AND current_config_version < 3;

-- Phase 2 keeps the deterministic provider and bounded Phase 1 tool surface,
-- but publishes a new immutable context-policy snapshot. Historical runs keep
-- their original version-1 policy while newly admitted runs use selective
-- FAST/DEEP planning, query rewriting, and ranked retrieval.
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
        '00000000-0000-7000-8000-000000000307',
        '00000000-0000-7000-8000-000000000201',
        4,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 2 context-aware demo assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-08-31 00:00:00+00',
        '2026-08-31 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000308',
        '00000000-0000-7000-8000-000000000202',
        4,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 2 context-aware evaluation assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-08-31 00:00:00+00',
        '2026-08-31 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

UPDATE agent.agents
SET active_config_version_id = CASE workspace_id
        WHEN '00000000-0000-7000-8000-000000000001'::uuid
            THEN '00000000-0000-7000-8000-000000000307'::uuid
        ELSE '00000000-0000-7000-8000-000000000308'::uuid
    END,
    current_config_version = 4,
    version = GREATEST(version, 4)
WHERE workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND agent_id IN (
          '00000000-0000-7000-8000-000000000201',
          '00000000-0000-7000-8000-000000000202'
      )
  AND current_config_version < 4;

-- Phase 3 keeps the deterministic provider, Phase 2 context policy, and
-- registry version 1 while enabling the independently versioned state policy.
-- Versions 1-4 remain immutable rollback and historical execution snapshots.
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
        '00000000-0000-7000-8000-000000000309',
        '00000000-0000-7000-8000-000000000201',
        5,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 3 state-aware demo assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"state_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-09-01 00:00:00+00',
        '2026-09-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000310',
        '00000000-0000-7000-8000-000000000202',
        5,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 3 state-aware evaluation assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"state_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-09-01 00:00:00+00',
        '2026-09-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

UPDATE agent.agents
SET active_config_version_id = CASE workspace_id
        WHEN '00000000-0000-7000-8000-000000000001'::uuid
            THEN '00000000-0000-7000-8000-000000000309'::uuid
        ELSE '00000000-0000-7000-8000-000000000310'::uuid
    END,
    current_config_version = 5,
    version = GREATEST(version, 5)
WHERE workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND agent_id IN (
          '00000000-0000-7000-8000-000000000201',
          '00000000-0000-7000-8000-000000000202'
  )
  AND current_config_version < 5;

-- Phase 4 publishes the first reliable internal-action registry. Versions
-- 1-5 remain immutable rollback and historical execution snapshots; newly
-- admitted runs use registry version 2 and may create a bounded CRM task.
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
        '00000000-0000-7000-8000-000000000311',
        '00000000-0000-7000-8000-000000000201',
        6,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 4 action-capable demo assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"state_policy_version":1,"tool_registry_version":2,"allowed_tools":["crm.update_contact_fields@1","crm.create_task@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-09-01 00:00:00+00',
        '2026-09-01 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000312',
        '00000000-0000-7000-8000-000000000202',
        6,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 4 action-capable evaluation assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"state_policy_version":1,"tool_registry_version":2,"allowed_tools":["crm.update_contact_fields@1","crm.create_task@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-09-01 00:00:00+00',
        '2026-09-01 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

UPDATE agent.agents
SET active_config_version_id = CASE workspace_id
        WHEN '00000000-0000-7000-8000-000000000001'::uuid
            THEN '00000000-0000-7000-8000-000000000311'::uuid
        ELSE '00000000-0000-7000-8000-000000000312'::uuid
    END,
    current_config_version = 6,
    version = GREATEST(version, 6)
WHERE workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND agent_id IN (
          '00000000-0000-7000-8000-000000000201',
          '00000000-0000-7000-8000-000000000202'
      )
  AND current_config_version < 6;

-- The same contact and domain object UUIDs intentionally exist in both
-- workspaces. Composite keys, foreign keys, and FORCE RLS must remain the
-- actual isolation boundary.
INSERT INTO crm.contacts (
    workspace_id,
    contact_id,
    display_name,
    status,
    created_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000001',
        'Amit',
        'ACTIVE',
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00',
        '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000001',
        'Neha',
        'ACTIVE',
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00',
        '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_definitions (
    workspace_id,
    field_definition_id,
    field_key,
    display_name,
    value_type,
    ai_write_policy,
    sensitivity,
    validation,
    created_at,
    updated_at
)
SELECT
    workspace.workspace_id,
    definition.field_definition_id,
    definition.field_key,
    definition.display_name,
    definition.value_type,
    definition.ai_write_policy,
    'CONFIDENTIAL',
    definition.validation,
    '2026-01-02 00:00:00+00'::timestamp with time zone,
    '2026-01-02 00:00:00+00'::timestamp with time zone
FROM (
    VALUES
        ('00000000-0000-7000-8000-000000000001'::uuid),
        ('00000000-0000-7000-8000-000000000002'::uuid)
) AS workspace(workspace_id)
CROSS JOIN (
    VALUES
        (
            '10000000-0000-7000-8000-000000000101'::uuid,
            'budget_max',
            'Maximum budget',
            'MONEY',
            'ALLOW_EXPLICIT',
            '{"currency":"INR","minimum":0}'::jsonb
        ),
        (
            '10000000-0000-7000-8000-000000000102'::uuid,
            'preferred_location',
            'Preferred location',
            'TEXT',
            'ALLOW_EXPLICIT',
            '{"maxLength":200}'::jsonb
        ),
        (
            '10000000-0000-7000-8000-000000000103'::uuid,
            'property_type',
            'Property type',
            'ENUM',
            'ALLOW_EXPLICIT',
            '{"allowed":["1BHK","2BHK","3BHK","4BHK"]}'::jsonb
        ),
        (
            '10000000-0000-7000-8000-000000000104'::uuid,
            'purchase_timeline',
            'Purchase timeline',
            'TEXT',
            'REQUIRE_CONFIRMATION',
            '{"maxLength":200}'::jsonb
        ),
        (
            '10000000-0000-7000-8000-000000000105'::uuid,
            'selected_property_reference',
            'Selected property',
            'REFERENCE',
            'REQUIRE_CONFIRMATION',
            '{"maxLength":100}'::jsonb
        ),
        (
            '10000000-0000-7000-8000-000000000106'::uuid,
            'preferred_channel',
            'Preferred channel',
            'ENUM',
            'ALLOW_EXPLICIT',
            '{"allowed":["PHONE","WHATSAPP","EMAIL","SMS"]}'::jsonb
        )
) AS definition(
    field_definition_id,
    field_key,
    display_name,
    value_type,
    ai_write_policy,
    validation
)
ON CONFLICT DO NOTHING;

INSERT INTO crm.contact_field_values (
    workspace_id,
    contact_id,
    field_definition_id,
    value,
    classification,
    confidence,
    evidence_type,
    evidence_id,
    updated_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000101',
        '{"amount":6000000,"currency":"INR"}'::jsonb,
        'CONFIRMED', 1, 'SEED_FIXTURE', 'phase1:workspace-a:budget',
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000102',
        '"Whitefield"'::jsonb,
        'CONFIRMED', 1, 'SEED_FIXTURE', 'phase1:workspace-a:location',
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000103',
        '"2BHK"'::jsonb,
        'CONFIRMED', 1, 'SEED_FIXTURE', 'phase1:workspace-a:property-type',
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000101',
        '{"amount":8000000,"currency":"INR"}'::jsonb,
        'CONFIRMED', 1, 'SEED_FIXTURE', 'phase1:workspace-b:budget',
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000102',
        '"Indiranagar"'::jsonb,
        'CONFIRMED', 1, 'SEED_FIXTURE', 'phase1:workspace-b:location',
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000103',
        '"3BHK"'::jsonb,
        'CONFIRMED', 1, 'SEED_FIXTURE', 'phase1:workspace-b:property-type',
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO crm.opportunities (
    workspace_id,
    opportunity_id,
    contact_id,
    stage_code,
    status,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000201',
        '10000000-0000-7000-8000-000000000001',
        'QUALIFIED', 'OPEN',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000201',
        '10000000-0000-7000-8000-000000000001',
        'QUALIFIED', 'OPEN',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO conversation.conversations (
    workspace_id,
    conversation_id,
    channel_code,
    channel_thread_key,
    contact_id,
    agent_id,
    status,
    ownership,
    automation_mode,
    last_message_sequence,
    created_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000301',
        'LOCAL', 'phase1-canonical',
        '10000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000201',
        'OPEN', 'AI', 'AUTOPILOT', 2,
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000301',
        'LOCAL', 'phase1-canonical',
        '10000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000202',
        'OPEN', 'AI', 'AUTOPILOT', 2,
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO conversation.messages (
    workspace_id,
    message_id,
    conversation_id,
    sequence_number,
    direction,
    sender_type,
    sender_agent_id,
    body_text,
    content,
    channel_message_key,
    occurred_at,
    created_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000311',
        '10000000-0000-7000-8000-000000000301',
        1, 'INBOUND', 'CUSTOMER', NULL,
        'I liked WT-102.', '{}', 'phase1-a-1',
        '2026-01-02 00:01:00+00', '2026-01-02 00:01:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000312',
        '10000000-0000-7000-8000-000000000301',
        2, 'OUTBOUND', 'AGENT', '00000000-0000-7000-8000-000000000201',
        'I will keep WT-102 in mind.', '{}', 'phase1-a-2',
        '2026-01-02 00:02:00+00', '2026-01-02 00:02:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000311',
        '10000000-0000-7000-8000-000000000301',
        1, 'INBOUND', 'CUSTOMER', NULL,
        'I liked EV-501.', '{}', 'phase1-b-1',
        '2026-01-02 00:01:00+00', '2026-01-02 00:01:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000312',
        '10000000-0000-7000-8000-000000000301',
        2, 'OUTBOUND', 'AGENT', '00000000-0000-7000-8000-000000000202',
        'I will keep EV-501 in mind.', '{}', 'phase1-b-2',
        '2026-01-02 00:02:00+00', '2026-01-02 00:02:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO memory.memory_records (
    workspace_id,
    memory_id,
    contact_id,
    kind,
    content,
    status,
    confidence,
    importance,
    sensitivity,
    entity_type,
    entity_reference,
    evidence_type,
    evidence_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000401',
        '10000000-0000-7000-8000-000000000001',
        'SEMANTIC_RELATIONSHIP', 'Amit plans to purchase before December 2026.',
        'ACTIVE', 1, 80, 'CONFIDENTIAL', NULL, NULL,
        'SEED_FIXTURE', 'phase1:workspace-a:timeline',
        '2026-01-02 00:03:00+00', '2026-01-02 00:03:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000402',
        '10000000-0000-7000-8000-000000000001',
        'EPISODIC', 'Previously discussed property WT-102.',
        'ACTIVE', 1, 100, 'CONFIDENTIAL', 'PROPERTY', 'WT-102',
        'MESSAGE', '10000000-0000-7000-8000-000000000311',
        '2026-01-02 00:03:00+00', '2026-01-02 00:03:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000401',
        '10000000-0000-7000-8000-000000000001',
        'SEMANTIC_RELATIONSHIP', 'Neha plans to purchase next year.',
        'ACTIVE', 1, 80, 'CONFIDENTIAL', NULL, NULL,
        'SEED_FIXTURE', 'phase1:workspace-b:timeline',
        '2026-01-02 00:03:00+00', '2026-01-02 00:03:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000402',
        '10000000-0000-7000-8000-000000000001',
        'EPISODIC', 'Previously discussed property EV-501.',
        'ACTIVE', 1, 100, 'CONFIDENTIAL', 'PROPERTY', 'EV-501',
        'MESSAGE', '10000000-0000-7000-8000-000000000311',
        '2026-01-02 00:03:00+00', '2026-01-02 00:03:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO memory.memory_evidence (
    workspace_id,
    memory_evidence_id,
    memory_id,
    evidence_type,
    evidence_id,
    excerpt,
    created_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000411',
        '10000000-0000-7000-8000-000000000402',
        'MESSAGE', '10000000-0000-7000-8000-000000000311',
        'I liked WT-102.', '2026-01-02 00:03:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000411',
        '10000000-0000-7000-8000-000000000402',
        'MESSAGE', '10000000-0000-7000-8000-000000000311',
        'I liked EV-501.', '2026-01-02 00:03:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO memory.conversation_summaries (
    workspace_id,
    conversation_id,
    contact_id,
    summary,
    through_sequence,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000301',
        '10000000-0000-7000-8000-000000000001',
        'Amit is a qualified Whitefield 2BHK buyer who discussed WT-102.',
        2, '2026-01-02 00:03:00+00', '2026-01-02 00:03:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000301',
        '10000000-0000-7000-8000-000000000001',
        'Neha is a qualified Indiranagar 3BHK buyer who discussed EV-501.',
        2, '2026-01-02 00:03:00+00', '2026-01-02 00:03:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO knowledge.knowledge_bases (
    workspace_id,
    knowledge_base_id,
    slug,
    display_name,
    status,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000501',
        'viewing-policies', 'Viewing Policies', 'ACTIVE',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000501',
        'viewing-policies', 'Evaluation Viewing Policies', 'ACTIVE',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO knowledge.agent_knowledge_bases (
    workspace_id,
    agent_id,
    knowledge_base_id,
    assigned_at,
    assigned_by_principal_id
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '00000000-0000-7000-8000-000000000201',
        '10000000-0000-7000-8000-000000000501',
        '2026-01-02 00:00:00+00',
        '00000000-0000-7000-8000-000000000101'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000202',
        '10000000-0000-7000-8000-000000000501',
        '2026-01-02 00:00:00+00',
        '00000000-0000-7000-8000-000000000102'
    )
ON CONFLICT DO NOTHING;

INSERT INTO knowledge.sources (
    workspace_id,
    source_id,
    knowledge_base_id,
    source_type,
    title,
    status,
    sensitivity,
    authority,
    metadata,
    created_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000511',
        '10000000-0000-7000-8000-000000000501',
        'MARKDOWN', 'Sunday viewing policy', 'ACTIVE', 'INTERNAL', 'APPROVED',
        '{"fixture":"phase1","authority":"approved-policy"}',
        '00000000-0000-7000-8000-000000000101',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000511',
        '10000000-0000-7000-8000-000000000501',
        'TEXT', 'Weekend viewing policy', 'ACTIVE', 'INTERNAL', 'APPROVED',
        '{"fixture":"phase1","authority":"approved-policy"}',
        '00000000-0000-7000-8000-000000000102',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO knowledge.document_versions (
    workspace_id,
    document_version_id,
    knowledge_base_id,
    source_id,
    version,
    lifecycle_status,
    content,
    content_hash,
    parser_version,
    created_at,
    ready_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000521',
        '10000000-0000-7000-8000-000000000501',
        '10000000-0000-7000-8000-000000000511',
        1, 'READY',
        'Sunday property viewings are available only in slots returned by the authoritative availability service. Never promise or schedule a time without checking current availability.',
        '8f9b61f3f58b991acac04728780cf003b69031f2a051855f0b0c84ce96cf214c',
        'manual-v1',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00',
        '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000521',
        '10000000-0000-7000-8000-000000000501',
        '10000000-0000-7000-8000-000000000511',
        1, 'READY',
        'Weekend viewings require an authoritative availability check. Never promise a slot that the availability service did not return.',
        '8b307ce2a29da02a38c58013d8e5834067701e5303e18596574e006472642aad',
        'manual-v1',
        '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00',
        '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO knowledge.chunks (
    workspace_id,
    chunk_id,
    knowledge_base_id,
    source_id,
    document_version_id,
    ordinal,
    content,
    token_count,
    metadata,
    created_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '10000000-0000-7000-8000-000000000531',
        '10000000-0000-7000-8000-000000000501',
        '10000000-0000-7000-8000-000000000511',
        '10000000-0000-7000-8000-000000000521',
        0,
        'Sunday property viewings are available only in slots returned by the authoritative availability service. Never promise or schedule a time without checking current availability.',
        27, '{"section":"Viewing availability","claimKey":"viewing.availability.authorization","claimValue":"authoritative-check-required"}',
        '2026-01-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '10000000-0000-7000-8000-000000000531',
        '10000000-0000-7000-8000-000000000501',
        '10000000-0000-7000-8000-000000000511',
        '10000000-0000-7000-8000-000000000521',
        0,
        'Weekend viewings require an authoritative availability check. Never promise a slot that the availability service did not return.',
        19, '{"section":"Viewing availability","claimKey":"viewing.availability.authorization","claimValue":"authoritative-check-required"}',
        '2026-01-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

UPDATE knowledge.sources AS source
SET current_document_version_id = version.document_version_id,
    corpus_generation = GREATEST(source.corpus_generation, 1)
FROM knowledge.document_versions AS version
WHERE source.workspace_id = version.workspace_id
  AND source.source_id = version.source_id
  AND version.document_version_id =
      '10000000-0000-7000-8000-000000000521'::uuid
  AND source.current_document_version_id IS DISTINCT FROM
      version.document_version_id;

-- Phase 9 activates the deterministic hybrid knowledge-retrieval policy.
-- Version 6 remains the complete lexical rollback snapshot; embedding rows are
-- indexed separately by the seed runner before this transaction commits.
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
        '00000000-0000-7000-8000-000000000313',
        '00000000-0000-7000-8000-000000000201',
        7,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 9 hybrid-knowledge demo assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"knowledge_retrieval_policy_version":2,"state_policy_version":1,"tool_registry_version":2,"allowed_tools":["crm.update_contact_fields@1","crm.create_task@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000101',
        '2026-09-02 00:00:00+00',
        '2026-09-02 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '00000000-0000-7000-8000-000000000314',
        '00000000-0000-7000-8000-000000000202',
        7,
        'PUBLISHED',
        'You are the bounded deterministic Durbash Phase 9 hybrid-knowledge evaluation assistant.',
        'fake',
        'scripted-phase1',
        '{"temperature":0,"context_policy_version":2,"knowledge_retrieval_policy_version":2,"state_policy_version":1,"tool_registry_version":2,"allowed_tools":["crm.update_contact_fields@1","crm.create_task@1","viewing.check_availability@1"]}'::jsonb,
        '00000000-0000-7000-8000-000000000102',
        '2026-09-02 00:00:00+00',
        '2026-09-02 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

UPDATE agent.agents
SET active_config_version_id = CASE workspace_id
        WHEN '00000000-0000-7000-8000-000000000001'::uuid
            THEN '00000000-0000-7000-8000-000000000313'::uuid
        ELSE '00000000-0000-7000-8000-000000000314'::uuid
    END,
    current_config_version = 7,
    version = GREATEST(version, 7)
WHERE workspace_id IN (
          '00000000-0000-7000-8000-000000000001',
          '00000000-0000-7000-8000-000000000002'
      )
  AND agent_id IN (
          '00000000-0000-7000-8000-000000000201',
          '00000000-0000-7000-8000-000000000202'
      )
  AND current_config_version < 7;

-- Phase 12 exercises tenant-safe Twilio SMS routing without storing any live
-- provider credential. AC/SK values and E.164 numbers are reserved fixtures.
INSERT INTO conversation.channel_bindings (
    workspace_id,
    channel_binding_id,
    channel_code,
    provider_code,
    provider_account_id,
    business_address,
    credential_reference,
    agent_id,
    service_principal_id,
    status,
    created_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '12000000-0000-7000-8000-000000000001',
        'SMS',
        'TWILIO',
        'AC00000000000000000000000000000001',
        '+15550101001',
        'SK00000000000000000000000000000001',
        '00000000-0000-7000-8000-000000000201',
        '00000000-0000-7000-8000-000000000900',
        'ACTIVE',
        '00000000-0000-7000-8000-000000000101',
        '2026-09-04 00:00:00+00',
        '2026-09-04 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '12000000-0000-7000-8000-000000000002',
        'SMS',
        'TWILIO',
        'AC00000000000000000000000000000002',
        '+15550202002',
        'SK00000000000000000000000000000002',
        '00000000-0000-7000-8000-000000000202',
        '00000000-0000-7000-8000-000000000900',
        'ACTIVE',
        '00000000-0000-7000-8000-000000000102',
        '2026-09-04 00:00:00+00',
        '2026-09-04 00:00:00+00'
    )
ON CONFLICT DO NOTHING;

INSERT INTO conversation.contact_channel_addresses (
    workspace_id,
    contact_channel_address_id,
    channel_binding_id,
    channel_code,
    contact_id,
    address,
    status,
    consent_status,
    consent_source,
    consent_recorded_at,
    created_by_principal_id,
    created_at,
    updated_at
)
VALUES
    (
        '00000000-0000-7000-8000-000000000001',
        '12000000-0000-7000-8000-000000000011',
        '12000000-0000-7000-8000-000000000001',
        'SMS',
        '10000000-0000-7000-8000-000000000001',
        '+15551111001',
        'ACTIVE',
        'OPTED_IN',
        'TEST_FIXTURE',
        '2026-09-04 00:00:00+00',
        '00000000-0000-7000-8000-000000000101',
        '2026-09-04 00:00:00+00',
        '2026-09-04 00:00:00+00'
    ),
    (
        '00000000-0000-7000-8000-000000000002',
        '12000000-0000-7000-8000-000000000012',
        '12000000-0000-7000-8000-000000000002',
        'SMS',
        '10000000-0000-7000-8000-000000000001',
        '+15552222002',
        'ACTIVE',
        'OPTED_IN',
        'TEST_FIXTURE',
        '2026-09-04 00:00:00+00',
        '00000000-0000-7000-8000-000000000102',
        '2026-09-04 00:00:00+00',
        '2026-09-04 00:00:00+00'
    )
ON CONFLICT DO NOTHING;
