-- Migration 0036: guarded Twilio SMS channel identity and delivery evidence.
--
-- Provider credentials and raw webhook payloads are deliberately excluded.
-- Every retained provider receipt is normalized, bounded, and fingerprinted.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE conversation.channel_bindings (
    workspace_id uuid NOT NULL,
    channel_binding_id uuid NOT NULL DEFAULT uuidv7(),
    channel_code text NOT NULL DEFAULT 'SMS'
        CHECK (channel_code = 'SMS'),
    provider_code text NOT NULL DEFAULT 'TWILIO'
        CHECK (provider_code = 'TWILIO'),
    provider_account_id text NOT NULL
        CHECK (provider_account_id ~ '^AC[0-9A-Fa-f]{32}$'),
    business_address text NOT NULL
        CHECK (business_address ~ '^\+[1-9][0-9]{7,14}$'),
    credential_reference text NOT NULL
        CHECK (credential_reference ~ '^SK[0-9A-Fa-f]{32}$'),
    agent_id uuid NOT NULL,
    service_principal_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'DISABLED')),
    created_by_principal_id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, channel_binding_id),
    UNIQUE (workspace_id, channel_binding_id, channel_code),
    UNIQUE (workspace_id, channel_binding_id, channel_code, agent_id),
    UNIQUE (
        workspace_id,
        channel_binding_id,
        provider_code,
        provider_account_id
    ),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, service_principal_id)
        REFERENCES iam.workspace_memberships (workspace_id, principal_id)
        ON DELETE RESTRICT,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE RESTRICT
);

COMMENT ON TABLE conversation.channel_bindings IS
    '@tenant Server-owned SMS routing bindings. Provider API secrets and auth tokens must never be stored here.';
COMMENT ON COLUMN conversation.channel_bindings.provider_account_id IS
    'Twilio Account SID identifier; it is not an authentication secret.';
COMMENT ON COLUMN conversation.channel_bindings.credential_reference IS
    'Twilio API Key SID; never the API key secret.';

CREATE UNIQUE INDEX channel_bindings_provider_route_unique
ON conversation.channel_bindings (
    provider_code,
    provider_account_id,
    business_address
);

CREATE INDEX channel_bindings_workspace_status_idx
ON conversation.channel_bindings (
    workspace_id,
    status,
    channel_binding_id
);

CREATE TRIGGER channel_bindings_touch_updated_at
BEFORE UPDATE ON conversation.channel_bindings
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE conversation.contact_channel_addresses (
    workspace_id uuid NOT NULL,
    contact_channel_address_id uuid NOT NULL DEFAULT uuidv7(),
    channel_binding_id uuid NOT NULL,
    channel_code text NOT NULL DEFAULT 'SMS'
        CHECK (channel_code = 'SMS'),
    contact_id uuid NOT NULL,
    address text NOT NULL
        CHECK (address ~ '^\+[1-9][0-9]{7,14}$'),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'BLOCKED')),
    consent_status text NOT NULL DEFAULT 'UNKNOWN'
        CHECK (consent_status IN ('UNKNOWN', 'OPTED_IN', 'OPTED_OUT')),
    consent_source text CHECK (
        consent_source IS NULL
        OR (
            pg_catalog.length(consent_source) BETWEEN 1 AND 64
            AND consent_source ~ '^[A-Z][A-Z0-9_]{0,63}$'
        )
    ),
    consent_recorded_at timestamp with time zone,
    opted_out_at timestamp with time zone,
    created_by_principal_id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, contact_channel_address_id),
    UNIQUE (
        workspace_id,
        channel_binding_id,
        address
    ),
    UNIQUE (
        workspace_id,
        contact_channel_address_id,
        channel_binding_id
    ),
    UNIQUE (
        workspace_id,
        contact_channel_address_id,
        channel_binding_id,
        contact_id
    ),
    FOREIGN KEY (workspace_id, channel_binding_id, channel_code)
        REFERENCES conversation.channel_bindings (
            workspace_id,
            channel_binding_id,
            channel_code
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE RESTRICT,
    CONSTRAINT contact_channel_addresses_consent_evidence_check CHECK (
        (consent_status = 'UNKNOWN'
            AND consent_source IS NULL
            AND consent_recorded_at IS NULL)
        OR (consent_status IN ('OPTED_IN', 'OPTED_OUT')
            AND consent_source IS NOT NULL
            AND consent_recorded_at IS NOT NULL)
    ),
    CONSTRAINT contact_channel_addresses_opt_out_check CHECK (
        (consent_status = 'OPTED_OUT') = (opted_out_at IS NOT NULL)
    )
);

COMMENT ON TABLE conversation.contact_channel_addresses IS
    '@tenant Pre-provisioned contact-to-SMS identities with explicit consent and suppression state.';

CREATE INDEX contact_channel_addresses_contact_idx
ON conversation.contact_channel_addresses (
    workspace_id,
    contact_id,
    status,
    contact_channel_address_id
);

CREATE INDEX contact_channel_addresses_inbound_resolution_idx
ON conversation.contact_channel_addresses (
    workspace_id,
    channel_binding_id,
    address
)
WHERE status = 'ACTIVE';

CREATE TRIGGER contact_channel_addresses_touch_updated_at
BEFORE UPDATE ON conversation.contact_channel_addresses
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE conversation.conversations
    DROP CONSTRAINT conversations_channel_code_check,
    ADD COLUMN channel_binding_id uuid,
    ADD COLUMN contact_channel_address_id uuid,
    ADD CONSTRAINT conversations_channel_code_check
        CHECK (channel_code IN ('LOCAL', 'SMS')) NOT VALID,
    ADD CONSTRAINT conversations_channel_binding_fkey
        FOREIGN KEY (workspace_id, channel_binding_id, channel_code)
        REFERENCES conversation.channel_bindings (
            workspace_id,
            channel_binding_id,
            channel_code
        ) ON DELETE RESTRICT,
    ADD CONSTRAINT conversations_channel_agent_fkey
        FOREIGN KEY (
            workspace_id,
            channel_binding_id,
            channel_code,
            agent_id
        ) REFERENCES conversation.channel_bindings (
            workspace_id,
            channel_binding_id,
            channel_code,
            agent_id
        ) ON DELETE RESTRICT,
    ADD CONSTRAINT conversations_contact_channel_address_fkey
        FOREIGN KEY (
            workspace_id,
            contact_channel_address_id,
            channel_binding_id
        ) REFERENCES conversation.contact_channel_addresses (
            workspace_id,
            contact_channel_address_id,
            channel_binding_id
        ) ON DELETE RESTRICT,
    ADD CONSTRAINT conversations_contact_channel_identity_fkey
        FOREIGN KEY (
            workspace_id,
            contact_channel_address_id,
            channel_binding_id,
            contact_id
        ) REFERENCES conversation.contact_channel_addresses (
            workspace_id,
            contact_channel_address_id,
            channel_binding_id,
            contact_id
        ) ON DELETE RESTRICT,
    ADD CONSTRAINT conversations_delivery_binding_identity_unique
        UNIQUE (workspace_id, conversation_id, channel_binding_id),
    ADD CONSTRAINT conversations_channel_binding_shape_check CHECK (
        (channel_code = 'LOCAL'
            AND channel_binding_id IS NULL
            AND contact_channel_address_id IS NULL)
        OR (
            channel_code = 'SMS'
            AND channel_binding_id IS NOT NULL
            AND contact_channel_address_id IS NOT NULL
            AND channel_thread_key IS NOT NULL
        )
    ) NOT VALID,
    ADD CONSTRAINT conversations_channel_thread_key_size_check CHECK (
        channel_thread_key IS NULL
        OR (
            pg_catalog.length(channel_thread_key) BETWEEN 1 AND 256
            AND pg_catalog.octet_length(channel_thread_key) <= 1024
            AND channel_thread_key !~ '[[:cntrl:]]'
        )
    ) NOT VALID;

ALTER TABLE conversation.conversations
    VALIDATE CONSTRAINT conversations_channel_code_check;
ALTER TABLE conversation.conversations
    VALIDATE CONSTRAINT conversations_channel_binding_shape_check;
ALTER TABLE conversation.conversations
    VALIDATE CONSTRAINT conversations_channel_thread_key_size_check;

CREATE INDEX conversations_channel_binding_idx
ON conversation.conversations (
    workspace_id,
    channel_binding_id,
    updated_at DESC,
    conversation_id
)
WHERE channel_binding_id IS NOT NULL;

ALTER TABLE conversation.messages
    ADD COLUMN delivery_status text,
    ADD COLUMN provider_message_id text,
    ADD CONSTRAINT messages_delivery_status_check CHECK (
        delivery_status IS NULL
        OR delivery_status IN (
            'PENDING',
            'SENDING',
            'SENT',
            'DELIVERED',
            'READ',
            'FAILED',
            'SUPPRESSED',
            'CANCELLED',
            'RECONCILIATION_REQUIRED'
        )
    ) NOT VALID,
    ADD CONSTRAINT messages_provider_message_id_check CHECK (
        provider_message_id IS NULL
        OR (
            pg_catalog.length(provider_message_id) BETWEEN 1 AND 128
            AND provider_message_id ~ '^[A-Za-z0-9]+$'
        )
    ) NOT VALID;

ALTER TABLE conversation.messages
    VALIDATE CONSTRAINT messages_delivery_status_check;
ALTER TABLE conversation.messages
    VALIDATE CONSTRAINT messages_provider_message_id_check;

CREATE UNIQUE INDEX messages_provider_message_unique
ON conversation.messages (workspace_id, provider_message_id)
WHERE provider_message_id IS NOT NULL;

CREATE TABLE conversation.provider_events (
    workspace_id uuid NOT NULL,
    provider_event_id uuid NOT NULL DEFAULT uuidv7(),
    channel_binding_id uuid NOT NULL,
    provider_code text NOT NULL DEFAULT 'TWILIO'
        CHECK (provider_code = 'TWILIO'),
    provider_account_id text NOT NULL
        CHECK (provider_account_id ~ '^AC[0-9A-Fa-f]{32}$'),
    event_kind text NOT NULL
        CHECK (event_kind IN ('INBOUND_MESSAGE', 'DELIVERY_STATUS')),
    provider_event_key text NOT NULL CHECK (
        pg_catalog.length(provider_event_key) BETWEEN 1 AND 256
        AND provider_event_key !~ '[[:cntrl:][:space:]]'
    ),
    provider_message_id text CHECK (
        provider_message_id IS NULL
        OR provider_message_id ~ '^[A-Za-z0-9]{1,128}$'
    ),
    source_address_e164 text CHECK (
        source_address_e164 IS NULL
        OR source_address_e164 ~ '^\+[1-9][0-9]{7,14}$'
    ),
    payload_fingerprint text NOT NULL
        CHECK (payload_fingerprint ~ '^[0-9a-f]{64}$'),
    processing_status text NOT NULL DEFAULT 'RECEIVED'
        CHECK (processing_status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')),
    conversation_id uuid,
    message_id uuid,
    failure_code text CHECK (
        failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
    ),
    received_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    processed_at timestamp with time zone,
    PRIMARY KEY (workspace_id, provider_event_id),
    UNIQUE (workspace_id, provider_event_id, channel_binding_id),
    FOREIGN KEY (
        workspace_id,
        channel_binding_id,
        provider_code,
        provider_account_id
    ) REFERENCES conversation.channel_bindings (
        workspace_id,
        channel_binding_id,
        provider_code,
        provider_account_id
    ) ON DELETE RESTRICT,
    CONSTRAINT provider_events_message_conversation_fkey
        FOREIGN KEY (workspace_id, conversation_id, message_id)
        REFERENCES conversation.messages (
            workspace_id,
            conversation_id,
            message_id
        ) ON DELETE RESTRICT,
    CONSTRAINT provider_events_conversation_binding_fkey
        FOREIGN KEY (workspace_id, conversation_id, channel_binding_id)
        REFERENCES conversation.conversations (
            workspace_id,
            conversation_id,
            channel_binding_id
        ) ON DELETE RESTRICT,
    CONSTRAINT provider_events_message_link_check CHECK (
        (conversation_id IS NULL) = (message_id IS NULL)
    ),
    CONSTRAINT provider_events_processing_evidence_check CHECK (
        (processing_status = 'RECEIVED'
            AND processed_at IS NULL
            AND failure_code IS NULL)
        OR (processing_status IN ('PROCESSED', 'IGNORED')
            AND processed_at IS NOT NULL
            AND failure_code IS NULL)
        OR (processing_status = 'FAILED'
            AND processed_at IS NOT NULL
            AND failure_code IS NOT NULL)
    )
);

COMMENT ON TABLE conversation.provider_events IS
    '@tenant Durable idempotency receipts containing normalized provider identifiers and a payload SHA-256, never a raw webhook body.';
COMMENT ON COLUMN conversation.provider_events.provider_event_key IS
    'Canonical adapter-derived event identity. Identical provider retries must derive the same key and fingerprint.';

CREATE UNIQUE INDEX provider_events_global_replay_unique
ON conversation.provider_events (
    provider_code,
    provider_account_id,
    provider_event_key
);

CREATE INDEX provider_events_processing_idx
ON conversation.provider_events (
    workspace_id,
    processing_status,
    received_at,
    provider_event_id
)
WHERE processing_status = 'RECEIVED';

CREATE INDEX provider_events_message_idx
ON conversation.provider_events (
    workspace_id,
    conversation_id,
    message_id,
    received_at
)
WHERE message_id IS NOT NULL;

CREATE TABLE conversation.delivery_attempts (
    workspace_id uuid NOT NULL,
    delivery_attempt_id uuid NOT NULL DEFAULT uuidv7(),
    conversation_id uuid NOT NULL,
    message_id uuid NOT NULL,
    channel_binding_id uuid NOT NULL,
    attempt_number integer NOT NULL CHECK (attempt_number BETWEEN 1 AND 100),
    logical_idempotency_key text NOT NULL CHECK (
        pg_catalog.length(logical_idempotency_key) BETWEEN 1 AND 256
        AND logical_idempotency_key !~ '[[:cntrl:][:space:]]'
    ),
    provider_message_id text CHECK (
        provider_message_id IS NULL
        OR provider_message_id ~ '^[A-Za-z0-9]{1,128}$'
    ),
    conflicting_provider_message_id text CHECK (
        conflicting_provider_message_id IS NULL
        OR conflicting_provider_message_id ~ '^[A-Za-z0-9]{1,128}$'
    ),
    provider_request_id text CHECK (
        provider_request_id IS NULL
        OR (
            pg_catalog.length(provider_request_id) BETWEEN 1 AND 128
            AND provider_request_id !~ '[[:cntrl:][:space:]]'
        )
    ),
    provider_status text CHECK (
        provider_status IS NULL
        OR provider_status ~ '^[a-z][a-z0-9_-]{0,63}$'
    ),
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN (
            'PENDING',
            'SENDING',
            'SENT',
            'DELIVERED',
            'READ',
            'FAILED',
            'SUPPRESSED',
            'CANCELLED',
            'RECONCILIATION_REQUIRED'
        )),
    error_code text CHECK (
        error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
    ),
    retryable boolean NOT NULL DEFAULT false,
    provider_response_fingerprint text CHECK (
        provider_response_fingerprint IS NULL
        OR provider_response_fingerprint ~ '^[0-9a-f]{64}$'
    ),
    started_at timestamp with time zone,
    accepted_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, delivery_attempt_id),
    UNIQUE (workspace_id, message_id, attempt_number),
    UNIQUE (
        workspace_id,
        channel_binding_id,
        logical_idempotency_key,
        attempt_number
    ),
    FOREIGN KEY (workspace_id, message_id)
        REFERENCES conversation.messages (workspace_id, message_id)
        ON DELETE RESTRICT,
    CONSTRAINT delivery_attempts_message_conversation_fkey
        FOREIGN KEY (workspace_id, conversation_id, message_id)
        REFERENCES conversation.messages (
            workspace_id,
            conversation_id,
            message_id
        ) ON DELETE RESTRICT,
    CONSTRAINT delivery_attempts_conversation_binding_fkey
        FOREIGN KEY (workspace_id, conversation_id, channel_binding_id)
        REFERENCES conversation.conversations (
            workspace_id,
            conversation_id,
            channel_binding_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, channel_binding_id)
        REFERENCES conversation.channel_bindings (
            workspace_id,
            channel_binding_id
        ) ON DELETE RESTRICT,
    CONSTRAINT delivery_attempts_provider_acceptance_check CHECK (
        status NOT IN ('SENT', 'DELIVERED', 'READ')
        OR (provider_message_id IS NOT NULL AND accepted_at IS NOT NULL)
    ),
    CONSTRAINT delivery_attempts_started_check CHECK (
        status = 'PENDING' OR started_at IS NOT NULL
    ),
    CONSTRAINT delivery_attempts_terminal_evidence_check CHECK (
        status NOT IN (
            'DELIVERED',
            'READ',
            'FAILED',
            'SUPPRESSED',
            'CANCELLED',
            'RECONCILIATION_REQUIRED'
        )
        OR completed_at IS NOT NULL
    ),
    CONSTRAINT delivery_attempts_failure_evidence_check CHECK (
        status NOT IN ('FAILED', 'SUPPRESSED', 'CANCELLED', 'RECONCILIATION_REQUIRED')
        OR error_code IS NOT NULL
    ),
    CONSTRAINT delivery_attempts_provider_identity_conflict_check CHECK (
        (
            conflicting_provider_message_id IS NULL
            AND error_code IS DISTINCT FROM
                'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
        )
        OR (
            status = 'RECONCILIATION_REQUIRED'
            AND error_code = 'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
            AND provider_message_id IS NOT NULL
            AND conflicting_provider_message_id IS NOT NULL
            AND conflicting_provider_message_id <> provider_message_id
            AND provider_response_fingerprint IS NOT NULL
        )
    ),
    CHECK (accepted_at IS NULL OR started_at IS NULL OR accepted_at >= started_at),
    CHECK (completed_at IS NULL OR started_at IS NULL OR completed_at >= started_at)
);

COMMENT ON TABLE conversation.delivery_attempts IS
    '@tenant Durable provider-send attempts. Ambiguous network outcomes require reconciliation and are never blindly resent.';
COMMENT ON COLUMN conversation.delivery_attempts.provider_response_fingerprint IS
    'SHA-256 of the bounded normalized provider response; raw provider responses are forbidden.';
COMMENT ON COLUMN conversation.delivery_attempts.conflicting_provider_message_id IS
    'Contradictory Message SID observed from either a signed callback or synchronous provider response after the other path bound a different canonical SID; non-null values remain reconciliation-held.';

CREATE UNIQUE INDEX delivery_attempts_provider_message_unique
ON conversation.delivery_attempts (
    workspace_id,
    channel_binding_id,
    provider_message_id
)
WHERE provider_message_id IS NOT NULL;

CREATE INDEX delivery_attempts_message_timeline_idx
ON conversation.delivery_attempts (
    workspace_id,
    message_id,
    attempt_number
);

CREATE INDEX delivery_attempts_reconciliation_idx
ON conversation.delivery_attempts (
    workspace_id,
    status,
    updated_at,
    delivery_attempt_id
)
WHERE status IN ('PENDING', 'SENDING', 'RECONCILIATION_REQUIRED');

CREATE TRIGGER delivery_attempts_touch_updated_at
BEFORE UPDATE ON conversation.delivery_attempts
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE conversation.delivery_events (
    workspace_id uuid NOT NULL,
    delivery_event_id uuid NOT NULL DEFAULT uuidv7(),
    delivery_attempt_id uuid NOT NULL,
    event_number integer NOT NULL CHECK (event_number > 0),
    event_type text NOT NULL CHECK (event_type IN (
        'ATTEMPT_CREATED',
        'SEND_STARTED',
        'SEND_ACCEPTED',
        'SEND_FAILED',
        'SEND_SUPPRESSED',
        'SEND_CANCELLED',
        'RECONCILIATION_REQUIRED',
        'DELIVERY_STATUS_APPLIED',
        'CALLBACK_IGNORED'
    )),
    from_status text CHECK (
        from_status IS NULL
        OR from_status IN (
            'PENDING', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED',
            'SUPPRESSED', 'CANCELLED', 'RECONCILIATION_REQUIRED'
        )
    ),
    to_status text NOT NULL CHECK (to_status IN (
        'PENDING', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED',
        'SUPPRESSED', 'CANCELLED', 'RECONCILIATION_REQUIRED'
    )),
    provider_event_id uuid,
    provider_status text CHECK (
        provider_status IS NULL
        OR provider_status ~ '^[a-z][a-z0-9_-]{0,63}$'
    ),
    failure_code text CHECK (
        failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
    ),
    occurred_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    created_at timestamp with time zone NOT NULL
        DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, delivery_event_id),
    UNIQUE (workspace_id, delivery_attempt_id, event_number),
    FOREIGN KEY (workspace_id, delivery_attempt_id)
        REFERENCES conversation.delivery_attempts (
            workspace_id,
            delivery_attempt_id
        ) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, provider_event_id)
        REFERENCES conversation.provider_events (
            workspace_id,
            provider_event_id
        ) ON DELETE RESTRICT
);

COMMENT ON TABLE conversation.delivery_events IS
    '@tenant Append-only normalized evidence for every outbound delivery transition; raw provider payloads are forbidden.';

CREATE UNIQUE INDEX delivery_events_provider_receipt_unique
ON conversation.delivery_events (workspace_id, provider_event_id)
WHERE provider_event_id IS NOT NULL;

CREATE INDEX delivery_events_attempt_timeline_idx
ON conversation.delivery_events (
    workspace_id,
    delivery_attempt_id,
    event_number
);

CREATE FUNCTION conversation.enforce_provider_event_identity_immutability()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.provider_event_id IS DISTINCT FROM OLD.provider_event_id
       OR NEW.channel_binding_id IS DISTINCT FROM OLD.channel_binding_id
       OR NEW.provider_code IS DISTINCT FROM OLD.provider_code
       OR NEW.provider_account_id IS DISTINCT FROM OLD.provider_account_id
       OR NEW.event_kind IS DISTINCT FROM OLD.event_kind
       OR NEW.provider_event_key IS DISTINCT FROM OLD.provider_event_key
       OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id
       OR NEW.source_address_e164 IS DISTINCT FROM OLD.source_address_e164
       OR NEW.payload_fingerprint IS DISTINCT FROM OLD.payload_fingerprint
       OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
        RAISE EXCEPTION USING
            ERRCODE = '55000',
            MESSAGE = 'provider event identity and fingerprint are immutable';
    END IF;

    RETURN NEW;
END
$function$;

CREATE TRIGGER provider_events_enforce_identity_immutability
BEFORE UPDATE ON conversation.provider_events
FOR EACH ROW EXECUTE FUNCTION conversation.enforce_provider_event_identity_immutability();

CREATE FUNCTION conversation.reject_delivery_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
    RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'delivery events are append-only';
END
$function$;

CREATE TRIGGER delivery_events_reject_mutation
BEFORE UPDATE OR DELETE ON conversation.delivery_events
FOR EACH ROW EXECUTE FUNCTION conversation.reject_delivery_event_mutation();

DO $policies$
DECLARE
    v_relation text;
    v_policy_prefix text;
BEGIN
    FOREACH v_relation IN ARRAY ARRAY[
        'conversation.channel_bindings',
        'conversation.contact_channel_addresses',
        'conversation.provider_events',
        'conversation.delivery_attempts',
        'conversation.delivery_events'
    ]
    LOOP
        v_policy_prefix := pg_catalog.replace(v_relation, '.', '_');
        EXECUTE pg_catalog.format(
            'ALTER TABLE %s ENABLE ROW LEVEL SECURITY',
            v_relation
        );
        EXECUTE pg_catalog.format(
            'ALTER TABLE %s FORCE ROW LEVEL SECURITY',
            v_relation
        );
        EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR ALL TO durbash_owner USING (true) WITH CHECK (true)',
            v_policy_prefix || '_owner_maintenance',
            v_relation
        );
        EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR ALL TO durbash_app, durbash_worker '
            || 'USING (workspace_id = platform.current_workspace_id()) '
            || 'WITH CHECK (workspace_id = platform.current_workspace_id())',
            v_policy_prefix || '_tenant_access',
            v_relation
        );
    END LOOP;
END
$policies$;

CREATE FUNCTION conversation.resolve_twilio_sms_binding(
    p_provider_account_id text,
    p_business_address text
)
RETURNS TABLE (
    workspace_id uuid,
    channel_binding_id uuid,
    service_principal_id uuid,
    agent_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF p_provider_account_id IS NULL
       OR p_provider_account_id !~ '^AC[0-9A-Fa-f]{32}$' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'provider account identifier is invalid';
    END IF;
    IF p_business_address IS NULL
       OR p_business_address !~ '^\+[1-9][0-9]{7,14}$' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'business SMS address is invalid';
    END IF;
    RETURN QUERY
    SELECT binding.workspace_id,
           binding.channel_binding_id,
           binding.service_principal_id,
           binding.agent_id
    FROM conversation.channel_bindings AS binding
    JOIN platform.workspaces AS workspace
      ON workspace.workspace_id = binding.workspace_id
     AND workspace.status = 'ACTIVE'
    JOIN iam.principals AS principal
      ON principal.principal_id = binding.service_principal_id
     AND principal.principal_type = 'SERVICE'
     AND principal.status = 'ACTIVE'
    JOIN iam.workspace_memberships AS membership
      ON membership.workspace_id = binding.workspace_id
     AND membership.principal_id = binding.service_principal_id
     AND membership.role = 'SERVICE'
     AND membership.status = 'ACTIVE'
    JOIN agent.agents AS configured_agent
      ON configured_agent.workspace_id = binding.workspace_id
     AND configured_agent.agent_id = binding.agent_id
     AND configured_agent.status = 'ACTIVE'
     AND configured_agent.active_config_version_id IS NOT NULL
    JOIN agent.agent_config_versions AS active_config
      ON active_config.workspace_id = configured_agent.workspace_id
     AND active_config.agent_id = configured_agent.agent_id
     AND active_config.agent_config_version_id =
         configured_agent.active_config_version_id
     AND active_config.lifecycle_status = 'PUBLISHED'
    WHERE binding.provider_code = 'TWILIO'
      AND binding.channel_code = 'SMS'
      AND binding.provider_account_id = p_provider_account_id
      AND binding.business_address = p_business_address;
END
$function$;

CREATE FUNCTION conversation.lock_twilio_sms_inbound_binding_authority(
    p_workspace_id uuid,
    p_channel_binding_id uuid,
    p_service_principal_id uuid,
    p_agent_id uuid,
    p_provider_account_id text,
    p_business_address text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_authorized boolean;
BEGIN
    IF p_workspace_id IS NULL
       OR p_channel_binding_id IS NULL
       OR p_service_principal_id IS NULL
       OR p_agent_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22004',
            MESSAGE = 'SMS inbound binding authority identity is required';
    END IF;
    IF p_provider_account_id IS NULL
       OR p_provider_account_id !~ '^AC[0-9A-Fa-f]{32}$' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'provider account identifier is invalid';
    END IF;
    IF p_business_address IS NULL
       OR p_business_address !~ '^\+[1-9][0-9]{7,14}$' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'business SMS address is invalid';
    END IF;
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_service_principal_id IS DISTINCT FROM
          platform.current_principal_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'SMS inbound binding authority tenant identity does not match';
    END IF;

    -- This admission lock serializes a known inbound message with every
    -- mutable row that can revoke the resolver-returned binding authority.
    -- The caller re-selects permissions and the active config after this
    -- function returns while these locks remain held by its transaction.
    SELECT workspace.status = 'ACTIVE'
           AND workspace.deleted_at IS NULL
           AND principal.principal_type = 'SERVICE'
           AND principal.status = 'ACTIVE'
           AND membership.role = 'SERVICE'
           AND membership.status = 'ACTIVE'
           AND configured_agent.status = 'ACTIVE'
           AND configured_agent.active_config_version_id IS NOT NULL
           AND active_config.lifecycle_status = 'PUBLISHED'
           AND binding.provider_code = 'TWILIO'
           AND binding.channel_code = 'SMS'
           AND binding.status = 'ACTIVE'
      INTO v_authorized
      FROM conversation.channel_bindings AS binding
      JOIN platform.workspaces AS workspace
        ON workspace.workspace_id = binding.workspace_id
      JOIN iam.principals AS principal
        ON principal.principal_id = binding.service_principal_id
      JOIN iam.workspace_memberships AS membership
        ON membership.workspace_id = binding.workspace_id
       AND membership.principal_id = binding.service_principal_id
      JOIN agent.agents AS configured_agent
        ON configured_agent.workspace_id = binding.workspace_id
       AND configured_agent.agent_id = binding.agent_id
      JOIN agent.agent_config_versions AS active_config
        ON active_config.workspace_id = configured_agent.workspace_id
       AND active_config.agent_id = configured_agent.agent_id
       AND active_config.agent_config_version_id =
           configured_agent.active_config_version_id
     WHERE binding.workspace_id = p_workspace_id
       AND binding.channel_binding_id = p_channel_binding_id
       AND binding.service_principal_id = p_service_principal_id
       AND binding.agent_id = p_agent_id
       AND binding.provider_account_id = p_provider_account_id
       AND binding.business_address = p_business_address
     FOR UPDATE OF binding,
                   workspace,
                   principal,
                   membership,
                   configured_agent,
                   active_config;

    RETURN COALESCE(v_authorized, false);
END
$function$;

CREATE FUNCTION conversation.lock_twilio_sms_inbound_contact_address(
    p_workspace_id uuid,
    p_channel_binding_id uuid,
    p_service_principal_id uuid,
    p_contact_address text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_authorized boolean;
BEGIN
    IF p_workspace_id IS NULL
       OR p_channel_binding_id IS NULL
       OR p_service_principal_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22004',
            MESSAGE = 'SMS inbound contact authority identity is required';
    END IF;
    IF p_contact_address IS NULL
       OR p_contact_address !~ '^\+[1-9][0-9]{7,14}$' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'contact SMS address is invalid';
    END IF;
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_service_principal_id IS DISTINCT FROM
          platform.current_principal_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'SMS inbound contact authority tenant identity does not match';
    END IF;

    -- Consent is intentionally not required here: a known customer message is
    -- retained after opt-out, but the caller re-selects the locked consent row
    -- and must not create an autonomous run unless current consent permits it.
    SELECT binding.provider_code = 'TWILIO'
           AND binding.channel_code = 'SMS'
           AND binding.status = 'ACTIVE'
           AND channel_address.channel_code = 'SMS'
           AND channel_address.status = 'ACTIVE'
           AND contact.status = 'ACTIVE'
      INTO v_authorized
      FROM conversation.contact_channel_addresses AS channel_address
      JOIN crm.contacts AS contact
        ON contact.workspace_id = channel_address.workspace_id
       AND contact.contact_id = channel_address.contact_id
      JOIN conversation.channel_bindings AS binding
        ON binding.workspace_id = channel_address.workspace_id
       AND binding.channel_binding_id = channel_address.channel_binding_id
       AND binding.service_principal_id = p_service_principal_id
     WHERE channel_address.workspace_id = p_workspace_id
       AND channel_address.channel_binding_id = p_channel_binding_id
       AND channel_address.address = p_contact_address
     FOR UPDATE OF binding, channel_address, contact;

    RETURN COALESCE(v_authorized, false);
END
$function$;

CREATE FUNCTION conversation.lock_twilio_sms_send_fence(
    p_workspace_id uuid,
    p_message_id uuid,
    p_service_principal_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_authorized boolean;
BEGIN
    IF p_workspace_id IS NULL
       OR p_message_id IS NULL
       OR p_service_principal_id IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22004',
            MESSAGE = 'SMS send-fence identity is required';
    END IF;
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id()
       OR p_service_principal_id IS DISTINCT FROM
          platform.current_principal_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'SMS send-fence tenant identity does not match';
    END IF;

    -- These locks serialize the final durable SEND_STARTED decision with
    -- workspace/principal/membership suspension, agent/config changes,
    -- binding disablement, address blocking, and consent withdrawal. The
    -- committed SENDING transition is the irreversible provider-dispatch
    -- point; changes committed after it cannot recall an in-flight request.
    SELECT workspace.status = 'ACTIVE'
           AND workspace.deleted_at IS NULL
           AND principal.principal_type = 'SERVICE'
           AND principal.status = 'ACTIVE'
           AND membership.role = 'SERVICE'
           AND membership.status = 'ACTIVE'
           AND membership.permissions @> ARRAY['job:execute']::text[]
           AND configured_agent.status = 'ACTIVE'
           AND configured_agent.active_config_version_id IS NOT NULL
           AND active_config.lifecycle_status = 'PUBLISHED'
           AND binding.status = 'ACTIVE'
           AND address.status = 'ACTIVE'
           AND address.consent_status = 'OPTED_IN'
           AND binding.service_principal_id = p_service_principal_id
      INTO v_authorized
      FROM conversation.messages AS message
      JOIN conversation.conversations AS conversation
        ON conversation.workspace_id = message.workspace_id
       AND conversation.conversation_id = message.conversation_id
      JOIN conversation.channel_bindings AS binding
        ON binding.workspace_id = conversation.workspace_id
       AND binding.channel_binding_id = conversation.channel_binding_id
      JOIN conversation.contact_channel_addresses AS address
        ON address.workspace_id = conversation.workspace_id
       AND address.contact_channel_address_id =
           conversation.contact_channel_address_id
       AND address.channel_binding_id = binding.channel_binding_id
       AND address.contact_id = conversation.contact_id
      JOIN platform.workspaces AS workspace
        ON workspace.workspace_id = message.workspace_id
      JOIN iam.principals AS principal
        ON principal.principal_id = binding.service_principal_id
      JOIN iam.workspace_memberships AS membership
        ON membership.workspace_id = binding.workspace_id
       AND membership.principal_id = binding.service_principal_id
      JOIN agent.agents AS configured_agent
        ON configured_agent.workspace_id = binding.workspace_id
       AND configured_agent.agent_id = binding.agent_id
      JOIN agent.agent_config_versions AS active_config
        ON active_config.workspace_id = configured_agent.workspace_id
       AND active_config.agent_id = configured_agent.agent_id
       AND active_config.agent_config_version_id =
           configured_agent.active_config_version_id
     WHERE message.workspace_id = p_workspace_id
       AND message.message_id = p_message_id
       AND message.direction = 'OUTBOUND'
       AND conversation.channel_code = 'SMS'
     FOR UPDATE OF message,
                   conversation,
                   binding,
                   address,
                   workspace,
                   principal,
                   membership,
                   configured_agent,
                   active_config;

    RETURN COALESCE(v_authorized, false);
END
$function$;

ALTER FUNCTION conversation.enforce_provider_event_identity_immutability()
    OWNER TO durbash_owner;
ALTER FUNCTION conversation.reject_delivery_event_mutation()
    OWNER TO durbash_owner;
ALTER FUNCTION conversation.resolve_twilio_sms_binding(text, text)
    OWNER TO durbash_owner;
ALTER FUNCTION conversation.lock_twilio_sms_inbound_binding_authority(
    uuid, uuid, uuid, uuid, text, text
) OWNER TO durbash_owner;
ALTER FUNCTION conversation.lock_twilio_sms_inbound_contact_address(
    uuid, uuid, uuid, text
) OWNER TO durbash_owner;
ALTER FUNCTION conversation.lock_twilio_sms_send_fence(uuid, uuid, uuid)
    OWNER TO durbash_owner;

REVOKE ALL ON FUNCTION conversation.enforce_provider_event_identity_immutability()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION conversation.reject_delivery_event_mutation()
FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION conversation.resolve_twilio_sms_binding(text, text)
FROM PUBLIC, durbash_worker;
REVOKE ALL ON FUNCTION conversation.lock_twilio_sms_inbound_binding_authority(
    uuid, uuid, uuid, uuid, text, text
) FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION conversation.lock_twilio_sms_inbound_contact_address(
    uuid, uuid, uuid, text
) FROM PUBLIC, durbash_app, durbash_worker;
REVOKE ALL ON FUNCTION conversation.lock_twilio_sms_send_fence(uuid, uuid, uuid)
FROM PUBLIC, durbash_app, durbash_worker;

REVOKE ALL ON conversation.channel_bindings,
              conversation.contact_channel_addresses,
              conversation.provider_events,
              conversation.delivery_attempts,
              conversation.delivery_events
FROM PUBLIC, durbash_app, durbash_worker;

GRANT SELECT ON conversation.channel_bindings,
                conversation.contact_channel_addresses,
                conversation.provider_events,
                conversation.delivery_attempts,
                conversation.delivery_events
TO durbash_app, durbash_worker;

GRANT INSERT ON conversation.provider_events TO durbash_app;
GRANT UPDATE (
    conversation_id,
    message_id,
    processing_status,
    failure_code,
    processed_at
) ON conversation.provider_events TO durbash_app;

GRANT INSERT ON conversation.delivery_attempts TO durbash_worker;
GRANT UPDATE (
    conflicting_provider_message_id,
    provider_message_id,
    provider_request_id,
    provider_status,
    status,
    error_code,
    retryable,
    provider_response_fingerprint,
    started_at,
    accepted_at,
    completed_at
) ON conversation.delivery_attempts TO durbash_worker;
GRANT UPDATE (
    conflicting_provider_message_id,
    provider_message_id,
    provider_status,
    status,
    error_code,
    retryable,
    started_at,
    accepted_at,
    completed_at
) ON conversation.delivery_attempts TO durbash_app;

GRANT INSERT ON conversation.delivery_events TO durbash_app, durbash_worker;
GRANT UPDATE (delivery_status, provider_message_id)
ON conversation.messages TO durbash_app, durbash_worker;

-- Historical Phase 1 grants allowed table-wide conversation updates. Keep the
-- runtime mutations needed by current admission/finalization while preventing
-- either process from rewriting server-owned channel identity columns.
REVOKE UPDATE ON conversation.conversations FROM durbash_app, durbash_worker;
GRANT UPDATE (last_message_sequence, version)
ON conversation.conversations TO durbash_app;
GRANT UPDATE (
    ownership,
    automation_mode,
    status,
    last_message_sequence,
    version
) ON conversation.conversations TO durbash_worker;

GRANT EXECUTE ON FUNCTION conversation.resolve_twilio_sms_binding(text, text)
TO durbash_app;
GRANT EXECUTE ON FUNCTION conversation.lock_twilio_sms_inbound_binding_authority(
    uuid, uuid, uuid, uuid, text, text
) TO durbash_app;
GRANT EXECUTE ON FUNCTION conversation.lock_twilio_sms_inbound_contact_address(
    uuid, uuid, uuid, text
) TO durbash_app;
GRANT EXECUTE ON FUNCTION conversation.lock_twilio_sms_send_fence(uuid, uuid, uuid)
TO durbash_worker;

COMMENT ON FUNCTION conversation.resolve_twilio_sms_binding(text, text) IS
    'Resolves one verified Twilio Account SID and destination E.164 to a known tenant binding for its configured active service principal, membership, workspace, and published agent. Callers must separately require ACTIVE for inbound admission; DISABLED remains resolvable only so signed historical delivery receipts can reconcile.';
COMMENT ON FUNCTION conversation.lock_twilio_sms_inbound_binding_authority(
    uuid, uuid, uuid, uuid, text, text
) IS
    'API-only inbound admission fence. Locks the exact active binding and its mutable workspace, service-principal membership, Agent, and published-config authority through the caller transaction.';
COMMENT ON FUNCTION conversation.lock_twilio_sms_inbound_contact_address(
    uuid, uuid, uuid, text
) IS
    'API-only inbound admission fence. Locks the exact active contact and SMS address, including its current consent state, through the caller transaction.';
COMMENT ON FUNCTION conversation.lock_twilio_sms_send_fence(uuid, uuid, uuid) IS
    'Worker-only final authorization fence. Locks every mutable authority and consent row used by an outbound SMS before the durable SENDING transition.';
