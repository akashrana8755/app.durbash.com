-- Migration 0014: Phase 1 module schemas.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE SCHEMA crm AUTHORIZATION durbash_owner;
CREATE SCHEMA conversation AUTHORIZATION durbash_owner;
CREATE SCHEMA agent_runtime AUTHORIZATION durbash_owner;
CREATE SCHEMA tool_runtime AUTHORIZATION durbash_owner;
CREATE SCHEMA memory AUTHORIZATION durbash_owner;
CREATE SCHEMA knowledge AUTHORIZATION durbash_owner;
CREATE SCHEMA context_engine AUTHORIZATION durbash_owner;

REVOKE ALL ON SCHEMA
    crm,
    conversation,
    agent_runtime,
    tool_runtime,
    memory,
    knowledge,
    context_engine
FROM PUBLIC;

COMMENT ON SCHEMA crm IS 'Authoritative tenant-scoped customer and opportunity state.';
COMMENT ON SCHEMA conversation IS 'Tenant-scoped conversation and immutable message history.';
COMMENT ON SCHEMA agent_runtime IS 'Durable bounded agent execution lifecycle and model traces.';
COMMENT ON SCHEMA tool_runtime IS 'Authorized, validated, replay-safe tool execution records.';
COMMENT ON SCHEMA memory IS 'Curated tenant relationship memory and post-turn candidates.';
COMMENT ON SCHEMA knowledge IS 'Governed, versioned tenant knowledge and retrieval evidence.';
COMMENT ON SCHEMA context_engine IS 'Deterministic context packages and selection traces.';
