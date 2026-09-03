-- Migration 0024: persist causal admission snapshots and expose a read-only
-- worker job-fence assertion for transactional handlers.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE agent_runtime.agent_runs
    ADD COLUMN input_sequence_number bigint,
    ADD COLUMN conversation_version_at_admission bigint;

-- Admission appends the input message while advancing a newly created
-- conversation from version 1 exactly once per message. The historical value
-- must therefore come from the admitted message's sequence, never from the
-- mutable current conversation row. Current state is used only to decide
-- whether a nonterminal historical run is still safe to execute.
UPDATE agent_runtime.agent_runs AS run
SET input_sequence_number = message.sequence_number,
    conversation_version_at_admission = message.sequence_number + 1
FROM conversation.messages AS message
WHERE message.workspace_id = run.workspace_id
  AND message.conversation_id = run.conversation_id
  AND message.message_id = run.input_message_id;

-- Runs whose causal admission snapshot cannot be proven are fenced and
-- terminalized before the new columns become mandatory. This covers newer
-- messages, conversation state/version changes, legacy seeded histories whose
-- version baseline did not advance with their messages, and malformed input
-- references. Terminal runs retain the message-derived value only for trace
-- inspection; workers never execute them.
LOCK TABLE agent_runtime.agent_run_events IN SHARE ROW EXCLUSIVE MODE;

WITH migration_clock AS (
    SELECT pg_catalog.clock_timestamp() AS reconciled_at
),
unsafe_nonterminal AS (
    SELECT run.workspace_id,
           run.agent_run_id,
           run.status AS prior_status,
           run.input_sequence_number,
           run.conversation_version_at_admission,
           run.created_at AS run_created_at,
           message.direction AS input_direction,
           message.sender_type AS input_sender_type,
           message.created_at AS input_created_at,
           conversation.version AS observed_conversation_version,
           conversation.last_message_sequence AS observed_last_message_sequence,
           migration_clock.reconciled_at
    FROM agent_runtime.agent_runs AS run
    JOIN conversation.messages AS message
      ON message.workspace_id = run.workspace_id
     AND message.conversation_id = run.conversation_id
     AND message.message_id = run.input_message_id
    JOIN conversation.conversations AS conversation
      ON conversation.workspace_id = run.workspace_id
     AND conversation.conversation_id = run.conversation_id
    CROSS JOIN migration_clock
    WHERE run.status NOT IN (
        'COMPLETED', 'FAILED', 'ESCALATED', 'CANCELLED', 'LIMIT_REACHED'
    )
      AND (
          message.direction <> 'INBOUND'
          OR message.sender_type NOT IN ('CUSTOMER', 'HUMAN')
          OR message.created_at > run.created_at
          OR conversation.last_message_sequence <> message.sequence_number
          OR conversation.version <> message.sequence_number + 1
      )
    FOR UPDATE OF run
),
failed_runs AS (
    UPDATE agent_runtime.agent_runs AS run
       SET status = 'FAILED',
           version = run.version + 1,
           lease_version = run.lease_version + 1,
           lease_owner = NULL,
           lease_until = NULL,
           failure_code = 'AGENT_RUN_ADMISSION_SNAPSHOT_UNSAFE',
           failure_detail = pg_catalog.jsonb_build_object(
               'reconciliationRequired', false,
               'migration', '0024',
               'reason', 'ADMISSION_SNAPSHOT_NOT_CAUSALLY_PROVABLE',
               'inputSequenceNumber', unsafe.input_sequence_number,
               'derivedAdmissionVersion',
                   unsafe.conversation_version_at_admission,
               'observedConversationVersion',
                   unsafe.observed_conversation_version,
               'observedLastMessageSequence',
                   unsafe.observed_last_message_sequence,
               'inputDirection', unsafe.input_direction,
               'inputSenderType', unsafe.input_sender_type
           ),
           completed_at = CASE
               WHEN unsafe.reconciled_at >= unsafe.run_created_at
                   THEN unsafe.reconciled_at
               ELSE unsafe.run_created_at
           END
      FROM unsafe_nonterminal AS unsafe
     WHERE run.workspace_id = unsafe.workspace_id
       AND run.agent_run_id = unsafe.agent_run_id
       AND run.status = unsafe.prior_status
    RETURNING run.workspace_id,
              run.agent_run_id,
              unsafe.prior_status,
              run.lease_version,
              unsafe.reconciled_at,
              unsafe.input_sequence_number,
              unsafe.conversation_version_at_admission,
              unsafe.observed_conversation_version,
              unsafe.observed_last_message_sequence
)
INSERT INTO agent_runtime.agent_run_events (
    workspace_id,
    agent_run_event_id,
    agent_run_id,
    event_number,
    event_type,
    from_status,
    to_status,
    lease_version,
    payload,
    occurred_at
)
SELECT failed.workspace_id,
       uuidv7(),
       failed.agent_run_id,
       COALESCE(
           (
               SELECT pg_catalog.max(event.event_number) + 1
               FROM agent_runtime.agent_run_events AS event
               WHERE event.workspace_id = failed.workspace_id
                 AND event.agent_run_id = failed.agent_run_id
           ),
           1
       ),
       'RUN_ADMISSION_SNAPSHOT_RECONCILED',
       failed.prior_status,
       'FAILED',
       failed.lease_version,
       pg_catalog.jsonb_build_object(
           'failureCode', 'AGENT_RUN_ADMISSION_SNAPSHOT_UNSAFE',
           'inputSequenceNumber', failed.input_sequence_number,
           'derivedAdmissionVersion', failed.conversation_version_at_admission,
           'observedConversationVersion', failed.observed_conversation_version,
           'observedLastMessageSequence',
               failed.observed_last_message_sequence
       ),
       failed.reconciled_at
FROM failed_runs AS failed;

ALTER TABLE agent_runtime.agent_runs
    ALTER COLUMN input_sequence_number SET NOT NULL,
    ALTER COLUMN conversation_version_at_admission SET NOT NULL,
    ADD CONSTRAINT agent_runs_input_sequence_positive
        CHECK (input_sequence_number > 0),
    ADD CONSTRAINT agent_runs_admission_version_positive
        CHECK (conversation_version_at_admission > 0);

CREATE FUNCTION infra.assert_job_lease(
    p_workspace_id uuid,
    p_job_id uuid,
    p_worker_id text,
    p_lease_version bigint
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'job fence workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid job fence';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM infra.jobs AS job
        WHERE job.workspace_id = p_workspace_id
          AND job.job_id = p_job_id
          AND job.status = 'RUNNING'
          AND job.lease_owner = p_worker_id
          AND job.lease_version = p_lease_version
          AND job.lease_until > pg_catalog.clock_timestamp()
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '40001',
            MESSAGE = 'job lease is no longer current';
    END IF;
END
$function$;

ALTER FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint)
    OWNER TO durbash_owner;
REVOKE ALL ON FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint)
    FROM PUBLIC, durbash_app;
GRANT EXECUTE ON FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint)
    TO durbash_worker;

COMMENT ON FUNCTION infra.assert_job_lease(uuid, uuid, text, bigint) IS
    'Fails unless the tenant job is RUNNING under the supplied unexpired worker fence.';
