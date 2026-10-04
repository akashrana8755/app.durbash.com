-- Fails fast when the current kernel database security contract drifts.
-- Run after all migrations with a catalog-readable role, for example:
--   psql "$MIGRATION_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
--     -f database/security/catalog-audit.sql

DO $audit$
DECLARE
    v_name text;
    v_role record;
    v_table record;
    v_function record;
    v_first_pk_column text;
    v_pk_width integer;
    v_app_oid oid;
    v_owner_oid oid;
    v_worker_oid oid;
    v_actual_privileges text[];
    v_grant record;
    v_application_schemas text[] := ARRAY[
        'platform',
        'iam',
        'agent',
        'infra',
        'audit',
        'crm',
        'conversation',
        'agent_runtime',
        'tool_runtime',
        'memory',
        'knowledge',
        'context_engine',
        'loan'
    ]::text[];
    v_security_definer_functions text[] := ARRAY[
        'loan.staff_admit_identity(text,text,text,text,text,uuid,text)',
        'loan.staff_update_member(uuid,text,text)',
        'loan.staff_update_profile(text,integer)',
        'loan.assert_current_actor(integer,text,text[])',
        'loan.assert_observability_owner(integer)',
        'loan.prune_observability(integer,text)',
        'loan.lock_context_knowledge(text,text)',
        'knowledge.next_publication_job_id(uuid,uuid)',
        'infra.claim_jobs(text,text,integer,interval)',
        'infra.claim_outbox_events(text,integer,interval)',
        'infra.claim_job_by_id(text,text,uuid,uuid,interval)',
        'infra.claim_outbox_event_by_id(text,uuid,uuid,interval)',
        'infra.assert_job_lease(uuid,uuid,text,bigint)',
        'infra.complete_job(uuid,uuid,text,bigint,jsonb)',
        'infra.complete_outbox_event(uuid,uuid,text,bigint,text)',
        'infra.fail_job(uuid,uuid,text,bigint,text,timestamp with time zone)',
        'infra.fail_outbox_event(uuid,uuid,text,bigint,text,timestamp with time zone)',
        'knowledge.admit_ingestion(uuid,uuid,uuid,text,text,text,text,text[],timestamp with time zone,timestamp with time zone,jsonb,jsonb,text,bytea,text,text,integer,integer,text)',
        'knowledge.begin_ingestion(uuid,uuid,uuid,text,bigint)',
        'knowledge.publish_ingestion(uuid,uuid,uuid,text,bigint,text,text,text,text,text,text,integer,jsonb,integer,integer)',
        'knowledge.fail_ingestion(uuid,uuid,uuid,text,bigint,text,jsonb,boolean)',
        'conversation.resolve_twilio_sms_binding(text,text)',
        'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)',
        'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)',
        'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)'
    ]::text[];
BEGIN
    FOREACH v_name IN ARRAY ARRAY['loan.assert_observability_owner(integer)','loan.prune_observability(integer,text)'] LOOP
        IF NOT pg_catalog.has_function_privilege('durbash_app',v_name,'EXECUTE')
           OR pg_catalog.has_function_privilege('durbash_worker',v_name,'EXECUTE') THEN
            RAISE EXCEPTION 'Scoped observability function % must be callable only by the application role',v_name;
        END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('durbash_app','loan.whatsapp_cloud_retired_connections','SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app','loan.whatsapp_cloud_retired_connections','INSERT')
       OR pg_catalog.has_table_privilege('durbash_app','loan.whatsapp_cloud_retired_connections','UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_table_privilege('durbash_worker','loan.whatsapp_cloud_retired_connections','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege('durbash_app','loan.whatsapp_cloud_retired_connections','UPDATE,REFERENCES')
       OR pg_catalog.has_any_column_privilege('durbash_worker','loan.whatsapp_cloud_retired_connections','SELECT,INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'Retired WhatsApp connections must be append-only application records without worker access';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint
        WHERE conrelid='loan.whatsapp_cloud_retired_connections'::regclass
          AND conname='whatsapp_cloud_retired_disabled'
          AND contype='c' AND convalidated
          AND pg_catalog.pg_get_expr(conbin,conrelid)='((NOT enabled) AND (enabled_at IS NULL))'
    ) THEN
        RAISE EXCEPTION 'Retired WhatsApp connections must remain disabled with no activation timestamp';
    END IF;
    FOREACH v_name IN ARRAY ARRAY['loan.simulator_campaigns','loan.simulator_leads','loan.simulator_inbox'] LOOP
        IF NOT pg_catalog.has_table_privilege('durbash_app',v_name,'SELECT')
           OR NOT pg_catalog.has_table_privilege('durbash_app',v_name,'INSERT')
           OR NOT pg_catalog.has_table_privilege('durbash_app',v_name,'UPDATE')
           OR pg_catalog.has_table_privilege('durbash_app',v_name,'DELETE')
           OR pg_catalog.has_table_privilege('durbash_worker',v_name,'SELECT,INSERT,UPDATE,DELETE') THEN
            RAISE EXCEPTION 'Hosted simulator table % must be tenant-scoped application work without delete access',v_name;
        END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('durbash_app','loan.outbound_launch_jobs','SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app','loan.outbound_launch_jobs','INSERT')
       OR NOT pg_catalog.has_table_privilege('durbash_app','loan.outbound_launch_jobs','UPDATE')
       OR pg_catalog.has_table_privilege('durbash_app','loan.outbound_launch_jobs','DELETE')
       OR pg_catalog.has_table_privilege('durbash_worker','loan.outbound_launch_jobs','SELECT,INSERT,UPDATE,DELETE') THEN
       RAISE EXCEPTION 'Campaign launch jobs must be tenant-scoped application work without delete access';
    END IF;
    IF NOT pg_catalog.has_function_privilege('durbash_app','loan.staff_update_profile(text,integer)','EXECUTE')
       OR pg_catalog.has_function_privilege('durbash_worker','loan.staff_update_profile(text,integer)','EXECUTE')
       OR pg_catalog.has_column_privilege('durbash_app','loan.staff_bindings','display_name','UPDATE') THEN
       RAISE EXCEPTION 'Staff display names must change only through the scoped self-profile function';
    END IF;
    IF NOT pg_catalog.has_table_privilege('durbash_app','loan.ai_provider_settings','SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app','loan.ai_provider_settings','INSERT')
       OR NOT pg_catalog.has_table_privilege('durbash_app','loan.ai_provider_settings','UPDATE')
       OR pg_catalog.has_table_privilege('durbash_app','loan.ai_provider_settings','DELETE')
       OR pg_catalog.has_table_privilege('durbash_worker','loan.ai_provider_settings','SELECT,INSERT,UPDATE,DELETE') THEN
       RAISE EXCEPTION 'AI provider settings must be accessible only through the application role without delete access';
    END IF;
    IF NOT pg_catalog.has_function_privilege('durbash_app','loan.staff_admit_identity(text,text,text,text,text,uuid,text)','EXECUTE')
       OR pg_catalog.has_function_privilege('durbash_worker','loan.staff_admit_identity(text,text,text,text,text,uuid,text)','EXECUTE')
       OR NOT pg_catalog.has_function_privilege('durbash_app','loan.staff_update_member(uuid,text,text)','EXECUTE')
       OR pg_catalog.has_function_privilege('durbash_worker','loan.staff_update_member(uuid,text,text)','EXECUTE') THEN
       RAISE EXCEPTION 'Staff identity functions must be callable only by the application role';
    END IF;
    IF pg_catalog.has_table_privilege('durbash_app','loan.staff_audit','UPDATE')
       OR pg_catalog.has_table_privilege('durbash_app','loan.staff_audit','DELETE') THEN
       RAISE EXCEPTION 'Staff audit records must be append-only';
    END IF;
    IF NOT pg_catalog.has_function_privilege('durbash_app','loan.lock_context_knowledge(text,text)','EXECUTE')
       OR pg_catalog.has_function_privilege('durbash_worker','loan.lock_context_knowledge(text,text)','EXECUTE') THEN
       RAISE EXCEPTION 'loan knowledge fence must be callable only by the application role';
    END IF;
    IF NOT pg_catalog.has_function_privilege('durbash_app','loan.assert_current_actor(integer,text,text[])','EXECUTE')
       OR pg_catalog.has_function_privilege('durbash_worker','loan.assert_current_actor(integer,text,text[])','EXECUTE') THEN
       RAISE EXCEPTION 'loan actor fence must be callable only by the application role';
    END IF;
    IF pg_catalog.has_table_privilege('durbash_app', 'loan.messages', 'UPDATE')
       OR pg_catalog.has_table_privilege('durbash_app', 'loan.messages', 'DELETE')
       OR NOT pg_catalog.has_table_privilege('durbash_app', 'loan.messages', 'INSERT')
       OR NOT pg_catalog.has_table_privilege('durbash_app', 'loan.messages', 'SELECT') THEN
        RAISE EXCEPTION 'loan messages must be append-only for the application role';
    END IF;

    SELECT oid INTO STRICT v_app_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'durbash_app';

    SELECT oid INTO STRICT v_worker_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'durbash_worker';

    SELECT oid INTO STRICT v_owner_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'durbash_owner';

    FOREACH v_name IN ARRAY ARRAY[
        'durbash_owner',
        'durbash_migrator',
        'durbash_app',
        'durbash_worker'
    ]
    LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_name
        ) THEN
            RAISE EXCEPTION 'required role % is missing', v_name;
        END IF;
    END LOOP;

    FOR v_role IN
        SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
               rolcanlogin, rolreplication, rolbypassrls
        FROM pg_catalog.pg_roles
        WHERE rolname IN ('durbash_app', 'durbash_worker')
    LOOP
        IF v_role.rolsuper
           OR v_role.rolinherit
           OR v_role.rolcreaterole
           OR v_role.rolcreatedb
           OR v_role.rolreplication
           OR v_role.rolbypassrls
           OR NOT v_role.rolcanlogin THEN
            RAISE EXCEPTION 'runtime role % has unsafe attributes', v_role.rolname;
        END IF;

        IF pg_catalog.pg_has_role(v_role.rolname, 'durbash_owner', 'MEMBER') THEN
            RAISE EXCEPTION 'runtime role % must not be a member of durbash_owner', v_role.rolname;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_auth_members AS membership
            WHERE membership.member = (
                SELECT oid
                FROM pg_catalog.pg_roles
                WHERE rolname = v_role.rolname
            )
        ) THEN
            RAISE EXCEPTION 'runtime role % must not have role memberships',
                v_role.rolname;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_roles
        WHERE rolname = 'durbash_owner'
          AND (
              rolcanlogin OR rolsuper OR rolinherit OR rolcreaterole
              OR rolcreatedb OR rolreplication OR rolbypassrls
          )
    ) THEN
        RAISE EXCEPTION 'durbash_owner has unsafe attributes';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_roles
        WHERE rolname = 'durbash_migrator'
          AND (
              NOT rolcanlogin OR rolsuper OR rolinherit OR rolcreaterole
              OR rolcreatedb OR rolreplication OR rolbypassrls
          )
    ) THEN
        RAISE EXCEPTION 'durbash_migrator has unsafe attributes';
    END IF;

    IF NOT pg_catalog.pg_has_role('durbash_migrator', 'durbash_owner', 'SET') THEN
        RAISE EXCEPTION 'durbash_migrator must be able to SET ROLE durbash_owner';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_database AS database_row
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(
                database_row.datacl,
                pg_catalog.acldefault('d', database_row.datdba)
            )
        ) AS acl
        WHERE database_row.datname = pg_catalog.current_database()
          AND acl.grantee = 0
    ) THEN
        RAISE EXCEPTION 'PUBLIC retains a privilege on the application database';
    END IF;

    FOREACH v_name IN ARRAY ARRAY['vector', 'pgcrypto']
    LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_extension WHERE extname = v_name
        ) THEN
            RAISE EXCEPTION 'required extension % is missing', v_name;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_extension AS extension
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = extension.extnamespace
        WHERE extension.extname = 'vector'
          AND namespace.nspname = 'public'
    ) THEN
        RAISE EXCEPTION 'vector extension must be installed in schema public';
    END IF;

    FOREACH v_name IN ARRAY v_application_schemas
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_namespace AS namespace
            JOIN pg_catalog.pg_roles AS owner_role
              ON owner_role.oid = namespace.nspowner
            WHERE namespace.nspname = v_name
              AND owner_role.rolname = 'durbash_owner'
        ) THEN
            RAISE EXCEPTION 'schema % is missing or is not owned by durbash_owner', v_name;
        END IF;

        IF NOT pg_catalog.has_schema_privilege('durbash_app', v_name, 'USAGE')
           OR (v_name <> 'loan' AND NOT pg_catalog.has_schema_privilege('durbash_worker', v_name, 'USAGE')) THEN
            RAISE EXCEPTION 'a runtime role lacks USAGE on schema %', v_name;
        END IF;
    END LOOP;

    FOREACH v_name IN ARRAY ARRAY[
        'platform.schema_migrations',
        'platform.workspaces',
        'iam.principals',
        'iam.workspace_memberships',
        'agent.agents',
        'agent.agent_config_versions',
        'infra.idempotency_keys',
        'infra.inbox_receipts',
        'infra.outbox_events',
        'infra.jobs',
        'audit.audit_events',
        'crm.contacts',
        'crm.field_definitions',
        'crm.contact_field_values',
        'crm.opportunities',
        'crm.crm_changes',
        'crm.field_candidates',
        'crm.tasks',
        'conversation.channel_bindings',
        'conversation.contact_channel_addresses',
        'conversation.conversations',
        'conversation.messages',
        'conversation.provider_events',
        'conversation.delivery_attempts',
        'conversation.delivery_events',
        'agent_runtime.agent_runs',
        'agent_runtime.agent_run_events',
        'agent_runtime.model_invocations',
        'agent_runtime.state_processing_runs',
        'tool_runtime.tool_executions',
        'tool_runtime.tool_execution_events',
        'memory.memory_records',
        'memory.memory_evidence',
        'memory.conversation_summaries',
        'memory.memory_candidates',
        'knowledge.knowledge_bases',
        'knowledge.agent_knowledge_bases',
        'knowledge.curated_documents',
        'knowledge.curated_versions',
        'knowledge.curated_qas',
        'knowledge.sources',
        'knowledge.document_versions',
        'knowledge.chunks',
        'knowledge.chunk_embeddings',
        'knowledge.source_artifacts',
        'knowledge.ingestion_runs',
        'knowledge.ingestion_events',
        'knowledge.retrieval_runs',
        'knowledge.retrieval_candidates',
        'context_engine.context_builds',
        'context_engine.context_items',
        'loan.workspaces',
        'loan.contacts',
        'loan.applications',
        'loan.agents',
        'loan.templates',
        'loan.documents',
        'loan.funnels',
        'loan.campaigns',
        'loan.tasks',
        'loan.messages',
        'loan.campaign_leads',
        'loan.campaign_documents',
        'loan.funnel_steps',
        'loan.whatsapp_bindings',
        'loan.whatsapp_binding_history',
        'loan.whatsapp_admissions',
        'loan.whatsapp_cloud_retired_connections',
        'loan.context_document_links',
        'loan.context_agent_collections',
        'loan.context_summaries',
        'loan.context_builds',
        'loan.lead_attachments',
        'loan.tool_executions',
        'loan.tool_audit',
        'loan.crm_field_sources',
        'loan.response_turns',
        'loan.response_contact_locks',
        'loan.response_outbox',
        'loan.response_reconciliations',
        'loan.response_attempts',
        'loan.attachment_assignments',
        'loan.document_extraction_jobs',
        'loan.document_extraction_attempts',
        'loan.document_extraction_retries',
        'loan.activity_events',
        'loan.provider_call_observations'
    ]
    LOOP
        IF pg_catalog.to_regclass(v_name) IS NULL THEN
            RAISE EXCEPTION 'required table % is missing', v_name;
        END IF;
    END LOOP;

    -- Phase 8 separates logical model calls from their physical provider
    -- attempts and makes the two retry/repair counters durable. Check the
    -- column nullability and types explicitly so a permissive compatibility
    -- drift cannot silently erase attempt evidence.
    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('agent_runtime.agent_runs', 'provider_retry_count', 'integer', true, '0'),
            ('agent_runtime.agent_runs', 'invalid_output_repair_count', 'integer', true, '0'),
            ('agent_runtime.model_invocations', 'logical_invocation_number', 'integer', true, NULL),
            ('agent_runtime.model_invocations', 'attempt_number', 'integer', true, NULL),
            ('agent_runtime.model_invocations', 'provider_invocation_id_hash', 'text', false, NULL)
        ) AS expected(
            table_name,
            column_name,
            type_name,
            is_not_null,
            default_expression
        )
        LEFT JOIN pg_catalog.pg_attribute AS attribute
          ON attribute.attrelid = pg_catalog.to_regclass(expected.table_name)
         AND attribute.attname = expected.column_name
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
        LEFT JOIN pg_catalog.pg_attrdef AS attribute_default
          ON attribute_default.adrelid = attribute.attrelid
         AND attribute_default.adnum = attribute.attnum
        WHERE attribute.attname IS NULL
           OR pg_catalog.format_type(
                  attribute.atttypid,
                  attribute.atttypmod
              ) <> expected.type_name
           OR attribute.attnotnull <> expected.is_not_null
           OR pg_catalog.pg_get_expr(
                  attribute_default.adbin,
                  attribute_default.adrelid
              ) IS DISTINCT FROM expected.default_expression
    ) THEN
        RAISE EXCEPTION 'Phase 8 model-attempt columns are missing or malformed';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES
            (
                'agent_runtime.agent_runs',
                'agent_runs_provider_retry_count_check',
                'c',
                'CHECK (provider_retry_count >= 0)'
            ),
            (
                'agent_runtime.agent_runs',
                'agent_runs_invalid_output_repair_count_check',
                'c',
                'CHECK (invalid_output_repair_count >= 0)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_logical_invocation_positive',
                'c',
                'CHECK (logical_invocation_number > 0)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_attempt_positive',
                'c',
                'CHECK (attempt_number > 0)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_provider_invocation_hash_check',
                'c',
                'CHECK (provider_invocation_id_hash IS NULL OR provider_invocation_id_hash ~ ''^[0-9a-f]{64}$''::text)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_usage_json_size_check',
                'c',
                'CHECK (jsonb_typeof(usage) = ''object''::text AND octet_length(usage::text) <= 8192)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_error_json_size_check',
                'c',
                'CHECK (error IS NULL OR jsonb_typeof(error) = ''object''::text AND octet_length(error::text) <= 32768)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_run_physical_unique',
                'u',
                'UNIQUE (workspace_id, agent_run_id, invocation_number)'
            ),
            (
                'agent_runtime.model_invocations',
                'model_invocations_run_logical_attempt_unique',
                'u',
                'UNIQUE (workspace_id, agent_run_id, logical_invocation_number, attempt_number)'
            )
        ) AS expected(
            table_name,
            constraint_name,
            constraint_type,
            constraint_definition
        )
        LEFT JOIN pg_catalog.pg_constraint AS constraint_row
          ON constraint_row.conrelid =
                 pg_catalog.to_regclass(expected.table_name)
         AND constraint_row.conname = expected.constraint_name
        WHERE constraint_row.oid IS NULL
           OR constraint_row.contype::text <> expected.constraint_type
           OR NOT constraint_row.convalidated
           OR pg_catalog.pg_get_constraintdef(
                  constraint_row.oid,
                  true
              ) <> expected.constraint_definition
    ) THEN
        RAISE EXCEPTION 'Phase 8 model-attempt constraints are missing or unvalidated';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index AS index_row
        JOIN pg_catalog.pg_class AS index_class
          ON index_class.oid = index_row.indexrelid
        JOIN pg_catalog.pg_class AS table_class
          ON table_class.oid = index_row.indrelid
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = table_class.relnamespace
        WHERE namespace.nspname = 'tool_runtime'
          AND table_class.relname = 'tool_executions'
          AND index_class.relname =
              'tool_executions_run_semantic_call_unique'
          AND index_row.indisunique
          AND index_row.indisvalid
          AND index_row.indisready
          AND index_row.indislive
          AND index_row.indpred IS NULL
          AND index_row.indexprs IS NULL
          AND (
              SELECT pg_catalog.array_agg(
                         attribute.attname::text
                         ORDER BY position.ordinality
                     )
              FROM pg_catalog.unnest(index_row.indkey)
                  WITH ORDINALITY AS position(attnum, ordinality)
              JOIN pg_catalog.pg_attribute AS attribute
                ON attribute.attrelid = index_row.indrelid
               AND attribute.attnum = position.attnum
              WHERE position.ordinality <= index_row.indnkeyatts
          ) = ARRAY[
              'workspace_id',
              'agent_run_id',
              'tool_name',
              'arguments_hash'
          ]::text[]
    ) THEN
        RAISE EXCEPTION 'Phase 8 semantic tool-call unique index is missing or malformed';
    END IF;

    -- Phase 9 makes embedding identity and every retrieval lane durable. Audit
    -- exact types, nullability, and compatibility defaults so older rows remain
    -- lexical without allowing new hybrid evidence to become ambiguous.
    IF EXISTS (
        SELECT 1
        FROM (VALUES
            (
                'agent_runtime.agent_runs',
                'knowledge_retrieval_policy_version',
                'integer',
                true,
                '1'
            ),
            (
                'knowledge.chunk_embeddings',
                'workspace_id',
                'uuid',
                true,
                NULL
            ),
            (
                'knowledge.chunk_embeddings',
                'chunk_id',
                'uuid',
                true,
                NULL
            ),
            (
                'knowledge.chunk_embeddings',
                'embedding_model_version',
                'text',
                true,
                NULL
            ),
            (
                'knowledge.chunk_embeddings',
                'embedding_dimensions',
                'integer',
                true,
                NULL
            ),
            (
                'knowledge.chunk_embeddings',
                'content_hash',
                'text',
                true,
                NULL
            ),
            (
                'knowledge.chunk_embeddings',
                'created_at',
                'timestamp with time zone',
                true,
                'clock_timestamp()'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_policy_version',
                'integer',
                true,
                '1'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_strategy',
                'text',
                true,
                '''LEXICAL''::text'
            ),
            (
                'knowledge.retrieval_runs',
                'pipeline_version',
                'text',
                true,
                '''phase1-knowledge-pipeline-v1''::text'
            ),
            (
                'knowledge.retrieval_runs',
                'embedding_model_version',
                'text',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_runs',
                'embedding_dimensions',
                'integer',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_runs',
                'query_embedding_hash',
                'text',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_runs',
                'embedding_failure_code',
                'text',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_runs',
                'minimum_score',
                'numeric',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_runs',
                'lexical_candidate_count',
                'integer',
                true,
                '0'
            ),
            (
                'knowledge.retrieval_runs',
                'semantic_candidate_count',
                'integer',
                true,
                '0'
            ),
            (
                'knowledge.retrieval_runs',
                'merged_candidate_count',
                'integer',
                true,
                '0'
            ),
            (
                'knowledge.retrieval_runs',
                'fusion_version',
                'text',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_runs',
                'reranker_version',
                'text',
                true,
                '''phase1-approved-lexical-reranker-v1''::text'
            ),
            (
                'knowledge.retrieval_candidates',
                'lexical_rank',
                'integer',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_candidates',
                'lexical_score',
                'numeric',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_candidates',
                'semantic_rank',
                'integer',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_candidates',
                'semantic_score',
                'numeric',
                false,
                NULL
            ),
            (
                'knowledge.retrieval_candidates',
                'fusion_score',
                'numeric',
                true,
                '0'
            )
        ) AS expected(
            table_name,
            column_name,
            type_name,
            is_not_null,
            default_expression
        )
        LEFT JOIN pg_catalog.pg_attribute AS attribute
          ON attribute.attrelid = pg_catalog.to_regclass(expected.table_name)
         AND attribute.attname = expected.column_name
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
        LEFT JOIN pg_catalog.pg_attrdef AS attribute_default
          ON attribute_default.adrelid = attribute.attrelid
         AND attribute_default.adnum = attribute.attnum
        WHERE attribute.attname IS NULL
           OR pg_catalog.format_type(
                  attribute.atttypid,
                  attribute.atttypmod
              ) <> expected.type_name
           OR attribute.attnotnull <> expected.is_not_null
           OR pg_catalog.pg_get_expr(
                  attribute_default.adbin,
                  attribute_default.adrelid
              ) IS DISTINCT FROM expected.default_expression
    ) THEN
        RAISE EXCEPTION 'Phase 9 retrieval columns are missing or malformed';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute AS attribute
        WHERE attribute.attrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND attribute.attname = 'embedding'
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND attribute.attnotnull
          AND attribute.atttypid = 'public.vector'::pg_catalog.regtype
          AND pg_catalog.format_type(
                  attribute.atttypid,
                  attribute.atttypmod
              ) IN ('vector(96)', 'public.vector(96)')
          AND NOT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_attrdef AS attribute_default
              WHERE attribute_default.adrelid = attribute.attrelid
                AND attribute_default.adnum = attribute.attnum
          )
    ) THEN
        RAISE EXCEPTION 'Phase 9 embedding column must be public.vector(96) NOT NULL';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES
            (
                'agent_runtime.agent_runs',
                'agent_runs_knowledge_retrieval_policy_version_check',
                'CHECK (knowledge_retrieval_policy_version > 0)'
            ),
            (
                'knowledge.chunk_embeddings',
                'chunk_embeddings_model_version_check',
                'CHECK (embedding_model_version ~ ''^[a-z0-9][a-z0-9._-]{0,127}$''::text)'
            ),
            (
                'knowledge.chunk_embeddings',
                'chunk_embeddings_dimensions_check',
                'CHECK (embedding_dimensions = 96)'
            ),
            (
                'knowledge.chunk_embeddings',
                'chunk_embeddings_content_hash_check',
                'CHECK (content_hash ~ ''^[0-9a-f]{64}$''::text)'
            ),
            (
                'knowledge.chunk_embeddings',
                'chunk_embeddings_vector_dimensions_check',
                'CHECK (vector_dims(embedding) = embedding_dimensions)'
            ),
            (
                'knowledge.chunk_embeddings',
                'chunk_embeddings_vector_norm_check',
                'CHECK (vector_norm(embedding) > 0::double precision)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_policy_version_check',
                'CHECK (retrieval_policy_version > 0)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_strategy_check',
                'CHECK (retrieval_strategy = ANY (ARRAY[''LEXICAL''::text, ''HYBRID''::text, ''LEXICAL_FALLBACK''::text]))'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_pipeline_version_check',
                'CHECK (pipeline_version ~ ''^[a-z0-9][a-z0-9._-]{0,127}$''::text)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_embedding_model_version_check',
                'CHECK (embedding_model_version IS NULL OR embedding_model_version ~ ''^[a-z0-9][a-z0-9._-]{0,127}$''::text)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_embedding_dimensions_check',
                'CHECK (embedding_dimensions IS NULL OR embedding_dimensions = 96)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_query_embedding_hash_check',
                'CHECK (query_embedding_hash IS NULL OR query_embedding_hash ~ ''^[0-9a-f]{64}$''::text)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_embedding_failure_code_check',
                'CHECK (embedding_failure_code IS NULL OR (embedding_failure_code = ANY (ARRAY[''EMBEDDING_DISABLED''::text, ''EMBEDDING_FAILED''::text, ''EMBEDDING_INDEX_UNAVAILABLE''::text])))'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_minimum_score_check',
                'CHECK (minimum_score IS NULL OR minimum_score >= 0::numeric AND minimum_score < ''Infinity''::numeric)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_minimum_score_policy_check',
                'CHECK (retrieval_policy_version = 1 OR minimum_score IS NOT NULL)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_candidate_counts_check',
                'CHECK (lexical_candidate_count >= 0 AND lexical_candidate_count <= 1000 AND semantic_candidate_count >= 0 AND semantic_candidate_count <= 1000 AND merged_candidate_count >= 0 AND merged_candidate_count <= 1000 AND merged_candidate_count <= (lexical_candidate_count + semantic_candidate_count) AND result_count <= merged_candidate_count)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_fusion_version_check',
                'CHECK (fusion_version IS NULL OR fusion_version ~ ''^[a-z0-9][a-z0-9._-]{0,127}$''::text)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_reranker_version_check',
                'CHECK (reranker_version ~ ''^[a-z0-9][a-z0-9._-]{0,127}$''::text)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_embedding_metadata_check',
                'CHECK (retrieval_strategy = ''LEXICAL''::text AND retrieval_policy_version = 1 AND embedding_model_version IS NULL AND embedding_dimensions IS NULL AND query_embedding_hash IS NULL AND embedding_failure_code IS NULL AND semantic_candidate_count = 0 AND fusion_version IS NULL OR retrieval_strategy = ''HYBRID''::text AND retrieval_policy_version > 1 AND embedding_model_version IS NOT NULL AND embedding_dimensions = 96 AND query_embedding_hash IS NOT NULL AND embedding_failure_code IS NULL AND fusion_version IS NOT NULL OR retrieval_strategy = ''LEXICAL_FALLBACK''::text AND retrieval_policy_version > 1 AND embedding_model_version IS NOT NULL AND embedding_dimensions = 96 AND embedding_failure_code IS NOT NULL AND semantic_candidate_count = 0 AND fusion_version IS NULL)'
            ),
            (
                'knowledge.retrieval_runs',
                'retrieval_runs_version_identity_check',
                'CHECK (retrieval_policy_version = 1 AND retrieval_strategy = ''LEXICAL''::text AND pipeline_version = ''phase1-knowledge-pipeline-v1''::text AND embedding_model_version IS NULL AND embedding_dimensions IS NULL AND fusion_version IS NULL AND reranker_version = ''phase1-approved-lexical-reranker-v1''::text OR retrieval_policy_version = 2 AND pipeline_version = ''phase9-hybrid-retrieval-v2''::text AND embedding_model_version = ''durbash-local-hash-embedding-v1''::text AND embedding_dimensions = 96 AND (retrieval_strategy = ''HYBRID''::text AND fusion_version = ''rrf-k60-v1''::text AND reranker_version = ''phase9-evidence-reranker-v1''::text OR retrieval_strategy = ''LEXICAL_FALLBACK''::text AND fusion_version IS NULL AND reranker_version = ''phase1-approved-lexical-reranker-v1''::text))'
            ),
            (
                'knowledge.retrieval_candidates',
                'retrieval_candidates_lexical_signal_check',
                'CHECK ((lexical_rank IS NULL) = (lexical_score IS NULL) AND (lexical_rank IS NULL OR lexical_rank > 0))'
            ),
            (
                'knowledge.retrieval_candidates',
                'retrieval_candidates_semantic_signal_check',
                'CHECK ((semantic_rank IS NULL) = (semantic_score IS NULL) AND (semantic_rank IS NULL OR semantic_rank > 0))'
            ),
            (
                'knowledge.retrieval_candidates',
                'retrieval_candidates_channel_signal_check',
                'CHECK (lexical_rank IS NOT NULL OR semantic_rank IS NOT NULL)'
            ),
            (
                'knowledge.retrieval_candidates',
                'retrieval_candidates_fusion_score_check',
                'CHECK (fusion_score >= 0::numeric)'
            )
        ) AS expected(table_name, constraint_name, constraint_definition)
        LEFT JOIN pg_catalog.pg_constraint AS constraint_row
          ON constraint_row.conrelid =
                 pg_catalog.to_regclass(expected.table_name)
         AND constraint_row.conname = expected.constraint_name
         AND constraint_row.contype = 'c'
        WHERE constraint_row.oid IS NULL
           OR NOT constraint_row.convalidated
           OR pg_catalog.replace(
                  pg_catalog.pg_get_constraintdef(constraint_row.oid, true),
                  'public.',
                  ''
              ) <> expected.constraint_definition
    ) THEN
        RAISE EXCEPTION 'Phase 9 retrieval checks are missing or unvalidated';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint AS primary_constraint
        WHERE primary_constraint.conrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND primary_constraint.contype = 'p'
          AND primary_constraint.convalidated
          AND (
              SELECT pg_catalog.array_agg(
                         attribute.attname::text
                         ORDER BY position.ordinality
                     )
              FROM pg_catalog.unnest(primary_constraint.conkey)
                  WITH ORDINALITY AS position(attnum, ordinality)
              JOIN pg_catalog.pg_attribute AS attribute
                ON attribute.attrelid = primary_constraint.conrelid
               AND attribute.attnum = position.attnum
          ) = ARRAY[
              'workspace_id',
              'chunk_id',
              'embedding_model_version'
          ]::text[]
    ) THEN
        RAISE EXCEPTION 'Phase 9 embedding primary key is missing or malformed';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint AS foreign_constraint
        WHERE foreign_constraint.conrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND foreign_constraint.confrelid =
                  'knowledge.chunks'::pg_catalog.regclass
          AND foreign_constraint.contype = 'f'
          AND foreign_constraint.convalidated
          AND foreign_constraint.confdeltype = 'r'
          AND (
              SELECT pg_catalog.array_agg(
                         source_attribute.attname::text
                         ORDER BY position.ordinality
                     )
              FROM pg_catalog.unnest(foreign_constraint.conkey)
                  WITH ORDINALITY AS position(attnum, ordinality)
              JOIN pg_catalog.pg_attribute AS source_attribute
                ON source_attribute.attrelid = foreign_constraint.conrelid
               AND source_attribute.attnum = position.attnum
          ) = ARRAY['workspace_id', 'chunk_id']::text[]
          AND (
              SELECT pg_catalog.array_agg(
                         target_attribute.attname::text
                         ORDER BY position.ordinality
                     )
              FROM pg_catalog.unnest(foreign_constraint.confkey)
                  WITH ORDINALITY AS position(attnum, ordinality)
              JOIN pg_catalog.pg_attribute AS target_attribute
                ON target_attribute.attrelid = foreign_constraint.confrelid
               AND target_attribute.attnum = position.attnum
          ) = ARRAY['workspace_id', 'chunk_id']::text[]
    ) THEN
        RAISE EXCEPTION 'Phase 9 embedding foreign key is missing or malformed';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index AS index_row
        JOIN pg_catalog.pg_class AS index_class
          ON index_class.oid = index_row.indexrelid
        JOIN pg_catalog.pg_am AS access_method
          ON access_method.oid = index_class.relam
        WHERE index_row.indrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND index_class.relname = 'chunk_embeddings_lookup_idx'
          AND access_method.amname = 'btree'
          AND NOT index_row.indisunique
          AND index_row.indisvalid
          AND index_row.indisready
          AND index_row.indislive
          AND index_row.indpred IS NULL
          AND index_row.indexprs IS NULL
          AND (
              SELECT pg_catalog.array_agg(
                         attribute.attname::text
                         ORDER BY position.ordinality
                     )
              FROM pg_catalog.unnest(index_row.indkey)
                  WITH ORDINALITY AS position(attnum, ordinality)
              JOIN pg_catalog.pg_attribute AS attribute
                ON attribute.attrelid = index_row.indrelid
               AND attribute.attnum = position.attnum
              WHERE position.ordinality <= index_row.indnkeyatts
          ) = ARRAY[
              'workspace_id',
              'embedding_model_version',
              'embedding_dimensions',
              'chunk_id'
          ]::text[]
    ) THEN
        RAISE EXCEPTION 'Phase 9 embedding lookup index is missing or malformed';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index AS index_row
        JOIN pg_catalog.pg_class AS index_class
          ON index_class.oid = index_row.indexrelid
        JOIN pg_catalog.pg_am AS access_method
          ON access_method.oid = index_class.relam
        WHERE index_row.indrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND access_method.amname IN ('hnsw', 'ivfflat')
    ) THEN
        RAISE EXCEPTION 'Phase 9 forbids approximate indexes on shared tenant embeddings';
    END IF;

    -- Phase 10 admits raw artifacts only through a narrow function and makes
    -- one explicit version pointer authoritative. Check the durable identity,
    -- governance, provenance, and replay columns rather than trusting runtime
    -- TypeScript to reconstruct those invariants.
    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('knowledge.sources', 'authority', 'text', true),
            ('knowledge.sources', 'audience', 'text[]', true),
            ('knowledge.sources', 'effective_from', 'timestamp with time zone', false),
            ('knowledge.sources', 'effective_until', 'timestamp with time zone', false),
            ('knowledge.sources', 'current_document_version_id', 'uuid', false),
            ('knowledge.sources', 'corpus_generation', 'bigint', true),
            ('knowledge.document_versions', 'artifact_id', 'uuid', false),
            ('knowledge.document_versions', 'processing_pipeline_version', 'text', true),
            ('knowledge.document_versions', 'normalizer_version', 'text', false),
            ('knowledge.document_versions', 'chunker_version', 'text', false),
            ('knowledge.document_versions', 'embedding_model_version', 'text', false),
            ('knowledge.document_versions', 'embedding_dimensions', 'integer', false),
            ('knowledge.document_versions', 'processed_content_hash', 'text', false),
            ('knowledge.chunks', 'content_hash', 'text', true),
            ('knowledge.source_artifacts', 'content', 'bytea', true),
            ('knowledge.source_artifacts', 'content_hash', 'text', true),
            ('knowledge.source_artifacts', 'metadata', 'jsonb', true),
            ('knowledge.ingestion_runs', 'status', 'text', true),
            ('knowledge.ingestion_runs', 'pipeline_version', 'text', true),
            ('knowledge.ingestion_runs', 'artifact_content_hash', 'text', true),
            ('knowledge.ingestion_runs', 'corpus_generation', 'bigint', false),
            ('knowledge.ingestion_events', 'event_type', 'text', true),
            ('knowledge.ingestion_events', 'payload', 'jsonb', true)
        ) AS expected(table_name, column_name, type_name, is_not_null)
        LEFT JOIN pg_catalog.pg_attribute AS attribute
          ON attribute.attrelid = pg_catalog.to_regclass(expected.table_name)
         AND attribute.attname = expected.column_name
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
        WHERE attribute.attname IS NULL
           OR pg_catalog.format_type(
                  attribute.atttypid,
                  attribute.atttypmod
              ) <> expected.type_name
           OR attribute.attnotnull <> expected.is_not_null
    ) THEN
        RAISE EXCEPTION 'Phase 10 ingestion columns are missing or malformed';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('knowledge.sources', 'sources_source_type_check', 'c'),
            ('knowledge.sources', 'sources_authority_check', 'c'),
            ('knowledge.sources', 'sources_audience_check', 'c'),
            ('knowledge.sources', 'sources_effective_window_check', 'c'),
            ('knowledge.sources', 'sources_current_generation_check', 'c'),
            ('knowledge.sources', 'sources_current_document_version_fkey', 'f'),
            ('knowledge.document_versions', 'document_versions_artifact_fkey', 'f'),
            ('knowledge.document_versions', 'document_versions_phase10_publication_check', 'c'),
            ('knowledge.chunks', 'chunks_content_hash_check', 'c'),
            ('knowledge.ingestion_runs', 'ingestion_runs_replay_identity_unique', 'u'),
            ('knowledge.ingestion_runs', 'ingestion_runs_lifecycle_times_check', 'c'),
            ('knowledge.ingestion_runs', 'ingestion_runs_failure_evidence_check', 'c')
        ) AS expected(table_name, constraint_name, constraint_type)
        LEFT JOIN pg_catalog.pg_constraint AS constraint_row
          ON constraint_row.conrelid =
                 pg_catalog.to_regclass(expected.table_name)
         AND constraint_row.conname = expected.constraint_name
        WHERE constraint_row.oid IS NULL
           OR constraint_row.contype::text <> expected.constraint_type
           OR NOT constraint_row.convalidated
    ) THEN
        RAISE EXCEPTION 'Phase 10 ingestion constraints are missing or unvalidated';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger AS trigger_row
        WHERE trigger_row.tgrelid = 'knowledge.chunks'::pg_catalog.regclass
          AND trigger_row.tgname = 'chunks_enforce_content_hash'
          AND trigger_row.tgenabled = 'O'
          AND NOT trigger_row.tgisinternal
    ) OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger AS trigger_row
        WHERE trigger_row.tgrelid = 'infra.jobs'::pg_catalog.regclass
          AND trigger_row.tgname = 'jobs_terminalize_knowledge_ingestion'
          AND trigger_row.tgenabled = 'O'
          AND NOT trigger_row.tgisinternal
    ) THEN
        RAISE EXCEPTION 'Phase 10 ingestion integrity trigger is missing or disabled';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('conversation.channel_bindings', 'workspace_id', 'uuid', true),
            ('conversation.channel_bindings', 'channel_binding_id', 'uuid', true),
            ('conversation.channel_bindings', 'provider_account_id', 'text', true),
            ('conversation.channel_bindings', 'business_address', 'text', true),
            ('conversation.channel_bindings', 'credential_reference', 'text', true),
            ('conversation.channel_bindings', 'service_principal_id', 'uuid', true),
            ('conversation.channel_bindings', 'status', 'text', true),
            ('conversation.contact_channel_addresses', 'contact_channel_address_id', 'uuid', true),
            ('conversation.contact_channel_addresses', 'channel_binding_id', 'uuid', true),
            ('conversation.contact_channel_addresses', 'contact_id', 'uuid', true),
            ('conversation.contact_channel_addresses', 'address', 'text', true),
            ('conversation.contact_channel_addresses', 'status', 'text', true),
            ('conversation.contact_channel_addresses', 'consent_status', 'text', true),
            ('conversation.conversations', 'channel_binding_id', 'uuid', false),
            ('conversation.conversations', 'contact_channel_address_id', 'uuid', false),
            ('conversation.messages', 'delivery_status', 'text', false),
            ('conversation.messages', 'provider_message_id', 'text', false),
            ('conversation.provider_events', 'provider_event_id', 'uuid', true),
            ('conversation.provider_events', 'channel_binding_id', 'uuid', true),
            ('conversation.provider_events', 'provider_event_key', 'text', true),
            ('conversation.provider_events', 'provider_message_id', 'text', false),
            ('conversation.provider_events', 'payload_fingerprint', 'text', true),
            ('conversation.provider_events', 'processing_status', 'text', true),
            ('conversation.delivery_attempts', 'delivery_attempt_id', 'uuid', true),
            ('conversation.delivery_attempts', 'conversation_id', 'uuid', true),
            ('conversation.delivery_attempts', 'message_id', 'uuid', true),
            ('conversation.delivery_attempts', 'channel_binding_id', 'uuid', true),
            ('conversation.delivery_attempts', 'attempt_number', 'integer', true),
            ('conversation.delivery_attempts', 'logical_idempotency_key', 'text', true),
            ('conversation.delivery_attempts', 'provider_message_id', 'text', false),
            ('conversation.delivery_attempts', 'conflicting_provider_message_id', 'text', false),
            ('conversation.delivery_attempts', 'status', 'text', true),
            ('conversation.delivery_attempts', 'retryable', 'boolean', true),
            ('conversation.delivery_events', 'delivery_event_id', 'uuid', true),
            ('conversation.delivery_events', 'delivery_attempt_id', 'uuid', true),
            ('conversation.delivery_events', 'event_number', 'integer', true),
            ('conversation.delivery_events', 'event_type', 'text', true),
            ('conversation.delivery_events', 'provider_event_id', 'uuid', false)
        ) AS expected(table_name, column_name, type_name, is_not_null)
        LEFT JOIN pg_catalog.pg_attribute AS attribute
          ON attribute.attrelid = pg_catalog.to_regclass(expected.table_name)
         AND attribute.attname = expected.column_name
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
        WHERE attribute.attname IS NULL
           OR pg_catalog.format_type(
                  attribute.atttypid,
                  attribute.atttypmod
              ) <> expected.type_name
           OR attribute.attnotnull <> expected.is_not_null
    ) THEN
        RAISE EXCEPTION 'Phase 12 channel columns are missing or malformed';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('conversation.contact_channel_addresses', 'contact_channel_addresses_consent_evidence_check', 'c'),
            ('conversation.contact_channel_addresses', 'contact_channel_addresses_opt_out_check', 'c'),
            ('conversation.conversations', 'conversations_channel_binding_shape_check', 'c'),
            ('conversation.conversations', 'conversations_channel_agent_fkey', 'f'),
            ('conversation.conversations', 'conversations_contact_channel_identity_fkey', 'f'),
            ('conversation.conversations', 'conversations_delivery_binding_identity_unique', 'u'),
            ('conversation.messages', 'messages_delivery_status_check', 'c'),
            ('conversation.messages', 'messages_provider_message_id_check', 'c'),
            ('conversation.provider_events', 'provider_events_message_link_check', 'c'),
            ('conversation.provider_events', 'provider_events_processing_evidence_check', 'c'),
            ('conversation.provider_events', 'provider_events_message_conversation_fkey', 'f'),
            ('conversation.provider_events', 'provider_events_conversation_binding_fkey', 'f'),
            ('conversation.delivery_attempts', 'delivery_attempts_provider_acceptance_check', 'c'),
            ('conversation.delivery_attempts', 'delivery_attempts_started_check', 'c'),
            ('conversation.delivery_attempts', 'delivery_attempts_terminal_evidence_check', 'c'),
            ('conversation.delivery_attempts', 'delivery_attempts_failure_evidence_check', 'c'),
            ('conversation.delivery_attempts', 'delivery_attempts_provider_identity_conflict_check', 'c'),
            ('conversation.delivery_attempts', 'delivery_attempts_message_conversation_fkey', 'f'),
            ('conversation.delivery_attempts', 'delivery_attempts_conversation_binding_fkey', 'f')
        ) AS expected(table_name, constraint_name, constraint_type)
        LEFT JOIN pg_catalog.pg_constraint AS constraint_row
          ON constraint_row.conrelid =
                 pg_catalog.to_regclass(expected.table_name)
         AND constraint_row.conname = expected.constraint_name
        WHERE constraint_row.oid IS NULL
           OR constraint_row.contype::text <> expected.constraint_type
           OR NOT constraint_row.convalidated
    ) THEN
        RAISE EXCEPTION 'Phase 12 channel constraints are missing or unvalidated';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid =
                  'conversation.delivery_attempts'::pg_catalog.regclass
          AND constraint_row.conname =
                  'delivery_attempts_provider_identity_conflict_check'
          AND pg_catalog.pg_get_constraintdef(constraint_row.oid) LIKE
                  '%provider_response_fingerprint IS NOT NULL%'
          AND pg_catalog.pg_get_constraintdef(constraint_row.oid) LIKE
                  '%conflicting_provider_message_id IS NOT NULL%'
          AND pg_catalog.pg_get_constraintdef(constraint_row.oid) LIKE
                  '%error_code IS DISTINCT FROM%CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT%'
    ) THEN
        RAISE EXCEPTION 'Phase 12 provider identity conflict evidence constraint is incomplete';
    END IF;

    FOREACH v_name IN ARRAY ARRAY[
        'conversation.channel_bindings_provider_route_unique',
        'conversation.messages_provider_message_unique',
        'conversation.provider_events_global_replay_unique',
        'conversation.delivery_attempts_provider_message_unique',
        'conversation.delivery_events_provider_receipt_unique'
    ]
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_index AS index_row
            WHERE index_row.indexrelid = pg_catalog.to_regclass(v_name)
              AND index_row.indisunique
              AND index_row.indisvalid
              AND index_row.indisready
        ) THEN
            RAISE EXCEPTION 'required Phase 12 unique index % is missing or invalid',
                v_name;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger AS trigger_row
        WHERE trigger_row.tgrelid =
                  'conversation.provider_events'::pg_catalog.regclass
          AND trigger_row.tgname =
                  'provider_events_enforce_identity_immutability'
          AND trigger_row.tgenabled = 'O'
          AND NOT trigger_row.tgisinternal
    ) OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger AS trigger_row
        WHERE trigger_row.tgrelid =
                  'conversation.delivery_events'::pg_catalog.regclass
          AND trigger_row.tgname = 'delivery_events_reject_mutation'
          AND trigger_row.tgenabled = 'O'
          AND NOT trigger_row.tgisinternal
    ) THEN
        RAISE EXCEPTION 'Phase 12 receipt integrity trigger is missing or disabled';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute AS attribute
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
        WHERE attribute.attrelid =
                  'knowledge.chunk_embeddings'::pg_catalog.regclass
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND acl.grantee IN (v_app_oid, v_worker_oid)
    ) THEN
        RAISE EXCEPTION 'Phase 9 embeddings must not expose column-level grants';
    END IF;

    FOR v_table IN
        SELECT class.oid, namespace.nspname, class.relname,
               class.relrowsecurity, class.relforcerowsecurity,
               owner_role.rolname AS owner_name
        FROM pg_catalog.pg_class AS class
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = class.relnamespace
        JOIN pg_catalog.pg_roles AS owner_role
          ON owner_role.oid = class.relowner
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND class.relkind IN ('r', 'p')
    LOOP
        IF v_table.owner_name <> 'durbash_owner' THEN
            RAISE EXCEPTION 'table %.% is owned by %, expected durbash_owner',
                v_table.nspname, v_table.relname, v_table.owner_name;
        END IF;
    END LOOP;

    -- Every table carrying workspace_id is tenant-owned. It must FORCE RLS,
    -- expose a current_workspace_id policy to a runtime role, and use a primary
    -- key whose leading column is workspace_id. The workspace root naturally
    -- has a one-column key; all child tables require a composite key.
    FOR v_table IN
        SELECT class.oid, namespace.nspname, class.relname,
               class.relrowsecurity, class.relforcerowsecurity
        FROM pg_catalog.pg_class AS class
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = class.relnamespace
        JOIN pg_catalog.pg_attribute AS attribute
          ON attribute.attrelid = class.oid
         AND attribute.attname = 'workspace_id'
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND class.relkind IN ('r', 'p')
    LOOP
        IF NOT v_table.relrowsecurity OR NOT v_table.relforcerowsecurity THEN
            RAISE EXCEPTION 'tenant table %.% must ENABLE and FORCE RLS',
                v_table.nspname, v_table.relname;
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_policy AS policy
            WHERE policy.polrelid = v_table.oid
              AND (
                  v_app_oid = ANY (policy.polroles)
                  OR v_worker_oid = ANY (policy.polroles)
              )
              AND (
                  COALESCE(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), '')
                      LIKE '%current_workspace_id%'
                  OR COALESCE(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid), '')
                      LIKE '%current_workspace_id%'
              )
        ) THEN
            RAISE EXCEPTION 'tenant table %.% lacks a runtime tenant policy',
                v_table.nspname, v_table.relname;
        END IF;


        IF (
            SELECT pg_catalog.count(*)
            FROM pg_catalog.pg_policy AS policy
            WHERE policy.polrelid = v_table.oid
        ) <> 2 THEN
            RAISE EXCEPTION 'tenant table %.% must have exactly two audited policies',
                v_table.nspname, v_table.relname;
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_policy AS policy
            WHERE policy.polrelid = v_table.oid
              AND policy.polpermissive
              AND policy.polcmd = '*'
              AND pg_catalog.cardinality(policy.polroles) = 1
              AND v_owner_oid = ANY (policy.polroles)
              AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true'
              AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true'
        ) THEN
            RAISE EXCEPTION 'tenant table %.% lacks its exact owner policy',
                v_table.nspname, v_table.relname;
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_policy AS policy
            WHERE policy.polrelid = v_table.oid
              AND policy.polpermissive
              AND pg_catalog.cardinality(policy.polroles) = CASE WHEN v_table.nspname = 'loan' THEN 1 ELSE 2 END
              AND v_app_oid = ANY (policy.polroles)
              AND (v_table.nspname = 'loan' OR v_worker_oid = ANY (policy.polroles))
              AND policy.polcmd = CASE
                  WHEN v_table.nspname = 'platform'
                    AND v_table.relname = 'workspaces' THEN 'r'::"char"
                  WHEN v_table.nspname = 'iam'
                    AND v_table.relname = 'principals' THEN 'r'::"char"
                  ELSE '*'::"char"
              END
              AND COALESCE(
                  pg_catalog.pg_get_expr(policy.polqual, policy.polrelid),
                  ''
              ) LIKE '%current_workspace_id%'
              AND (
                  policy.polcmd = 'r'
                  OR COALESCE(
                      pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid),
                      ''
                  ) LIKE '%current_workspace_id%'
              )
        ) THEN
            RAISE EXCEPTION 'tenant table %.% lacks its exact runtime policy',
                v_table.nspname, v_table.relname;
        END IF;

        SELECT primary_attribute.attname,
               pg_catalog.array_length(primary_constraint.conkey, 1)
          INTO v_first_pk_column, v_pk_width
        FROM pg_catalog.pg_constraint AS primary_constraint
        JOIN pg_catalog.pg_attribute AS primary_attribute
          ON primary_attribute.attrelid = primary_constraint.conrelid
         AND primary_attribute.attnum = primary_constraint.conkey[1]
        WHERE primary_constraint.conrelid = v_table.oid
          AND primary_constraint.contype = 'p';

        IF v_first_pk_column IS DISTINCT FROM 'workspace_id' THEN
            RAISE EXCEPTION 'tenant table %.% primary key must lead with workspace_id',
                v_table.nspname, v_table.relname;
        END IF;

        IF NOT (
            (v_table.nspname IN ('platform', 'loan')
             AND v_table.relname = 'workspaces')
            -- Exactly one settings record per tenant; workspace_id is its key.
            OR (v_table.nspname = 'loan' AND v_table.relname IN ('ai_provider_settings','whatsapp_cloud_settings'))
        ) AND COALESCE(v_pk_width, 0) < 2 THEN
            RAISE EXCEPTION 'tenant child table %.% must have a composite primary key',
                v_table.nspname, v_table.relname;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS class
        WHERE class.oid = 'iam.principals'::regclass
          AND class.relrowsecurity
          AND class.relforcerowsecurity
    ) THEN
        RAISE EXCEPTION 'iam.principals must ENABLE and FORCE membership-derived RLS';
    END IF;

    -- Tenant-to-tenant foreign keys must carry workspace_id on both sides, so
    -- an identifier from one workspace cannot bind to a row in another.
    FOR v_table IN
        SELECT source_namespace.nspname,
               source_class.relname,
               constraint_row.conname
        FROM pg_catalog.pg_constraint AS constraint_row
        JOIN pg_catalog.pg_class AS source_class
          ON source_class.oid = constraint_row.conrelid
        JOIN pg_catalog.pg_namespace AS source_namespace
          ON source_namespace.oid = source_class.relnamespace
        JOIN pg_catalog.pg_class AS target_class
          ON target_class.oid = constraint_row.confrelid
        WHERE constraint_row.contype = 'f'
          AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = source_class.oid
                AND attname = 'workspace_id'
                AND attnum > 0
                AND NOT attisdropped
          )
          AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = target_class.oid
                AND attname = 'workspace_id'
                AND attnum > 0
                AND NOT attisdropped
          )
          AND NOT EXISTS (
              SELECT 1
              FROM pg_catalog.generate_subscripts(constraint_row.conkey, 1) AS position(index)
              JOIN pg_catalog.pg_attribute AS source_attribute
                ON source_attribute.attrelid = constraint_row.conrelid
               AND source_attribute.attnum = constraint_row.conkey[position.index]
              JOIN pg_catalog.pg_attribute AS target_attribute
                ON target_attribute.attrelid = constraint_row.confrelid
               AND target_attribute.attnum = constraint_row.confkey[position.index]
              WHERE source_attribute.attname = 'workspace_id'
                AND target_attribute.attname = 'workspace_id'
          )
    LOOP
        RAISE EXCEPTION 'tenant foreign key %.%.% does not carry workspace_id',
            v_table.nspname, v_table.relname, v_table.conname;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace AS namespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(namespace.nspacl, pg_catalog.acldefault('n', namespace.nspowner))
        ) AS acl
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND acl.grantee = 0
    ) THEN
        RAISE EXCEPTION 'PUBLIC retains a privilege on an application schema';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS class
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = class.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(class.relacl, pg_catalog.acldefault('r', class.relowner))
        ) AS acl
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND class.relkind IN ('r', 'p', 'S', 'v', 'm')
          AND acl.grantee = 0
    ) THEN
        RAISE EXCEPTION 'PUBLIC retains a privilege on an application relation';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc AS procedure
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = procedure.pronamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(procedure.proacl, pg_catalog.acldefault('f', procedure.proowner))
        ) AS acl
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND acl.grantee = 0
    ) THEN
        RAISE EXCEPTION 'PUBLIC retains EXECUTE on an application function';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc AS procedure
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = procedure.pronamespace
        JOIN pg_catalog.pg_roles AS owner_role
          ON owner_role.oid = procedure.proowner
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND owner_role.rolname <> 'durbash_owner'
    ) THEN
        RAISE EXCEPTION 'an application function is not owned by durbash_owner';
    END IF;

    FOR v_function IN
        SELECT namespace.nspname, procedure.proname, procedure.proconfig,
               owner_role.rolname AS owner_name
        FROM pg_catalog.pg_proc AS procedure
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = procedure.pronamespace
        JOIN pg_catalog.pg_roles AS owner_role
          ON owner_role.oid = procedure.proowner
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND procedure.prosecdef
    LOOP
        IF v_function.owner_name <> 'durbash_owner' THEN
            RAISE EXCEPTION 'SECURITY DEFINER %.% is not owned by durbash_owner',
                v_function.nspname, v_function.proname;
        END IF;

        IF v_function.proconfig IS NULL
           OR NOT ('search_path=pg_catalog' = ANY (v_function.proconfig)) THEN
            RAISE EXCEPTION 'SECURITY DEFINER %.% lacks fixed search_path=pg_catalog',
                v_function.nspname, v_function.proname;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc AS procedure
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = procedure.pronamespace
        WHERE namespace.nspname = ANY (v_application_schemas)
          AND procedure.prosecdef
          AND NOT (
              procedure.oid::regprocedure::text
              = ANY (v_security_definer_functions)
          )
    ) THEN
        RAISE EXCEPTION 'an application SECURITY DEFINER function is not on the explicit allowlist';
    END IF;

    IF pg_catalog.to_regprocedure('infra.claim_jobs(text,text,integer,interval)') IS NULL
       OR pg_catalog.to_regprocedure('infra.claim_outbox_events(text,integer,interval)') IS NULL THEN
        RAISE EXCEPTION 'required worker claim function is missing';
    END IF;

    IF pg_catalog.to_regprocedure(
        'infra.claim_job_by_id(text,text,uuid,uuid,interval)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'infra.claim_outbox_event_by_id(text,uuid,uuid,interval)'
    ) IS NULL THEN
        RAISE EXCEPTION 'required exact-ID worker claim function is missing';
    END IF;

    IF pg_catalog.to_regprocedure(
        'infra.assert_job_lease(uuid,uuid,text,bigint)'
    ) IS NULL THEN
        RAISE EXCEPTION 'required job-fence assertion function is missing';
    END IF;

    IF pg_catalog.to_regprocedure('infra.complete_job(uuid,uuid,text,bigint,jsonb)') IS NULL
       OR pg_catalog.to_regprocedure('infra.complete_outbox_event(uuid,uuid,text,bigint,text)') IS NULL THEN
        RAISE EXCEPTION 'required fenced completion function is missing';
    END IF;

    IF pg_catalog.to_regprocedure(
        'infra.fail_job(uuid,uuid,text,bigint,text,timestamp with time zone)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'infra.fail_outbox_event(uuid,uuid,text,bigint,text,timestamp with time zone)'
    ) IS NULL THEN
        RAISE EXCEPTION 'required fenced failure function is missing';
    END IF;

    IF pg_catalog.to_regprocedure(
        'knowledge.admit_ingestion(uuid,uuid,uuid,text,text,text,text,text[],timestamp with time zone,timestamp with time zone,jsonb,jsonb,text,bytea,text,text,integer,integer,text)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'knowledge.begin_ingestion(uuid,uuid,uuid,text,bigint)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'knowledge.publish_ingestion(uuid,uuid,uuid,text,bigint,text,text,text,text,text,text,integer,jsonb,integer,integer)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'knowledge.fail_ingestion(uuid,uuid,uuid,text,bigint,text,jsonb,boolean)'
    ) IS NULL THEN
        RAISE EXCEPTION 'required Phase 10 ingestion function is missing';
    END IF;

    IF pg_catalog.to_regprocedure(
        'conversation.resolve_twilio_sms_binding(text,text)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)'
    ) IS NULL OR pg_catalog.to_regprocedure(
        'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)'
    ) IS NULL THEN
        RAISE EXCEPTION 'a required Phase 12 channel authority function is missing';
    END IF;

    FOREACH v_name IN ARRAY v_security_definer_functions
    LOOP
        IF NOT COALESCE(
            (
                SELECT procedure.prosecdef
                FROM pg_catalog.pg_proc AS procedure
                WHERE procedure.oid = pg_catalog.to_regprocedure(v_name)
            ),
            false
        ) THEN
            RAISE EXCEPTION 'required allowlisted function % must be SECURITY DEFINER',
                v_name;
        END IF;
    END LOOP;

    IF NOT pg_catalog.has_function_privilege('durbash_worker', 'knowledge.next_publication_job_id(uuid,uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege('durbash_app', 'knowledge.next_publication_job_id(uuid,uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'Knowledge publication discovery grants are unsafe';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_app',
        'conversation.resolve_twilio_sms_binding(text,text)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_worker',
        'conversation.resolve_twilio_sms_binding(text,text)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'Phase 12 binding-resolver grants are unsafe';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'Phase 12 SMS send-fence grants are unsafe';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_app',
        'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_app',
        'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_worker',
        'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_worker',
        'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'Phase 12 SMS inbound-fence grants are unsafe';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.claim_jobs(text,text,integer,interval)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.claim_outbox_events(text,integer,interval)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'durbash_worker lacks a required claim-function grant';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.claim_job_by_id(text,text,uuid,uuid,interval)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.claim_outbox_event_by_id(text,uuid,uuid,interval)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'durbash_worker lacks a required exact-ID claim grant';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.complete_job(uuid,uuid,text,bigint,jsonb)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.complete_outbox_event(uuid,uuid,text,bigint,text)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'durbash_worker lacks a required fenced completion grant';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.assert_job_lease(uuid,uuid,text,bigint)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'durbash_worker lacks the job-fence assertion grant';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.fail_job(uuid,uuid,text,bigint,text,timestamp with time zone)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'infra.fail_outbox_event(uuid,uuid,text,bigint,text,timestamp with time zone)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'durbash_worker lacks a required fenced failure grant';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_app',
        'knowledge.admit_ingestion(uuid,uuid,uuid,text,text,text,text,text[],timestamp with time zone,timestamp with time zone,jsonb,jsonb,text,bytea,text,text,integer,integer,text)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_worker',
        'knowledge.admit_ingestion(uuid,uuid,uuid,text,text,text,text,text[],timestamp with time zone,timestamp with time zone,jsonb,jsonb,text,bytea,text,text,integer,integer,text)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'Phase 10 ingestion admission grant is unsafe or incomplete';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'knowledge.begin_ingestion(uuid,uuid,uuid,text,bigint)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'knowledge.publish_ingestion(uuid,uuid,uuid,text,bigint,text,text,text,text,text,text,integer,jsonb,integer,integer)',
        'EXECUTE'
    ) OR NOT pg_catalog.has_function_privilege(
        'durbash_worker',
        'knowledge.fail_ingestion(uuid,uuid,uuid,text,bigint,text,jsonb,boolean)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'knowledge.begin_ingestion(uuid,uuid,uuid,text,bigint)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'knowledge.publish_ingestion(uuid,uuid,uuid,text,bigint,text,text,text,text,text,text,integer,jsonb,integer,integer)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'knowledge.fail_ingestion(uuid,uuid,uuid,text,bigint,text,jsonb,boolean)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'Phase 10 fenced worker-function grants are unsafe or incomplete';
    END IF;

    IF pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.claim_jobs(text,text,integer,interval)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
       'infra.claim_outbox_events(text,integer,interval)',
       'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.claim_job_by_id(text,text,uuid,uuid,interval)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.claim_outbox_event_by_id(text,uuid,uuid,interval)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.assert_job_lease(uuid,uuid,text,bigint)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.complete_job(uuid,uuid,text,bigint,jsonb)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.complete_outbox_event(uuid,uuid,text,bigint,text)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.fail_job(uuid,uuid,text,bigint,text,timestamp with time zone)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'durbash_app',
        'infra.fail_outbox_event(uuid,uuid,text,bigint,text,timestamp with time zone)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'durbash_app must not execute worker lifecycle functions';
    END IF;

    IF NOT pg_catalog.has_table_privilege('durbash_app', 'platform.workspaces', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app', 'iam.principals', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app', 'iam.workspace_memberships', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app', 'agent.agents', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_app', 'platform.schema_migrations', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_worker', 'platform.schema_migrations', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_worker', 'platform.workspaces', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_worker', 'iam.principals', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('durbash_worker', 'iam.workspace_memberships', 'SELECT') THEN
        RAISE EXCEPTION 'a runtime role lacks a required foundation read grant';
    END IF;

    FOREACH v_name IN ARRAY ARRAY[
        'platform.current_workspace_id()',
        'platform.current_principal_id()',
        'platform.set_tenant_context(uuid,uuid)'
    ]
    LOOP
        IF NOT pg_catalog.has_function_privilege('durbash_app', v_name, 'EXECUTE')
           OR NOT pg_catalog.has_function_privilege('durbash_worker', v_name, 'EXECUTE') THEN
            RAISE EXCEPTION 'a runtime role lacks EXECUTE on required tenant function %',
                v_name;
        END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege(
        'durbash_app', 'infra.idempotency_keys', 'SELECT'
    ) OR NOT pg_catalog.has_table_privilege(
        'durbash_app', 'infra.idempotency_keys', 'INSERT'
    ) OR NOT pg_catalog.has_table_privilege(
        'durbash_app', 'infra.idempotency_keys', 'UPDATE'
    ) OR pg_catalog.has_table_privilege(
        'durbash_app', 'infra.idempotency_keys', 'DELETE'
    ) THEN
        RAISE EXCEPTION 'application idempotency grants are unsafe or incomplete';
    END IF;

    FOREACH v_name IN ARRAY ARRAY['infra.outbox_events', 'infra.jobs']
    LOOP
        IF NOT pg_catalog.has_table_privilege('durbash_app', v_name, 'SELECT')
           OR NOT pg_catalog.has_table_privilege('durbash_app', v_name, 'INSERT')
           OR pg_catalog.has_table_privilege(
               'durbash_app', v_name, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
           ) THEN
            RAISE EXCEPTION 'application producer grants are unsafe or incomplete for %',
                v_name;
        END IF;
    END LOOP;

    IF pg_catalog.has_table_privilege(
        'durbash_app',
        'infra.inbox_receipts',
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
    ) THEN
        RAISE EXCEPTION 'application must not access inbox receipts directly';
    END IF;

    FOREACH v_name IN ARRAY ARRAY[
        'infra.idempotency_keys'
    ]
    LOOP
        IF pg_catalog.has_table_privilege(
            'durbash_worker',
            v_name,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
        ) THEN
            RAISE EXCEPTION 'worker has an unfenced direct table grant on %', v_name;
        END IF;
    END LOOP;

    FOREACH v_name IN ARRAY ARRAY['infra.outbox_events', 'infra.jobs']
    LOOP
        IF NOT pg_catalog.has_table_privilege(
            'durbash_worker', v_name, 'INSERT'
        ) OR pg_catalog.has_table_privilege(
            'durbash_worker',
            v_name,
            'SELECT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
        ) THEN
            RAISE EXCEPTION 'worker producer grant is unsafe or incomplete for %',
                v_name;
        END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege(
        'durbash_worker', 'infra.inbox_receipts', 'SELECT'
    ) OR NOT pg_catalog.has_table_privilege(
        'durbash_worker', 'infra.inbox_receipts', 'INSERT'
    ) OR pg_catalog.has_table_privilege(
        'durbash_worker',
        'infra.inbox_receipts',
        'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
    ) THEN
        RAISE EXCEPTION 'worker inbox grants are unsafe or incomplete';
    END IF;

    IF NOT pg_catalog.has_table_privilege('durbash_worker', 'agent.agents', 'SELECT')
       OR NOT pg_catalog.has_table_privilege(
           'durbash_worker',
           'agent.agent_config_versions',
           'SELECT'
       ) OR pg_catalog.has_table_privilege(
           'durbash_worker',
           'agent.agents',
           'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
       ) OR pg_catalog.has_table_privilege(
           'durbash_worker',
           'agent.agent_config_versions',
           'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
       ) THEN
        RAISE EXCEPTION 'worker agent/config reattestation grants are unsafe or incomplete';
    END IF;

    IF pg_catalog.has_table_privilege('durbash_app', 'agent.agent_config_versions', 'UPDATE')
       OR pg_catalog.has_table_privilege('durbash_app', 'agent.agent_config_versions', 'DELETE')
       OR pg_catalog.has_table_privilege('durbash_worker', 'agent.agent_config_versions', 'UPDATE')
       OR pg_catalog.has_table_privilege('durbash_worker', 'agent.agent_config_versions', 'DELETE')
       OR pg_catalog.has_table_privilege('durbash_app', 'audit.audit_events', 'UPDATE')
       OR pg_catalog.has_table_privilege('durbash_app', 'audit.audit_events', 'DELETE')
       OR pg_catalog.has_table_privilege('durbash_worker', 'audit.audit_events', 'UPDATE')
       OR pg_catalog.has_table_privilege('durbash_worker', 'audit.audit_events', 'DELETE') THEN
        RAISE EXCEPTION 'append-only tables expose a mutation grant to a runtime role';
    END IF;

    IF NOT pg_catalog.has_table_privilege(
        'durbash_app', 'audit.audit_events', 'SELECT'
    ) OR NOT pg_catalog.has_table_privilege(
        'durbash_app', 'audit.audit_events', 'INSERT'
    ) OR pg_catalog.has_table_privilege(
        'durbash_app',
        'audit.audit_events',
        'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
    ) THEN
        RAISE EXCEPTION 'application audit grants are unsafe or incomplete';
    END IF;

    -- Compare the complete direct ACL for every reviewed kernel relation with the
    -- reviewed capability matrix. This catches both missing capabilities and
    -- accidental privilege expansion; it does not rely on brittle grant counts.
    FOR v_grant IN
        SELECT *
        FROM (VALUES
            ('loan.activity_events', 'durbash_app', ARRAY['INSERT', 'SELECT']::text[]),
            ('loan.activity_events', 'durbash_worker', ARRAY[]::text[]),
            ('loan.provider_call_observations', 'durbash_app', ARRAY['INSERT', 'SELECT']::text[]),
            ('loan.provider_call_observations', 'durbash_worker', ARRAY[]::text[]),
            ('loan.whatsapp_cloud_retired_connections', 'durbash_app', ARRAY['INSERT', 'SELECT']::text[]),
            ('loan.whatsapp_cloud_retired_connections', 'durbash_worker', ARRAY[]::text[]),
            ('crm.contacts', 'durbash_app', ARRAY['SELECT']::text[]),
            ('crm.field_definitions', 'durbash_app', ARRAY['SELECT']::text[]),
            ('crm.contact_field_values', 'durbash_app', ARRAY['SELECT']::text[]),
            ('crm.opportunities', 'durbash_app', ARRAY['SELECT']::text[]),
            ('crm.crm_changes', 'durbash_app', ARRAY['SELECT']::text[]),
            ('crm.field_candidates', 'durbash_app', ARRAY['SELECT']::text[]),
            ('crm.tasks', 'durbash_app', ARRAY['SELECT']::text[]),
            (
                'conversation.conversations',
                'durbash_app',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'conversation.messages',
                'durbash_app',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'conversation.channel_bindings',
                'durbash_app',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.contact_channel_addresses',
                'durbash_app',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.provider_events',
                'durbash_app',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'conversation.delivery_attempts',
                'durbash_app',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.delivery_events',
                'durbash_app',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'agent_runtime.agent_runs',
                'durbash_app',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'agent_runtime.agent_run_events',
                'durbash_app',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            ('agent_runtime.model_invocations', 'durbash_app', ARRAY['SELECT']::text[]),
            (
                'agent_runtime.state_processing_runs',
                'durbash_app',
                ARRAY['SELECT']::text[]
            ),
            ('tool_runtime.tool_executions', 'durbash_app', ARRAY['SELECT']::text[]),
            (
                'tool_runtime.tool_execution_events',
                'durbash_app',
                ARRAY['SELECT']::text[]
            ),
            ('memory.memory_records', 'durbash_app', ARRAY['SELECT']::text[]),
            ('memory.memory_evidence', 'durbash_app', ARRAY['SELECT']::text[]),
            ('memory.conversation_summaries', 'durbash_app', ARRAY['SELECT']::text[]),
            ('memory.memory_candidates', 'durbash_app', ARRAY['SELECT']::text[]),
            ('knowledge.knowledge_bases', 'durbash_app', ARRAY['INSERT', 'SELECT']::text[]),
            ('knowledge.agent_knowledge_bases', 'durbash_app', ARRAY['INSERT', 'SELECT']::text[]),
            ('knowledge.curated_documents', 'durbash_app', ARRAY['INSERT', 'SELECT']::text[]),
            ('knowledge.curated_versions', 'durbash_app', ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]),
            ('knowledge.curated_qas', 'durbash_app', ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]),
            ('knowledge.sources', 'durbash_app', ARRAY['SELECT']::text[]),
            ('knowledge.document_versions', 'durbash_app', ARRAY['SELECT']::text[]),
            ('knowledge.chunks', 'durbash_app', ARRAY['SELECT']::text[]),
            ('knowledge.chunk_embeddings', 'durbash_app', ARRAY[]::text[]),
            ('knowledge.source_artifacts', 'durbash_app', ARRAY[]::text[]),
            ('knowledge.ingestion_runs', 'durbash_app', ARRAY['SELECT']::text[]),
            ('knowledge.ingestion_events', 'durbash_app', ARRAY[]::text[]),
            ('knowledge.retrieval_runs', 'durbash_app', ARRAY['SELECT']::text[]),
            ('knowledge.retrieval_candidates', 'durbash_app', ARRAY['SELECT']::text[]),
            ('context_engine.context_builds', 'durbash_app', ARRAY['SELECT']::text[]),
            ('context_engine.context_items', 'durbash_app', ARRAY['SELECT']::text[]),

            (
                'crm.contacts',
                'durbash_worker',
                ARRAY['SELECT', 'UPDATE']::text[]
            ),
            ('crm.field_definitions', 'durbash_worker', ARRAY['SELECT']::text[]),
            (
                'crm.contact_field_values',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'crm.opportunities',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'crm.crm_changes',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'crm.field_candidates',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'crm.tasks',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'conversation.conversations',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.messages',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'conversation.channel_bindings',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.contact_channel_addresses',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.provider_events',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'conversation.delivery_attempts',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'conversation.delivery_events',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'agent_runtime.agent_runs',
                'durbash_worker',
                ARRAY['SELECT', 'UPDATE']::text[]
            ),
            (
                'agent_runtime.agent_run_events',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'agent_runtime.model_invocations',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'agent_runtime.state_processing_runs',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'tool_runtime.tool_executions',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'tool_runtime.tool_execution_events',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'memory.memory_records',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'memory.memory_evidence',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'memory.conversation_summaries',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'memory.memory_candidates',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            ('knowledge.curated_documents', 'durbash_worker', ARRAY[]::text[]),
            ('knowledge.curated_versions', 'durbash_worker', ARRAY[]::text[]),
            ('knowledge.curated_qas', 'durbash_worker', ARRAY[]::text[]),
            ('knowledge.knowledge_bases', 'durbash_worker', ARRAY['SELECT']::text[]),
            (
                'knowledge.agent_knowledge_bases',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'knowledge.sources',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'knowledge.document_versions',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'knowledge.chunks',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'knowledge.chunk_embeddings',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'knowledge.source_artifacts',
                'durbash_worker',
                ARRAY[]::text[]
            ),
            (
                'knowledge.ingestion_runs',
                'durbash_worker',
                ARRAY['SELECT']::text[]
            ),
            (
                'knowledge.ingestion_events',
                'durbash_worker',
                ARRAY[]::text[]
            ),
            (
                'knowledge.retrieval_runs',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'knowledge.retrieval_candidates',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'context_engine.context_builds',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT', 'UPDATE']::text[]
            ),
            (
                'context_engine.context_items',
                'durbash_worker',
                ARRAY['INSERT', 'SELECT']::text[]
            ),
            (
                'infra.outbox_events',
                'durbash_worker',
                ARRAY['INSERT']::text[]
            ),
            (
                'infra.jobs',
                'durbash_worker',
                ARRAY['INSERT']::text[]
            )
        ) AS expected(table_name, role_name, privileges)
    LOOP
        SELECT COALESCE(
                   pg_catalog.array_agg(
                       DISTINCT acl.privilege_type::text
                       ORDER BY acl.privilege_type::text
                   ),
                   ARRAY[]::text[]
               )
          INTO v_actual_privileges
        FROM pg_catalog.pg_class AS class
        JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(class.relacl, pg_catalog.acldefault('r', class.relowner))
        ) AS acl ON true
        WHERE class.oid = pg_catalog.to_regclass(v_grant.table_name)
          AND acl.grantee = CASE v_grant.role_name
              WHEN 'durbash_app' THEN v_app_oid
              WHEN 'durbash_worker' THEN v_worker_oid
          END;

        IF v_actual_privileges IS DISTINCT FROM v_grant.privileges THEN
            RAISE EXCEPTION
                'direct grants on % for % are %, expected %',
                v_grant.table_name,
                v_grant.role_name,
                v_actual_privileges,
                v_grant.privileges;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class AS class
            CROSS JOIN LATERAL pg_catalog.aclexplode(
                COALESCE(class.relacl, pg_catalog.acldefault('r', class.relowner))
            ) AS acl
            WHERE class.oid = pg_catalog.to_regclass(v_grant.table_name)
              AND acl.grantee = CASE v_grant.role_name
                  WHEN 'durbash_app' THEN v_app_oid
                  WHEN 'durbash_worker' THEN v_worker_oid
              END
              AND acl.is_grantable
        ) THEN
            RAISE EXCEPTION 'runtime grant option is forbidden on % for %',
                v_grant.table_name, v_grant.role_name;
        END IF;
    END LOOP;

    -- Phase 12 replaces broad UPDATE rights with an explicit column capability
    -- matrix. Compare the complete direct column ACLs so a future table change
    -- cannot make provider-owned identity or receipt evidence writable.
    FOR v_grant IN
        SELECT *
        FROM (VALUES
            ('loan.activity_events', 'durbash_app', ARRAY[]::text[]),
            ('loan.activity_events', 'durbash_worker', ARRAY[]::text[]),
            ('loan.provider_call_observations', 'durbash_app', ARRAY[]::text[]),
            ('loan.provider_call_observations', 'durbash_worker', ARRAY[]::text[]),
            ('knowledge.agent_knowledge_bases', 'durbash_app', ARRAY['UPDATE:revoked_at']::text[]),
            ('knowledge.agent_knowledge_bases', 'durbash_worker', ARRAY[]::text[]),
            (
                'conversation.channel_bindings',
                'durbash_app',
                ARRAY[]::text[]
            ),
            (
                'conversation.channel_bindings',
                'durbash_worker',
                ARRAY[]::text[]
            ),
            (
                'conversation.contact_channel_addresses',
                'durbash_app',
                ARRAY[]::text[]
            ),
            (
                'conversation.contact_channel_addresses',
                'durbash_worker',
                ARRAY[]::text[]
            ),
            (
                'conversation.conversations',
                'durbash_app',
                ARRAY[
                    'UPDATE:last_message_sequence',
                    'UPDATE:version'
                ]::text[]
            ),
            (
                'conversation.conversations',
                'durbash_worker',
                ARRAY[
                    'UPDATE:automation_mode',
                    'UPDATE:last_message_sequence',
                    'UPDATE:ownership',
                    'UPDATE:status',
                    'UPDATE:version'
                ]::text[]
            ),
            (
                'conversation.messages',
                'durbash_app',
                ARRAY[
                    'UPDATE:delivery_status',
                    'UPDATE:provider_message_id'
                ]::text[]
            ),
            (
                'conversation.messages',
                'durbash_worker',
                ARRAY[
                    'UPDATE:delivery_status',
                    'UPDATE:provider_message_id'
                ]::text[]
            ),
            (
                'conversation.provider_events',
                'durbash_app',
                ARRAY[
                    'UPDATE:conversation_id',
                    'UPDATE:failure_code',
                    'UPDATE:message_id',
                    'UPDATE:processed_at',
                    'UPDATE:processing_status'
                ]::text[]
            ),
            (
                'conversation.provider_events',
                'durbash_worker',
                ARRAY[]::text[]
            ),
            (
                'conversation.delivery_attempts',
                'durbash_app',
                ARRAY[
                    'UPDATE:accepted_at',
                    'UPDATE:completed_at',
                    'UPDATE:conflicting_provider_message_id',
                    'UPDATE:error_code',
                    'UPDATE:provider_message_id',
                    'UPDATE:provider_status',
                    'UPDATE:retryable',
                    'UPDATE:started_at',
                    'UPDATE:status'
                ]::text[]
            ),
            (
                'conversation.delivery_attempts',
                'durbash_worker',
                ARRAY[
                    'UPDATE:accepted_at',
                    'UPDATE:completed_at',
                    'UPDATE:conflicting_provider_message_id',
                    'UPDATE:error_code',
                    'UPDATE:provider_message_id',
                    'UPDATE:provider_request_id',
                    'UPDATE:provider_response_fingerprint',
                    'UPDATE:provider_status',
                    'UPDATE:retryable',
                    'UPDATE:started_at',
                    'UPDATE:status'
                ]::text[]
            ),
            (
                'conversation.delivery_events',
                'durbash_app',
                ARRAY[]::text[]
            ),
            (
                'conversation.delivery_events',
                'durbash_worker',
                ARRAY[]::text[]
            )
        ) AS expected(table_name, role_name, privileges)
    LOOP
        SELECT COALESCE(
                   pg_catalog.array_agg(
                       DISTINCT acl.privilege_type::text || ':' || attribute.attname
                       ORDER BY acl.privilege_type::text || ':' || attribute.attname
                   ),
                   ARRAY[]::text[]
               )
          INTO v_actual_privileges
        FROM pg_catalog.pg_attribute AS attribute
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
        WHERE attribute.attrelid = pg_catalog.to_regclass(v_grant.table_name)
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND acl.grantee = CASE v_grant.role_name
              WHEN 'durbash_app' THEN v_app_oid
              WHEN 'durbash_worker' THEN v_worker_oid
          END;

        IF v_actual_privileges IS DISTINCT FROM v_grant.privileges THEN
            RAISE EXCEPTION
                'direct column grants on % for % are %, expected %',
                v_grant.table_name,
                v_grant.role_name,
                v_actual_privileges,
                v_grant.privileges;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_attribute AS attribute
            CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
            WHERE attribute.attrelid = pg_catalog.to_regclass(v_grant.table_name)
              AND attribute.attnum > 0
              AND NOT attribute.attisdropped
              AND acl.grantee = CASE v_grant.role_name
                  WHEN 'durbash_app' THEN v_app_oid
                  WHEN 'durbash_worker' THEN v_worker_oid
              END
              AND acl.is_grantable
        ) THEN
            RAISE EXCEPTION 'runtime column grant option is forbidden on % for %',
                v_grant.table_name, v_grant.role_name;
        END IF;
    END LOOP;

    RAISE NOTICE 'kernel database catalog audit passed';
END
$audit$;
