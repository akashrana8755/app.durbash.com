SET LOCAL ROLE durbash_owner;

ALTER TABLE loan.tool_executions
  ADD COLUMN round smallint NOT NULL DEFAULT 1 CHECK (round IN (1,2)),
  DROP CONSTRAINT tool_executions_workspace_id_admission_id_key,
  ADD CONSTRAINT tool_executions_workspace_admission_round_key
    UNIQUE (workspace_id,admission_id,round);
COMMENT ON TABLE loan.tool_executions IS '@tenant Immutable idempotent tool batch outcomes; at most two rounds per admitted message. Each round is atomic and previously applied tools cannot be reapplied in continuation.';

ALTER TABLE loan.response_turns
  ADD COLUMN continuation_context jsonb CHECK (continuation_context IS NULL OR jsonb_typeof(continuation_context)='object'),
  ADD COLUMN continuation_output jsonb CHECK (continuation_output IS NULL OR jsonb_typeof(continuation_output)='object'),
  ADD COLUMN continuation_result jsonb CHECK (continuation_result IS NULL OR jsonb_typeof(continuation_result)='object'),
  ADD COLUMN continuation_execution_id uuid,
  ADD COLUMN continuation_reason text CHECK (continuation_reason IS NULL OR length(continuation_reason) BETWEEN 1 AND 200),
  ADD CONSTRAINT response_turns_continuation_execution_distinct CHECK (continuation_execution_id IS NULL OR continuation_execution_id<>turn_id),
  ADD CONSTRAINT response_turns_continuation_output_context CHECK (continuation_output IS NULL OR (continuation_context IS NOT NULL AND continuation_execution_id IS NOT NULL)),
  ADD CONSTRAINT response_turns_continuation_result_output CHECK (continuation_result IS NULL OR continuation_output IS NOT NULL);
COMMENT ON COLUMN loan.response_turns.continuation_context IS 'Fresh post-tool context for the optional second model call; original context, proposal and tool result stay available for audit.';
COMMENT ON COLUMN loan.response_turns.continuation_execution_id IS 'Stable server-generated round-2 tool execution identity, saved before executing continuation actions.';
