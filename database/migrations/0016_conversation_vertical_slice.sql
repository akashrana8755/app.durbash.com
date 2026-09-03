-- Migration 0016: durable local-channel conversations and messages.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE conversation.conversations (
    workspace_id uuid NOT NULL,
    conversation_id uuid NOT NULL DEFAULT uuidv7(),
    channel_code text NOT NULL DEFAULT 'LOCAL'
        CHECK (channel_code = 'LOCAL'),
    channel_thread_key text,
    contact_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'OPEN'
        CHECK (status IN (
            'OPEN', 'WAITING_CUSTOMER', 'WAITING_INTERNAL',
            'RESOLVED', 'ARCHIVED', 'BLOCKED'
        )),
    ownership text NOT NULL DEFAULT 'AI'
        CHECK (ownership IN ('AI', 'HUMAN', 'UNASSIGNED', 'HYBRID')),
    automation_mode text NOT NULL DEFAULT 'AUTOPILOT'
        CHECK (automation_mode IN ('AUTOPILOT', 'ASSIST', 'OFF')),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    last_message_sequence bigint NOT NULL DEFAULT 0
        CHECK (last_message_sequence >= 0),
    created_by_principal_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    resolved_at timestamp with time zone,
    PRIMARY KEY (workspace_id, conversation_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    CHECK (channel_thread_key IS NULL OR pg_catalog.btrim(channel_thread_key) <> ''),
    CHECK ((status = 'RESOLVED') = (resolved_at IS NOT NULL))
);

COMMENT ON TABLE conversation.conversations IS
    '@tenant Conversation state, ownership, automation mode, and serialization version.';

CREATE UNIQUE INDEX conversations_channel_thread_unique
ON conversation.conversations (workspace_id, channel_code, channel_thread_key)
WHERE channel_thread_key IS NOT NULL;

CREATE INDEX conversations_contact_timeline_idx
ON conversation.conversations (workspace_id, contact_id, updated_at DESC, conversation_id);

CREATE INDEX conversations_agent_open_idx
ON conversation.conversations (workspace_id, agent_id, updated_at DESC, conversation_id)
WHERE status IN ('OPEN', 'WAITING_CUSTOMER', 'WAITING_INTERNAL', 'BLOCKED');

CREATE TRIGGER conversations_touch_updated_at
BEFORE UPDATE ON conversation.conversations
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE conversation.messages (
    workspace_id uuid NOT NULL,
    message_id uuid NOT NULL DEFAULT uuidv7(),
    conversation_id uuid NOT NULL,
    sequence_number bigint NOT NULL CHECK (sequence_number > 0),
    direction text NOT NULL
        CHECK (direction IN ('INBOUND', 'OUTBOUND', 'INTERNAL')),
    sender_type text NOT NULL
        CHECK (sender_type IN ('CUSTOMER', 'HUMAN', 'AGENT', 'SYSTEM')),
    sender_principal_id uuid,
    sender_agent_id uuid,
    body_text text NOT NULL
        CHECK (pg_catalog.btrim(body_text) <> '')
        CHECK (pg_catalog.octet_length(body_text) <= 32768),
    content jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(content) = 'object'),
    channel_message_key text,
    producer_agent_run_id uuid,
    status text NOT NULL DEFAULT 'PERSISTED'
        CHECK (status IN ('PERSISTED', 'SUPPRESSED')),
    occurred_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, message_id),
    UNIQUE (workspace_id, conversation_id, sequence_number),
    UNIQUE (workspace_id, conversation_id, message_id),
    FOREIGN KEY (workspace_id, conversation_id)
        REFERENCES conversation.conversations (workspace_id, conversation_id) ON DELETE RESTRICT,
    FOREIGN KEY (sender_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    FOREIGN KEY (workspace_id, sender_agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    CHECK (channel_message_key IS NULL OR pg_catalog.btrim(channel_message_key) <> ''),
    CHECK (
        (direction = 'INBOUND' AND sender_type IN ('CUSTOMER', 'HUMAN'))
        OR (direction = 'OUTBOUND' AND sender_type IN ('HUMAN', 'AGENT'))
        OR (direction = 'INTERNAL' AND sender_type IN ('HUMAN', 'AGENT', 'SYSTEM'))
    ),
    CHECK ((sender_type = 'HUMAN') = (sender_principal_id IS NOT NULL)),
    CHECK ((sender_type = 'AGENT') = (sender_agent_id IS NOT NULL)),
    CHECK (sender_type <> 'CUSTOMER' OR sender_principal_id IS NULL),
    CHECK (sender_type <> 'SYSTEM' OR (sender_principal_id IS NULL AND sender_agent_id IS NULL))
);

COMMENT ON TABLE conversation.messages IS
    '@tenant Append-only persisted message history; reasoning starts only after inbound insertion commits.';

CREATE UNIQUE INDEX messages_channel_key_unique
ON conversation.messages (workspace_id, conversation_id, channel_message_key)
WHERE channel_message_key IS NOT NULL;

CREATE INDEX messages_conversation_timeline_idx
ON conversation.messages (workspace_id, conversation_id, sequence_number, message_id);
