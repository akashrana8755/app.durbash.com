-- Migration 0022: forced tenant RLS, exact runtime grants, and secure defaults
-- for all Phase 1 module schemas.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

DO $policies$
DECLARE
    v_relation text;
    v_policy_prefix text;
BEGIN
    FOREACH v_relation IN ARRAY ARRAY[
        'crm.contacts',
        'crm.field_definitions',
        'crm.contact_field_values',
        'crm.opportunities',
        'crm.crm_changes',
        'conversation.conversations',
        'conversation.messages',
        'agent_runtime.agent_runs',
        'agent_runtime.agent_run_events',
        'agent_runtime.model_invocations',
        'tool_runtime.tool_executions',
        'memory.memory_records',
        'memory.memory_evidence',
        'memory.conversation_summaries',
        'memory.memory_candidates',
        'knowledge.knowledge_bases',
        'knowledge.agent_knowledge_bases',
        'knowledge.sources',
        'knowledge.document_versions',
        'knowledge.chunks',
        'knowledge.retrieval_runs',
        'knowledge.retrieval_candidates',
        'context_engine.context_builds',
        'context_engine.context_items'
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

REVOKE ALL ON SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
FROM PUBLIC;

REVOKE ALL ON ALL TABLES IN SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
FROM PUBLIC;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
FROM PUBLIC;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
FROM PUBLIC;

REVOKE ALL ON ALL TABLES IN SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
FROM durbash_app, durbash_worker;

GRANT USAGE ON SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
TO durbash_app, durbash_worker, durbash_migrator;

-- The API can read the Phase 1 projection and append only the admission-side
-- conversation/run records. It cannot mutate CRM, memory, knowledge, tool, or
-- context state.
GRANT SELECT ON
    crm.contacts,
    crm.field_definitions,
    crm.contact_field_values,
    crm.opportunities,
    crm.crm_changes,
    conversation.conversations,
    conversation.messages,
    agent_runtime.agent_runs,
    agent_runtime.agent_run_events,
    agent_runtime.model_invocations,
    tool_runtime.tool_executions,
    memory.memory_records,
    memory.memory_evidence,
    memory.conversation_summaries,
    memory.memory_candidates,
    knowledge.knowledge_bases,
    knowledge.agent_knowledge_bases,
    knowledge.sources,
    knowledge.document_versions,
    knowledge.chunks,
    knowledge.retrieval_runs,
    knowledge.retrieval_candidates,
    context_engine.context_builds,
    context_engine.context_items
TO durbash_app;

GRANT INSERT, UPDATE ON conversation.conversations TO durbash_app;
GRANT INSERT ON conversation.messages TO durbash_app;
GRANT INSERT ON agent_runtime.agent_runs, agent_runtime.agent_run_events TO durbash_app;

-- A Phase 1 worker reattests the immutable agent/config snapshot before
-- execution. Phase 0 intentionally withheld these reads because no AgentRun
-- existed yet.
GRANT SELECT ON agent.agents, agent.agent_config_versions TO durbash_worker;

-- Agent/tool/finalization domain events are produced by the worker. Dispatch
-- remains fenced behind the existing worker-only claim lifecycle functions.
GRANT INSERT ON infra.outbox_events, infra.jobs TO durbash_worker;

GRANT SELECT ON
    crm.contacts,
    crm.field_definitions,
    crm.contact_field_values,
    crm.opportunities,
    crm.crm_changes,
    conversation.conversations,
    conversation.messages,
    agent_runtime.agent_runs,
    agent_runtime.agent_run_events,
    agent_runtime.model_invocations,
    tool_runtime.tool_executions,
    memory.memory_records,
    memory.memory_evidence,
    memory.conversation_summaries,
    memory.memory_candidates,
    knowledge.knowledge_bases,
    knowledge.agent_knowledge_bases,
    knowledge.sources,
    knowledge.document_versions,
    knowledge.chunks,
    knowledge.retrieval_runs,
    knowledge.retrieval_candidates,
    context_engine.context_builds,
    context_engine.context_items
TO durbash_worker;

GRANT UPDATE ON crm.contacts TO durbash_worker;
GRANT INSERT, UPDATE ON crm.contact_field_values, crm.opportunities TO durbash_worker;
GRANT INSERT ON crm.crm_changes TO durbash_worker;

GRANT UPDATE ON conversation.conversations TO durbash_worker;
GRANT INSERT ON conversation.messages TO durbash_worker;

GRANT UPDATE ON agent_runtime.agent_runs TO durbash_worker;
GRANT INSERT ON agent_runtime.agent_run_events, agent_runtime.model_invocations
TO durbash_worker;

GRANT INSERT, UPDATE ON tool_runtime.tool_executions TO durbash_worker;

GRANT INSERT, UPDATE ON
    memory.memory_records,
    memory.conversation_summaries,
    memory.memory_candidates
TO durbash_worker;
GRANT INSERT ON memory.memory_evidence TO durbash_worker;

GRANT INSERT, UPDATE ON knowledge.sources, knowledge.document_versions
TO durbash_worker;
GRANT INSERT ON knowledge.chunks TO durbash_worker;
GRANT INSERT, UPDATE ON knowledge.retrieval_runs TO durbash_worker;
GRANT INSERT ON knowledge.retrieval_candidates TO durbash_worker;

GRANT INSERT, UPDATE ON context_engine.context_builds TO durbash_worker;
GRANT INSERT ON context_engine.context_items TO durbash_worker;

-- Every later object owned by durbash_owner begins closed to PUBLIC. Runtime
-- privileges must always arrive in an explicit later migration.
DO $defaults$
DECLARE
    v_schema text;
BEGIN
    FOREACH v_schema IN ARRAY ARRAY[
        'crm',
        'conversation',
        'agent_runtime',
        'tool_runtime',
        'memory',
        'knowledge',
        'context_engine'
    ]
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA %I '
            || 'REVOKE ALL ON TABLES FROM PUBLIC',
            v_schema
        );
        EXECUTE pg_catalog.format(
            'ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA %I '
            || 'REVOKE ALL ON FUNCTIONS FROM PUBLIC',
            v_schema
        );
        EXECUTE pg_catalog.format(
            'ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA %I '
            || 'REVOKE ALL ON SEQUENCES FROM PUBLIC',
            v_schema
        );
    END LOOP;
END
$defaults$;
