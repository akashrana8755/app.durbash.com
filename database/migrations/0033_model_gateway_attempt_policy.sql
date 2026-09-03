-- Migration 0033: durable model-attempt policy evidence and semantic tool-call identity.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE agent_runtime.agent_runs
ADD COLUMN provider_retry_count integer NOT NULL DEFAULT 0,
ADD COLUMN invalid_output_repair_count integer NOT NULL DEFAULT 0;

ALTER TABLE agent_runtime.agent_runs
ADD CONSTRAINT agent_runs_provider_retry_count_check
    CHECK (provider_retry_count >= 0) NOT VALID,
ADD CONSTRAINT agent_runs_invalid_output_repair_count_check
    CHECK (invalid_output_repair_count >= 0) NOT VALID;

ALTER TABLE agent_runtime.agent_runs
VALIDATE CONSTRAINT agent_runs_provider_retry_count_check;

ALTER TABLE agent_runtime.agent_runs
VALIDATE CONSTRAINT agent_runs_invalid_output_repair_count_check;

COMMENT ON COLUMN agent_runtime.agent_runs.provider_retry_count IS
    'Count of bounded provider retry attempts after the first attempt across this AgentRun.';
COMMENT ON COLUMN agent_runtime.agent_runs.invalid_output_repair_count IS
    'Count of bounded model-output contract repair attempts across this AgentRun.';

ALTER TABLE agent_runtime.model_invocations
ADD COLUMN logical_invocation_number integer,
ADD COLUMN attempt_number integer,
ADD COLUMN provider_invocation_id_hash text;

-- Before Phase 8, every persisted model invocation represented the first and
-- only attempt of one logical invocation. Preserve that meaning explicitly.
UPDATE agent_runtime.model_invocations
SET logical_invocation_number = invocation_number,
    attempt_number = 1
WHERE logical_invocation_number IS NULL
   OR attempt_number IS NULL;

ALTER TABLE agent_runtime.model_invocations
ALTER COLUMN logical_invocation_number SET NOT NULL,
ALTER COLUMN attempt_number SET NOT NULL;

ALTER TABLE agent_runtime.model_invocations
ADD CONSTRAINT model_invocations_logical_invocation_positive
    CHECK (logical_invocation_number > 0) NOT VALID,
ADD CONSTRAINT model_invocations_attempt_positive
    CHECK (attempt_number > 0) NOT VALID,
ADD CONSTRAINT model_invocations_provider_invocation_hash_check
    CHECK (
        provider_invocation_id_hash IS NULL
        OR provider_invocation_id_hash ~ '^[0-9a-f]{64}$'
    ) NOT VALID,
ADD CONSTRAINT model_invocations_usage_json_size_check
    CHECK (
        pg_catalog.jsonb_typeof(usage) = 'object'
        AND pg_catalog.octet_length(usage::text) <= 8192
    ) NOT VALID,
ADD CONSTRAINT model_invocations_error_json_size_check
    CHECK (
        error IS NULL
        OR (
            pg_catalog.jsonb_typeof(error) = 'object'
            AND pg_catalog.octet_length(error::text) <= 32768
        )
    ) NOT VALID;

ALTER TABLE agent_runtime.model_invocations
VALIDATE CONSTRAINT model_invocations_logical_invocation_positive;

ALTER TABLE agent_runtime.model_invocations
VALIDATE CONSTRAINT model_invocations_attempt_positive;

ALTER TABLE agent_runtime.model_invocations
VALIDATE CONSTRAINT model_invocations_provider_invocation_hash_check;

ALTER TABLE agent_runtime.model_invocations
VALIDATE CONSTRAINT model_invocations_usage_json_size_check;

ALTER TABLE agent_runtime.model_invocations
VALIDATE CONSTRAINT model_invocations_error_json_size_check;

-- Rename the original physical-sequence uniqueness instead of replacing its
-- backing index. Resolve it by its exact key columns so this remains robust to
-- PostgreSQL's identifier truncation for the migration-0017 generated name.
DO $phase8$
DECLARE
    v_constraint_name name;
BEGIN
    SELECT candidate.conname
    INTO STRICT v_constraint_name
    FROM pg_catalog.pg_constraint AS candidate
    WHERE candidate.conrelid =
              'agent_runtime.model_invocations'::pg_catalog.regclass
      AND candidate.contype = 'u'
      AND (
          SELECT pg_catalog.array_agg(
                     attribute.attname::text
                     ORDER BY position.ordinality
                 )
          FROM pg_catalog.unnest(candidate.conkey)
              WITH ORDINALITY AS position(attnum, ordinality)
          JOIN pg_catalog.pg_attribute AS attribute
            ON attribute.attrelid = candidate.conrelid
           AND attribute.attnum = position.attnum
      ) = ARRAY[
          'workspace_id',
          'agent_run_id',
          'invocation_number'
      ]::text[];

    EXECUTE pg_catalog.format(
        'ALTER TABLE agent_runtime.model_invocations RENAME CONSTRAINT %I TO %I',
        v_constraint_name,
        'model_invocations_run_physical_unique'
    );
END
$phase8$;

ALTER TABLE agent_runtime.model_invocations
ADD CONSTRAINT model_invocations_run_logical_attempt_unique
    UNIQUE (
        workspace_id,
        agent_run_id,
        logical_invocation_number,
        attempt_number
    );

COMMENT ON COLUMN agent_runtime.model_invocations.invocation_number IS
    'Monotonic physical provider-attempt sequence within one AgentRun.';
COMMENT ON COLUMN agent_runtime.model_invocations.logical_invocation_number IS
    'Logical model call within one AgentRun; retries share this value.';
COMMENT ON COLUMN agent_runtime.model_invocations.attempt_number IS
    'One-based provider attempt within one logical model invocation.';
COMMENT ON COLUMN agent_runtime.model_invocations.provider_invocation_id_hash IS
    'Optional SHA-256 of a bounded provider request identifier; the raw provider identifier is not stored.';
COMMENT ON CONSTRAINT model_invocations_usage_json_size_check
    ON agent_runtime.model_invocations IS
    'Bounds normalized model usage metadata to an 8 KiB JSON object.';
COMMENT ON CONSTRAINT model_invocations_error_json_size_check
    ON agent_runtime.model_invocations IS
    'Bounds normalized failure metadata to a 32 KiB JSON object.';

CREATE UNIQUE INDEX tool_executions_run_semantic_call_unique
ON tool_runtime.tool_executions (
    workspace_id,
    agent_run_id,
    tool_name,
    arguments_hash
);

COMMENT ON INDEX tool_runtime.tool_executions_run_semantic_call_unique IS
    'Prevents one AgentRun from durably recording the same tool name and canonical arguments more than once.';
