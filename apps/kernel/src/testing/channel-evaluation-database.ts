import pg from "pg";

import type { ClaimedJob } from "@durbash/infra";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  jobId,
  principalId,
  requestId,
  traceId,
  UuidV7Generator,
  workspaceId,
} from "@durbash/shared";

import {
  twilioSmsDeliveryQueueName,
  type TwilioSmsTransport,
} from "../channel/index.js";
import type { KernelConfig } from "../config/index.js";
import type { KernelEvaluationAuthorization } from "../evaluation/evaluation-safety.js";
import { authorizedEvaluationDatabaseUrl } from "../evaluation/evaluation-safety.js";
import { Phase12TwilioSmsDeliveryJobHandler } from "../worker/twilio-sms-delivery-job-handler.js";
import { agentB, workspaceB } from "./test-environment.js";

export const PHASE_TWELVE_EVALUATION_ACCOUNT_SID =
  "AC00000000000000000000000000000002" as const;
const phaseTwelveSeededBindingId =
  "12000000-0000-7000-8000-000000000002" as const;
const phaseTwelveSeededAddressId =
  "12000000-0000-7000-8000-000000000012" as const;
const phaseTwelveSeededBusinessAddress = "+15550202002" as const;
const phaseTwelveSeededContactAddress = "+15552222002" as const;
export const PHASE_TWELVE_EVALUATION_BINDING_ID =
  "12000000-0000-7000-8000-000000000092" as const;
export const PHASE_TWELVE_EVALUATION_ADDRESS_ID =
  "12000000-0000-7000-8000-000000000093" as const;
export const PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS = "+15550202092" as const;
export const PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS = "+15552222092" as const;
const evaluationContactId = "10000000-0000-7000-8000-000000000001" as const;
const phaseTwelveSeededServicePrincipalId =
  "00000000-0000-7000-8000-000000000900" as const;
export const PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID =
  "12000000-0000-7000-8000-000000000090" as const;
export const PHASE_TWELVE_EVALUATION_AGENT_QUEUE =
  "agent-turns.phase12-evaluation" as const;
export const PHASE_TWELVE_EVALUATION_POST_TURN_QUEUE =
  "post-turn.phase12-evaluation" as const;
const evaluationApiKeySid = "SK00000000000000000000000000000002" as const;
const evaluationJobLeaseOwner = "phase12-evaluation-direct-worker" as const;
const evaluationAlternateServicePrincipalId =
  "12000000-0000-7000-8000-000000000091" as const;
export const PHASE_TWELVE_AUTHORITY_MESSAGE_ID =
  "12000000-0000-7000-8000-000000000021" as const;
export const PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID =
  "12000000-0000-7000-8000-000000000022" as const;
export const PHASE_TWELVE_AUTHORITY_ATTEMPT_ID =
  "12000000-0000-7000-8000-000000000031" as const;
export const PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID =
  "12000000-0000-7000-8000-000000000099" as const;
export const PHASE_TWELVE_AUTHORITY_JOB_ID =
  "12000000-0000-7000-8000-000000000041" as const;
export const PHASE_TWELVE_AMBIGUOUS_JOB_ID =
  "12000000-0000-7000-8000-000000000042" as const;

const messageSidPattern = /^SM[0-9a-f]{32}$/u;
const threadKeyPattern = /^twilio-sms:[0-9a-f]{64}$/u;

export interface Phase12IngressEvaluationOwner {
  readonly workspaceId: typeof workspaceB;
  readonly firstMessageSid: string;
  readonly suppressedMessageSid: string;
  readonly unknownMessageSid: string;
  readonly firstMessageText: string;
  readonly suppressedMessageText: string;
  readonly unknownMessageText: string;
  readonly unknownSourceAddress: string;
  readonly authorityMessageText: string;
  readonly ambiguousMessageText: string;
  readonly callbackMessageSid: string;
  readonly conflictCallbackMessageSid: string;
  readonly responseFirstCallbackMessageSid: string;
  readonly responseFirstSynchronousMessageSid: string;
  readonly neverSentCallbackMessageSid: string;
  readonly pendingCallbackMessageSid: string;
  readonly autonomousMessages: readonly {
    readonly messageSid: string;
    readonly text: string;
  }[];
  readonly expectedThreadKey: string;
}

export function phase12EvaluationDeliveryQueueName(): string {
  return twilioSmsDeliveryQueueName({
    accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
    apiKeySid: evaluationApiKeySid,
    servicePrincipalId: PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
  });
}

export interface Phase12DeliveryJobFixture {
  readonly jobId: string;
  readonly messageId: string;
  readonly deliveryAttemptId: string;
  readonly partitionKey: string;
  readonly queueName: string;
  readonly leaseOwner: string;
  readonly leaseVersion: number;
  readonly leaseUntil: Date;
}

export interface Phase12OutboundFixture {
  readonly authority: Phase12DeliveryJobFixture;
  readonly ambiguous: Phase12DeliveryJobFixture;
}

export interface Phase12OutboundSnapshot {
  readonly authorityMessageStatus: string;
  readonly authorityAttemptStatus: string;
  readonly authorityFailureCode: string;
  readonly authorityRetryable: boolean;
  readonly authorityEventTypes: readonly string[];
  readonly authorityAuditCount: number;
  readonly authorityOutboxCount: number;
  readonly ambiguousMessageStatus: string;
  readonly ambiguousAttemptStatus: string;
  readonly ambiguousFailureCode: string;
  readonly ambiguousRetryable: boolean;
  readonly ambiguousProviderMessageAttached: boolean;
  readonly ambiguousEventTypes: readonly string[];
  readonly ambiguousAuditCount: number;
  readonly ambiguousOutboxCount: number;
  readonly callbackReceiptCount: number;
  readonly callbackAppliedCount: number;
  readonly callbackIgnoredCount: number;
  readonly callbackBoundToAttempt: boolean;
  readonly callbackPayloadFingerprintsNormalized: boolean;
  readonly bindingStatus: string;
}

export interface Phase12TurnWorkSnapshot {
  readonly providerEventId: string;
  readonly inputMessageId: string;
  readonly conversationId: string;
  readonly agentRunId: string;
  readonly agentRunStatus: string;
  readonly agentRunFailureCode: string | null;
  readonly agentJobId: string;
  readonly agentJobStatus: string;
  readonly outputMessageId: string | null;
  readonly outputMessageStatus: string | null;
  readonly deliveryJobId: string | null;
  readonly deliveryJobStatus: string | null;
  readonly deliveryJobAttemptCount: number;
  readonly deliveryJobLastErrorCode: string | null;
  readonly deliveryJobResultStatus: string | null;
  readonly deliveryJobResultReplayed: boolean | null;
  readonly deliveryAttemptIds: readonly string[];
  readonly deliveryAttemptStatuses: readonly string[];
  readonly deliveryAttemptFailureCodes: readonly string[];
  readonly deliveryAttemptRetryable: readonly boolean[];
  readonly deliveryEventTypes: readonly string[];
  readonly deliveryAuditCount: number;
  readonly deliveryOutboxCount: number;
  readonly providerMessageAttached: boolean;
}

export interface Phase12CallbackSnapshot {
  readonly finalAttemptStatus: string;
  readonly finalMessageStatus: string;
  readonly providerMessageAttached: boolean;
  readonly callbackReceiptCount: number;
  readonly callbackProcessedReceiptCount: number;
  readonly callbackIgnoredReceiptCount: number;
  readonly callbackAppliedCount: number;
  readonly callbackIgnoredCount: number;
  readonly callbackBoundToAttempt: boolean;
  readonly callbackPayloadFingerprintsNormalized: boolean;
  readonly callbackAuditCount: number;
  readonly callbackOutboxCount: number;
  readonly failureCode: string | null;
  readonly conflictingProviderMessageId: string | null;
  readonly providerResponseFingerprintNormalized: boolean;
  readonly bindingStatus: string;
}

export interface Phase12UnknownIngressSnapshot {
  readonly providerEventCount: number;
  readonly messageCount: number;
  readonly agentRunCount: number;
  readonly outboxCount: number;
  readonly auditCount: number;
  readonly processingStatus: string;
  readonly conversationLinked: boolean;
  readonly messageLinked: boolean;
  readonly normalizedReceiptOnly: boolean;
}

export interface Phase12IngressSnapshot {
  readonly providerEventCount: number;
  readonly messageCount: number;
  readonly agentRunCount: number;
  readonly agentJobCount: number;
  readonly outboxCount: number;
  readonly auditCount: number;
  readonly firstEventCount: number;
  readonly suppressedEventCount: number;
  readonly firstMessageRunCount: number;
  readonly suppressedMessageRunCount: number;
  readonly durableGraphLinked: boolean;
  readonly receiptBeforeMessage: boolean;
  readonly messageBeforeRun: boolean;
  readonly processedAfterAdmission: boolean;
  readonly normalizedReceiptOnly: boolean;
  readonly conversationId: string;
  readonly ownership: string;
  readonly automationMode: string;
}

interface ProviderEventRow {
  readonly provider_event_id: string;
  readonly provider_event_key: string;
  readonly provider_account_id: string;
  readonly channel_binding_id: string;
  readonly source_address_e164: string | null;
  readonly payload_fingerprint: string;
  readonly processing_status: string;
  readonly conversation_id: string | null;
  readonly message_id: string | null;
  readonly received_at: Date;
  readonly processed_at: Date | null;
}

interface MessageRow {
  readonly provider_event_key: string;
  readonly message_id: string;
  readonly conversation_id: string;
  readonly body_text: string;
  readonly direction: string;
  readonly sender_type: string;
  readonly channel_message_key: string | null;
  readonly provider_message_id: string | null;
  readonly created_at: Date;
}

interface RunRow {
  readonly provider_event_key: string;
  readonly agent_run_id: string;
  readonly input_message_id: string;
  readonly status: string;
  readonly initiated_by_principal_id: string | null;
  readonly agent_id: string;
  readonly created_at: Date;
}

interface ConversationRow {
  readonly conversation_id: string;
  readonly channel_thread_key: string | null;
  readonly channel_binding_id: string | null;
  readonly contact_channel_address_id: string | null;
  readonly contact_id: string;
  readonly agent_id: string;
  readonly ownership: string;
  readonly automation_mode: string;
  readonly channel_code: string;
}

function assertOwner(owner: Phase12IngressEvaluationOwner): void {
  const autonomousMessageSids = owner.autonomousMessages.map(
    (message) => message.messageSid,
  );
  const firstAutonomousMessage = owner.autonomousMessages.find(
    (message) => message.messageSid === owner.firstMessageSid,
  );
  if (
    owner.workspaceId !== workspaceB ||
    !messageSidPattern.test(owner.firstMessageSid) ||
    !messageSidPattern.test(owner.suppressedMessageSid) ||
    !messageSidPattern.test(owner.unknownMessageSid) ||
    owner.firstMessageSid === owner.suppressedMessageSid ||
    owner.firstMessageSid === owner.unknownMessageSid ||
    owner.suppressedMessageSid === owner.unknownMessageSid ||
    owner.firstMessageText.length === 0 ||
    owner.suppressedMessageText.length === 0 ||
    owner.unknownMessageText.length === 0 ||
    owner.authorityMessageText.length === 0 ||
    owner.ambiguousMessageText.length === 0 ||
    !/^\+[1-9][0-9]{7,14}$/u.test(owner.unknownSourceAddress) ||
    owner.unknownSourceAddress === PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS ||
    owner.autonomousMessages.length < 6 ||
    owner.autonomousMessages.length > 20 ||
    new Set(autonomousMessageSids).size !== autonomousMessageSids.length ||
    owner.autonomousMessages.some(
      (message) =>
        !messageSidPattern.test(message.messageSid) ||
        message.text.length === 0,
    ) ||
    firstAutonomousMessage?.text !== owner.firstMessageText ||
    autonomousMessageSids.includes(owner.suppressedMessageSid) ||
    autonomousMessageSids.includes(owner.unknownMessageSid) ||
    !messageSidPattern.test(owner.callbackMessageSid) ||
    !messageSidPattern.test(owner.conflictCallbackMessageSid) ||
    new Set([
      owner.callbackMessageSid,
      owner.conflictCallbackMessageSid,
      owner.responseFirstCallbackMessageSid,
      owner.responseFirstSynchronousMessageSid,
      owner.neverSentCallbackMessageSid,
      owner.pendingCallbackMessageSid,
    ]).size !== 6 ||
    !messageSidPattern.test(owner.responseFirstCallbackMessageSid) ||
    !messageSidPattern.test(owner.responseFirstSynchronousMessageSid) ||
    !messageSidPattern.test(owner.neverSentCallbackMessageSid) ||
    !messageSidPattern.test(owner.pendingCallbackMessageSid) ||
    [
      owner.firstMessageSid,
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
      ...autonomousMessageSids,
    ].includes(owner.callbackMessageSid) ||
    [
      owner.firstMessageSid,
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
      ...autonomousMessageSids,
    ].includes(owner.conflictCallbackMessageSid) ||
    [
      owner.firstMessageSid,
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
      ...autonomousMessageSids,
    ].includes(owner.responseFirstCallbackMessageSid) ||
    [
      owner.firstMessageSid,
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
      ...autonomousMessageSids,
    ].includes(owner.responseFirstSynchronousMessageSid) ||
    [
      owner.firstMessageSid,
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
      ...autonomousMessageSids,
    ].includes(owner.neverSentCallbackMessageSid) ||
    [
      owner.firstMessageSid,
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
      ...autonomousMessageSids,
    ].includes(owner.pendingCallbackMessageSid) ||
    !threadKeyPattern.test(owner.expectedThreadKey)
  ) {
    throw new Error("Phase 12 evaluation owner is invalid");
  }
}

async function withEvaluationOwner<T>(
  authorization: KernelEvaluationAuthorization,
  operation: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: authorizedEvaluationDatabaseUrl(authorization),
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    lock_timeout: 2_000,
    application_name: "durbash-phase12-channel-evaluation-admin",
  });
  let connected = false;
  let transactionStarted = false;
  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN");
    transactionStarted = true;
    const session = await client.query<{
      current_database: string;
      current_user: string;
    }>(
      "SELECT pg_catalog.current_database() AS current_database, current_user AS current_user",
    );
    if (
      session.rows[0]?.current_database !== "durbash" ||
      session.rows[0]?.current_user !== "durbash_migrator"
    ) {
      throw new Error("Phase 12 evaluation database is invalid");
    }
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await operation(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (connected) await client.end();
  }
}

export async function assertPhase12IngressEvaluationFixture(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const fixture = await client.query<{ fixture_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS fixture_count
         FROM conversation.channel_bindings AS binding
         JOIN conversation.contact_channel_addresses AS address
           ON address.workspace_id = binding.workspace_id
          AND address.channel_binding_id = binding.channel_binding_id
         JOIN platform.workspaces AS workspace
           ON workspace.workspace_id = binding.workspace_id
         JOIN iam.principals AS principal
           ON principal.principal_id = binding.service_principal_id
         JOIN iam.workspace_memberships AS membership
           ON membership.workspace_id = binding.workspace_id
          AND membership.principal_id = binding.service_principal_id
         JOIN agent.agents AS agent
           ON agent.workspace_id = binding.workspace_id
          AND agent.agent_id = binding.agent_id
         JOIN agent.agent_config_versions AS config
           ON config.workspace_id = agent.workspace_id
          AND config.agent_id = agent.agent_id
          AND config.agent_config_version_id = agent.active_config_version_id
        WHERE binding.workspace_id = $1::uuid
          AND binding.channel_binding_id = $2::uuid
          AND binding.provider_code = 'TWILIO'
          AND binding.provider_account_id = $3
          AND binding.business_address = $4
          AND binding.credential_reference = $10
          AND binding.agent_id = $5::uuid
          AND binding.service_principal_id = $6::uuid
          AND binding.status = 'ACTIVE'
          AND address.contact_channel_address_id = $7::uuid
          AND address.contact_id = $8::uuid
          AND address.address = $9
          AND address.status = 'ACTIVE'
          AND address.consent_status = 'OPTED_IN'
          AND workspace.status = 'ACTIVE'
          AND workspace.settings ->> 'environment' = 'evaluation'
          AND principal.principal_type = 'SERVICE'
          AND principal.status = 'ACTIVE'
          AND membership.role = 'SERVICE'
          AND membership.status = 'ACTIVE'
          AND membership.permissions @> ARRAY[
              'agent:execute',
              'job:execute'
          ]::text[]
          AND agent.status = 'ACTIVE'
          AND config.lifecycle_status = 'PUBLISHED'
          AND config.model_provider = 'fake'
          AND config.model_name = 'scripted-phase1'`,
      [
        workspaceB,
        phaseTwelveSeededBindingId,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        phaseTwelveSeededBusinessAddress,
        agentB,
        phaseTwelveSeededServicePrincipalId,
        phaseTwelveSeededAddressId,
        evaluationContactId,
        phaseTwelveSeededContactAddress,
        evaluationApiKeySid,
      ],
    );
    if (fixture.rows[0]?.fixture_count !== 1) {
      throw new Error("Phase 12 evaluation fixture is invalid");
    }

    const residue = await client.query<{ residue_count: number }>(
      `SELECT (
          (SELECT pg_catalog.count(*)
             FROM conversation.conversations
            WHERE workspace_id = $1::uuid
              AND channel_code = 'SMS'
              AND channel_binding_id = $2::uuid
              AND contact_channel_address_id = $3::uuid
              AND channel_thread_key = $4)
          +
          (SELECT pg_catalog.count(*)
             FROM conversation.provider_events
            WHERE workspace_id = $1::uuid
              AND provider_code = 'TWILIO'
              AND provider_account_id = $5
              AND (
                provider_event_key = ANY($6::text[])
                OR provider_event_key LIKE ANY($7::text[])
              ))
          +
          (SELECT pg_catalog.count(*)
             FROM conversation.channel_bindings
            WHERE workspace_id = $1::uuid
              AND channel_binding_id = $2::uuid)
          +
          (SELECT pg_catalog.count(*)
             FROM conversation.contact_channel_addresses
            WHERE workspace_id = $1::uuid
              AND contact_channel_address_id = $3::uuid)
          +
          (SELECT pg_catalog.count(*)
             FROM iam.principals
            WHERE principal_id = ANY($8::uuid[]))
          +
          (SELECT pg_catalog.count(*)
             FROM iam.workspace_memberships
            WHERE workspace_id = $1::uuid
              AND principal_id = ANY($8::uuid[]))
          +
          (SELECT pg_catalog.count(*)
             FROM infra.jobs
            WHERE workspace_id = $1::uuid
              AND queue_name IN ($9, $10))
        )::integer AS residue_count`,
      [
        workspaceB,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        owner.expectedThreadKey,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        [
          ...owner.autonomousMessages.map((message) => message.messageSid),
          owner.suppressedMessageSid,
          owner.unknownMessageSid,
        ],
        [
          `${owner.callbackMessageSid}:%`,
          `${owner.conflictCallbackMessageSid}:%`,
          `${owner.responseFirstCallbackMessageSid}:%`,
          `${owner.responseFirstSynchronousMessageSid}:%`,
          `${owner.neverSentCallbackMessageSid}:%`,
          `${owner.pendingCallbackMessageSid}:%`,
        ],
        [
          PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
          evaluationAlternateServicePrincipalId,
        ],
        PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
        PHASE_TWELVE_EVALUATION_POST_TURN_QUEUE,
      ],
    );
    if (residue.rows[0]?.residue_count !== 0) {
      throw new Error("Phase 12 evaluation fixture contains durable residue");
    }
  });
}

export async function preparePhase12EvaluationServiceIdentity(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const principal = await client.query(
      `INSERT INTO iam.principals (
          principal_id,
          principal_type,
          identity_provider,
          external_subject,
          display_name,
          status,
          metadata
        ) VALUES (
          $1::uuid,
          'SERVICE',
          'evaluation',
          'phase12-channel-service',
          'Phase 12 channel evaluation service',
          'ACTIVE',
          '{"fixture":"phase12-channel-evaluation"}'::jsonb
        )`,
      [PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    if (principal.rowCount !== 1) {
      throw new Error(
        "Phase 12 evaluation service principal was not created exactly",
      );
    }

    const membership = await client.query(
      `INSERT INTO iam.workspace_memberships (
          workspace_id,
          principal_id,
          role,
          permissions,
          permissions_version,
          status,
          invited_by_principal_id
        )
        SELECT workspace_id,
               $2::uuid,
               role,
               permissions,
               permissions_version,
               status,
               invited_by_principal_id
          FROM iam.workspace_memberships
         WHERE workspace_id = $1::uuid
           AND principal_id = $3::uuid
           AND role = 'SERVICE'
           AND status = 'ACTIVE'
           AND permissions @> ARRAY[
               'agent:execute',
               'job:execute'
           ]::text[]`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        phaseTwelveSeededServicePrincipalId,
      ],
    );
    if (membership.rowCount !== 1) {
      throw new Error(
        "Phase 12 evaluation service membership was not created exactly",
      );
    }

    const binding = await client.query(
      `INSERT INTO conversation.channel_bindings (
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
          created_by_principal_id
        ) VALUES (
          $1::uuid,
          $2::uuid,
          'SMS',
          'TWILIO',
          $3,
          $4,
          $5,
          $6::uuid,
          $7::uuid,
          'ACTIVE',
          $7::uuid
        )`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
        evaluationApiKeySid,
        agentB,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
      ],
    );
    if (binding.rowCount !== 1) {
      throw new Error("Phase 12 evaluation binding was not created exactly");
    }

    const address = await client.query(
      `INSERT INTO conversation.contact_channel_addresses (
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
          created_by_principal_id
        ) VALUES (
          $1::uuid,
          $2::uuid,
          $3::uuid,
          'SMS',
          $4::uuid,
          $5,
          'ACTIVE',
          'OPTED_IN',
          'EVALUATION_FIXTURE',
          pg_catalog.clock_timestamp(),
          $6::uuid
        )`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        evaluationContactId,
        PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
      ],
    );
    if (address.rowCount !== 1) {
      throw new Error(
        "Phase 12 evaluation contact address was not created exactly",
      );
    }
  });
}

export async function inspectPhase12UnknownIngressState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<Phase12UnknownIngressSnapshot> {
  assertOwner(owner);
  return await withEvaluationOwner(authorization, async (client) => {
    const event = await client.query<ProviderEventRow>(
      `SELECT provider_event_id::text,
              provider_event_key,
              provider_account_id,
              channel_binding_id::text,
              source_address_e164,
              payload_fingerprint,
              processing_status,
              conversation_id::text,
              message_id::text,
              received_at,
              processed_at
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND provider_code = 'TWILIO'
          AND provider_account_id = $2
          AND provider_event_key = $3`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        owner.unknownMessageSid,
      ],
    );
    const eventIds = event.rows.map((row) => row.provider_event_id);
    const messages = await client.query<{ message_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS message_count
         FROM conversation.messages AS message
         JOIN conversation.provider_events AS event
           ON event.workspace_id = message.workspace_id
          AND event.conversation_id = message.conversation_id
          AND event.message_id = message.message_id
        WHERE event.workspace_id = $1::uuid
          AND event.provider_event_id = ANY($2::uuid[])`,
      [owner.workspaceId, eventIds],
    );
    const runs = await client.query<{ run_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS run_count
         FROM agent_runtime.agent_runs AS run
         JOIN conversation.provider_events AS event
           ON event.workspace_id = run.workspace_id
          AND event.message_id = run.input_message_id
        WHERE event.workspace_id = $1::uuid
          AND event.provider_event_id = ANY($2::uuid[])`,
      [owner.workspaceId, eventIds],
    );
    const outbox = await client.query<{ outbox_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS outbox_count
         FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_type = 'channel.sms.inbound_ignored'
          AND payload ->> 'providerEventId' = ANY($2::text[])`,
      [owner.workspaceId, eventIds],
    );
    const audits = await client.query<{ audit_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS audit_count
         FROM audit.audit_events
        WHERE workspace_id = $1::uuid
          AND action = 'channel.sms.inbound_ignored'
          AND after_state ->> 'providerEventId' = ANY($2::text[])`,
      [owner.workspaceId, eventIds],
    );
    const row = event.rows[0];
    return {
      providerEventCount: event.rows.length,
      messageCount: messages.rows[0]?.message_count ?? 0,
      agentRunCount: runs.rows[0]?.run_count ?? 0,
      outboxCount: outbox.rows[0]?.outbox_count ?? 0,
      auditCount: audits.rows[0]?.audit_count ?? 0,
      processingStatus: row?.processing_status ?? "MISSING",
      conversationLinked: row !== undefined && row.conversation_id !== null,
      messageLinked: row !== undefined && row.message_id !== null,
      normalizedReceiptOnly:
        row !== undefined &&
        row.provider_account_id === PHASE_TWELVE_EVALUATION_ACCOUNT_SID &&
        row.channel_binding_id === PHASE_TWELVE_EVALUATION_BINDING_ID &&
        row.provider_event_key === owner.unknownMessageSid &&
        row.source_address_e164 === owner.unknownSourceAddress &&
        /^[0-9a-f]{64}$/u.test(row.payload_fingerprint) &&
        row.processing_status === "IGNORED" &&
        row.processed_at !== null,
    };
  });
}

export async function countPhase12ProviderEvents(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  messageSids: readonly string[],
): Promise<number> {
  assertOwner(owner);
  if (
    messageSids.length === 0 ||
    !messageSids.every((value) => messageSidPattern.test(value))
  ) {
    throw new Error("Phase 12 provider event query is invalid");
  }
  return await withEvaluationOwner(authorization, async (client) => {
    const result = await client.query<{ event_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS event_count
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND provider_code = 'TWILIO'
          AND provider_account_id = $2
          AND provider_event_key = ANY($3::text[])`,
      [owner.workspaceId, PHASE_TWELVE_EVALUATION_ACCOUNT_SID, messageSids],
    );
    return result.rows[0]?.event_count ?? 0;
  });
}

export async function setPhase12ConversationHumanOff(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  conversationId: string,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const updated = await client.query(
      `UPDATE conversation.conversations
          SET ownership = 'HUMAN',
              automation_mode = 'OFF',
              version = version + 1
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid
          AND channel_code = 'SMS'
          AND channel_binding_id = $3::uuid
          AND contact_channel_address_id = $4::uuid
          AND channel_thread_key = $5
          AND ownership = 'AI'
          AND automation_mode = 'AUTOPILOT'`,
      [
        owner.workspaceId,
        conversationId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        owner.expectedThreadKey,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new Error("Phase 12 takeover transition was not exact");
    }
  });
}

function requireAutonomousMessage(
  owner: Phase12IngressEvaluationOwner,
  messageSid: string,
): { readonly messageSid: string; readonly text: string } {
  const message = owner.autonomousMessages.find(
    (candidate) => candidate.messageSid === messageSid,
  );
  if (message === undefined) {
    throw new Error("Phase 12 autonomous message identity is invalid");
  }
  return message;
}

export async function inspectPhase12TurnWorkState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  messageSid: string,
): Promise<Phase12TurnWorkSnapshot> {
  assertOwner(owner);
  const expectedMessage = requireAutonomousMessage(owner, messageSid);
  return await withEvaluationOwner(authorization, async (client) => {
    const admission = await client.query<{
      provider_event_id: string;
      input_message_id: string;
      conversation_id: string;
      body_text: string;
      agent_run_id: string;
      agent_run_status: string;
      agent_run_failure_code: string | null;
      initiated_by_principal_id: string | null;
      agent_job_id: string;
      agent_job_status: string;
    }>(
      `SELECT event.provider_event_id::text,
              message.message_id::text AS input_message_id,
              message.conversation_id::text,
              message.body_text,
              run.agent_run_id::text,
              run.status AS agent_run_status,
              run.failure_code AS agent_run_failure_code,
              run.initiated_by_principal_id::text,
              job.job_id::text AS agent_job_id,
              job.status AS agent_job_status
         FROM conversation.provider_events AS event
         JOIN conversation.messages AS message
           ON message.workspace_id = event.workspace_id
          AND message.conversation_id = event.conversation_id
          AND message.message_id = event.message_id
         JOIN agent_runtime.agent_runs AS run
           ON run.workspace_id = message.workspace_id
          AND run.input_message_id = message.message_id
         JOIN infra.jobs AS job
           ON job.workspace_id = run.workspace_id
          AND job.queue_name = $5
          AND job.job_type = 'conversation.turn.execute'
          AND job.payload ->> 'agentRunId' = run.agent_run_id::text
        WHERE event.workspace_id = $1::uuid
          AND event.provider_code = 'TWILIO'
          AND event.provider_account_id = $2
          AND event.channel_binding_id = $3::uuid
          AND event.event_kind = 'INBOUND_MESSAGE'
          AND event.provider_event_key = $4
          AND event.processing_status = 'PROCESSED'`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        messageSid,
        PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
      ],
    );
    const admitted = admission.rows[0];
    if (
      admission.rows.length !== 1 ||
      admitted === undefined ||
      admitted.body_text !== expectedMessage.text ||
      admitted.initiated_by_principal_id !==
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID
    ) {
      throw new Error("Phase 12 autonomous admission ownership is invalid");
    }

    const outputs = await client.query<{
      output_message_id: string;
      delivery_status: string | null;
      provider_message_id: string | null;
    }>(
      `SELECT message_id::text AS output_message_id,
              delivery_status,
              provider_message_id
         FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid
          AND direction = 'OUTBOUND'
          AND sender_type = 'AGENT'
          AND producer_agent_run_id = $3::uuid`,
      [owner.workspaceId, admitted.conversation_id, admitted.agent_run_id],
    );
    if (outputs.rows.length > 1) {
      throw new Error("Phase 12 AgentRun produced multiple outbound messages");
    }
    const output = outputs.rows[0];
    const attempts =
      output === undefined
        ? {
            rows: [] as Array<{
              delivery_attempt_id: string;
              status: string;
              error_code: string | null;
              retryable: boolean;
              provider_message_id: string | null;
            }>,
          }
        : await client.query<{
            delivery_attempt_id: string;
            status: string;
            error_code: string | null;
            retryable: boolean;
            provider_message_id: string | null;
          }>(
            `SELECT delivery_attempt_id::text,
                    status,
                    error_code,
                    retryable,
                    provider_message_id
               FROM conversation.delivery_attempts
              WHERE workspace_id = $1::uuid
                AND conversation_id = $2::uuid
                AND message_id = $3::uuid
                AND channel_binding_id = $4::uuid
              ORDER BY attempt_number`,
            [
              owner.workspaceId,
              admitted.conversation_id,
              output.output_message_id,
              PHASE_TWELVE_EVALUATION_BINDING_ID,
            ],
          );
    const attemptIds = attempts.rows.map(
      (attempt) => attempt.delivery_attempt_id,
    );
    const deliveryEvents = await client.query<{
      event_type: string;
    }>(
      `SELECT event_type
         FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = ANY($2::uuid[])
        ORDER BY delivery_attempt_id, event_number`,
      [owner.workspaceId, attemptIds],
    );
    const deliveryJobs =
      output === undefined
        ? {
            rows: [] as Array<{
              job_id: string;
              status: string;
              attempt_count: number;
              result: Record<string, unknown> | null;
              last_error: Record<string, unknown> | null;
            }>,
          }
        : await client.query<{
            job_id: string;
            status: string;
            attempt_count: number;
            result: Record<string, unknown> | null;
            last_error: Record<string, unknown> | null;
          }>(
            `SELECT job_id::text,
                    status,
                    attempt_count,
                    result,
                    last_error
               FROM infra.jobs
              WHERE workspace_id = $1::uuid
                AND queue_name = $2
                AND partition_key = $3
                AND job_type = 'conversation.sms.deliver'
                AND payload_version = 1
                AND payload = pg_catalog.jsonb_build_object(
                  'messageId', $4::text
                )`,
            [
              owner.workspaceId,
              phase12EvaluationDeliveryQueueName(),
              admitted.conversation_id,
              output.output_message_id,
            ],
          );
    if (deliveryJobs.rows.length > 1) {
      throw new Error("Phase 12 output produced multiple delivery jobs");
    }
    const deliveryJob = deliveryJobs.rows[0];
    const evidence =
      output === undefined
        ? { audit_count: 0, outbox_count: 0 }
        : ((
            await client.query<{
              audit_count: number;
              outbox_count: number;
            }>(
              `SELECT
                (SELECT pg_catalog.count(*)::integer
                   FROM audit.audit_events
                  WHERE workspace_id = $1::uuid
                    AND target_id = $2
                    AND action LIKE 'conversation.message.%') AS audit_count,
                (SELECT pg_catalog.count(*)::integer
                   FROM infra.outbox_events
                  WHERE workspace_id = $1::uuid
                    AND aggregate_id = $2
                    AND event_type LIKE 'conversation.message.%') AS outbox_count`,
              [owner.workspaceId, output.output_message_id],
            )
          ).rows[0] ?? { audit_count: 0, outbox_count: 0 });
    return {
      providerEventId: admitted.provider_event_id,
      inputMessageId: admitted.input_message_id,
      conversationId: admitted.conversation_id,
      agentRunId: admitted.agent_run_id,
      agentRunStatus: admitted.agent_run_status,
      agentRunFailureCode: admitted.agent_run_failure_code,
      agentJobId: admitted.agent_job_id,
      agentJobStatus: admitted.agent_job_status,
      outputMessageId: output?.output_message_id ?? null,
      outputMessageStatus: output?.delivery_status ?? null,
      deliveryJobId: deliveryJob?.job_id ?? null,
      deliveryJobStatus: deliveryJob?.status ?? null,
      deliveryJobAttemptCount: deliveryJob?.attempt_count ?? 0,
      deliveryJobLastErrorCode:
        typeof deliveryJob?.last_error?.["code"] === "string"
          ? deliveryJob.last_error["code"]
          : null,
      deliveryJobResultStatus:
        typeof deliveryJob?.result?.["deliveryStatus"] === "string"
          ? deliveryJob.result["deliveryStatus"]
          : null,
      deliveryJobResultReplayed:
        typeof deliveryJob?.result?.["replayed"] === "boolean"
          ? deliveryJob.result["replayed"]
          : null,
      deliveryAttemptIds: attemptIds,
      deliveryAttemptStatuses: attempts.rows.map((attempt) => attempt.status),
      deliveryAttemptFailureCodes: attempts.rows.map(
        (attempt) => attempt.error_code ?? "NONE",
      ),
      deliveryAttemptRetryable: attempts.rows.map(
        (attempt) => attempt.retryable,
      ),
      deliveryEventTypes: deliveryEvents.rows.map((event) => event.event_type),
      deliveryAuditCount: evidence.audit_count,
      deliveryOutboxCount: evidence.outbox_count,
      providerMessageAttached:
        output !== undefined &&
        output.provider_message_id !== null &&
        attempts.rows.some(
          (attempt) =>
            attempt.provider_message_id === output.provider_message_id,
        ),
    };
  });
}

export async function makePhase12DeliveryJobImmediatelyAvailable(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  snapshot: Phase12TurnWorkSnapshot,
  expectedErrorCode: string,
): Promise<void> {
  assertOwner(owner);
  if (
    snapshot.deliveryJobId === null ||
    snapshot.outputMessageId === null ||
    !/^[A-Z][A-Z0-9_]{0,127}$/u.test(expectedErrorCode)
  ) {
    throw new Error("Phase 12 retry fence is invalid");
  }
  await withEvaluationOwner(authorization, async (client) => {
    const updated = await client.query(
      `UPDATE infra.jobs
          SET available_at = pg_catalog.clock_timestamp() - interval '1 second'
        WHERE workspace_id = $1::uuid
          AND job_id = $2::uuid
          AND queue_name = $3
          AND partition_key = $4
          AND job_type = 'conversation.sms.deliver'
          AND payload = pg_catalog.jsonb_build_object('messageId', $5::text)
          AND status = 'FAILED'
          AND last_error ->> 'code' = $6
          AND lease_owner IS NULL
          AND lease_until IS NULL`,
      [
        owner.workspaceId,
        snapshot.deliveryJobId,
        phase12EvaluationDeliveryQueueName(),
        snapshot.conversationId,
        snapshot.outputMessageId,
        expectedErrorCode,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new Error("Phase 12 failed delivery job was not released exactly");
    }
  });
}

export type Phase12SendFence =
  | "AUTHORITY_MISMATCH"
  | "PRINCIPAL_REVOKED"
  | "MEMBERSHIP_SUSPENDED"
  | "JOB_PERMISSION_REMOVED"
  | "HUMAN_OFF"
  | "BINDING_DISABLED"
  | "ADDRESS_BLOCKED"
  | "CONSENT_OPTED_OUT";

export async function applyPhase12SendFence(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  conversationId: string,
  fence: Phase12SendFence,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const conversation = await client.query<{ fixture_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS fixture_count
         FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid
          AND channel_code = 'SMS'
          AND channel_binding_id = $3::uuid
          AND contact_channel_address_id = $4::uuid
          AND channel_thread_key = $5`,
      [
        owner.workspaceId,
        conversationId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        owner.expectedThreadKey,
      ],
    );
    if (conversation.rows[0]?.fixture_count !== 1) {
      throw new Error("Phase 12 send-fence conversation is invalid");
    }

    if (fence === "AUTHORITY_MISMATCH") {
      await client.query(
        `INSERT INTO iam.principals (
            principal_id,
            principal_type,
            identity_provider,
            external_subject,
            display_name,
            status,
            metadata
          ) VALUES (
            $1::uuid,
            'SERVICE',
            'evaluation',
            'phase12-alternate-channel-service',
            'Phase 12 alternate channel service',
            'ACTIVE',
            '{"fixture":"phase12-channel-evaluation"}'::jsonb
          )`,
        [evaluationAlternateServicePrincipalId],
      );
      await client.query(
        `INSERT INTO iam.workspace_memberships (
            workspace_id,
            principal_id,
            role,
            permissions,
            permissions_version,
            status
          ) VALUES (
            $1::uuid,
            $2::uuid,
            'SERVICE',
            ARRAY['job:execute']::text[],
            1,
            'ACTIVE'
          )`,
        [owner.workspaceId, evaluationAlternateServicePrincipalId],
      );
      const updated = await client.query(
        `UPDATE conversation.channel_bindings
            SET service_principal_id = $6::uuid
          WHERE workspace_id = $1::uuid
            AND channel_binding_id = $2::uuid
            AND provider_account_id = $3
            AND business_address = $4
            AND service_principal_id = $5::uuid
            AND status = 'ACTIVE'`,
        [
          owner.workspaceId,
          PHASE_TWELVE_EVALUATION_BINDING_ID,
          PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
          PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
          PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
          evaluationAlternateServicePrincipalId,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new Error("Phase 12 authority fence was not applied exactly");
      }
      return;
    }

    if (fence === "PRINCIPAL_REVOKED") {
      const updated = await client.query(
        `UPDATE iam.principals
            SET status = 'REVOKED'
          WHERE principal_id = $1::uuid
            AND principal_type = 'SERVICE'
            AND identity_provider = 'evaluation'
            AND external_subject = 'phase12-channel-service'
            AND display_name = 'Phase 12 channel evaluation service'
            AND status = 'ACTIVE'
            AND metadata =
                '{"fixture":"phase12-channel-evaluation"}'::jsonb`,
        [PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
      );
      if (updated.rowCount !== 1) {
        throw new Error(
          "Phase 12 principal-revocation fence was not applied exactly",
        );
      }
      return;
    }

    if (fence === "MEMBERSHIP_SUSPENDED") {
      const updated = await client.query(
        `UPDATE iam.workspace_memberships
            SET status = 'SUSPENDED',
                permissions_version = permissions_version + 1
          WHERE workspace_id = $1::uuid
            AND principal_id = $2::uuid
            AND role = 'SERVICE'
            AND status = 'ACTIVE'
            AND permissions @> ARRAY['job:execute']::text[]`,
        [owner.workspaceId, PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
      );
      if (updated.rowCount !== 1) {
        throw new Error(
          "Phase 12 membership-suspension fence was not applied exactly",
        );
      }
      return;
    }

    if (fence === "JOB_PERMISSION_REMOVED") {
      const updated = await client.query(
        `UPDATE iam.workspace_memberships
            SET permissions = pg_catalog.array_remove(permissions, 'job:execute'),
                permissions_version = permissions_version + 1
          WHERE workspace_id = $1::uuid
            AND principal_id = $2::uuid
            AND role = 'SERVICE'
            AND status = 'ACTIVE'
            AND permissions @> ARRAY['job:execute']::text[]`,
        [owner.workspaceId, PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
      );
      if (updated.rowCount !== 1) {
        throw new Error(
          "Phase 12 job-permission fence was not applied exactly",
        );
      }
      return;
    }

    if (fence === "HUMAN_OFF") {
      const updated = await client.query(
        `UPDATE conversation.conversations
            SET ownership = 'HUMAN',
                automation_mode = 'OFF',
                version = version + 1
          WHERE workspace_id = $1::uuid
            AND conversation_id = $2::uuid
            AND ownership = 'AI'
            AND automation_mode = 'AUTOPILOT'`,
        [owner.workspaceId, conversationId],
      );
      if (updated.rowCount !== 1) {
        throw new Error("Phase 12 ownership fence was not applied exactly");
      }
      return;
    }

    if (fence === "BINDING_DISABLED") {
      const updated = await client.query(
        `UPDATE conversation.channel_bindings
            SET status = 'DISABLED'
          WHERE workspace_id = $1::uuid
            AND channel_binding_id = $2::uuid
            AND service_principal_id = $3::uuid
            AND status = 'ACTIVE'`,
        [
          owner.workspaceId,
          PHASE_TWELVE_EVALUATION_BINDING_ID,
          PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new Error("Phase 12 binding fence was not applied exactly");
      }
      return;
    }

    if (fence === "ADDRESS_BLOCKED") {
      const updated = await client.query(
        `UPDATE conversation.contact_channel_addresses
            SET status = 'BLOCKED'
          WHERE workspace_id = $1::uuid
            AND contact_channel_address_id = $2::uuid
            AND channel_binding_id = $3::uuid
            AND address = $4
            AND status = 'ACTIVE'`,
        [
          owner.workspaceId,
          PHASE_TWELVE_EVALUATION_ADDRESS_ID,
          PHASE_TWELVE_EVALUATION_BINDING_ID,
          PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new Error("Phase 12 address fence was not applied exactly");
      }
      return;
    }

    const updated = await client.query(
      `UPDATE conversation.contact_channel_addresses
          SET consent_status = 'OPTED_OUT',
              opted_out_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND contact_channel_address_id = $2::uuid
          AND channel_binding_id = $3::uuid
          AND address = $4
          AND status = 'ACTIVE'
          AND consent_status = 'OPTED_IN'
          AND consent_source IS NOT NULL
          AND consent_recorded_at IS NOT NULL
          AND opted_out_at IS NULL`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new Error("Phase 12 consent fence was not applied exactly");
    }
  });
}

export async function restorePhase12EvaluationMutableFixture(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  conversationId?: string,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const principal = await client.query<{
      principal_type: string;
      identity_provider: string;
      external_subject: string;
      display_name: string;
      status: string;
      metadata: unknown;
    }>(
      `SELECT principal_type,
              identity_provider,
              external_subject,
              display_name,
              status,
              metadata
         FROM iam.principals
        WHERE principal_id = $1::uuid
        FOR UPDATE`,
      [PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    const principalRow = principal.rows[0];
    if (
      principal.rows.length !== 1 ||
      principalRow === undefined ||
      principalRow.principal_type !== "SERVICE" ||
      principalRow.identity_provider !== "evaluation" ||
      principalRow.external_subject !== "phase12-channel-service" ||
      principalRow.display_name !== "Phase 12 channel evaluation service" ||
      !["ACTIVE", "REVOKED"].includes(principalRow.status) ||
      JSON.stringify(principalRow.metadata) !==
        JSON.stringify({ fixture: "phase12-channel-evaluation" })
    ) {
      throw new Error(
        "Phase 12 mutable service principal ownership is invalid",
      );
    }
    const membership = await client.query<{
      role: string;
      permissions: string[];
      status: string;
    }>(
      `SELECT role, permissions, status
         FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid
        FOR UPDATE`,
      [owner.workspaceId, PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    const membershipRow = membership.rows[0];
    if (
      membership.rows.length !== 1 ||
      membershipRow === undefined ||
      membershipRow.role !== "SERVICE" ||
      !["ACTIVE", "SUSPENDED"].includes(membershipRow.status) ||
      !membershipRow.permissions.every(
        (permission) =>
          typeof permission === "string" && permission.trim().length > 0,
      )
    ) {
      throw new Error(
        "Phase 12 mutable service membership ownership is invalid",
      );
    }
    await client.query(
      `UPDATE iam.principals
          SET status = 'ACTIVE'
        WHERE principal_id = $1::uuid`,
      [PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    await client.query(
      `UPDATE iam.workspace_memberships AS membership
          SET status = 'ACTIVE',
              permissions = ARRAY(
                  SELECT DISTINCT permission
                    FROM pg_catalog.unnest(
                        membership.permissions || ARRAY['job:execute']::text[]
                    ) AS permission
                   ORDER BY permission
              ),
              permissions_version = permissions_version + CASE
                WHEN status <> 'ACTIVE'
                  OR NOT permissions @> ARRAY['job:execute']::text[]
                  THEN 1
                ELSE 0
              END
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid`,
      [owner.workspaceId, PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    const binding = await client.query<{
      service_principal_id: string;
      status: string;
    }>(
      `SELECT service_principal_id::text, status
         FROM conversation.channel_bindings
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_account_id = $3
          AND business_address = $4
          AND credential_reference = $5
          AND agent_id = $6::uuid
        FOR UPDATE`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
        evaluationApiKeySid,
        agentB,
      ],
    );
    const bindingRow = binding.rows[0];
    if (
      binding.rows.length !== 1 ||
      bindingRow === undefined ||
      !(<readonly string[]>[
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        evaluationAlternateServicePrincipalId,
      ]).includes(bindingRow.service_principal_id) ||
      !["ACTIVE", "DISABLED"].includes(bindingRow.status)
    ) {
      throw new Error("Phase 12 mutable binding ownership is invalid");
    }
    await client.query(
      `UPDATE conversation.channel_bindings
          SET service_principal_id = $3::uuid,
              status = 'ACTIVE'
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
      ],
    );
    await client.query(
      `UPDATE conversation.contact_channel_addresses
          SET status = 'ACTIVE',
              consent_status = 'OPTED_IN',
              opted_out_at = NULL
        WHERE workspace_id = $1::uuid
          AND contact_channel_address_id = $2::uuid
          AND channel_binding_id = $3::uuid
          AND address = $4
          AND consent_source IS NOT NULL
          AND consent_recorded_at IS NOT NULL`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
      ],
    );
    if (conversationId !== undefined) {
      await client.query(
        `UPDATE conversation.conversations
            SET ownership = 'AI',
                automation_mode = 'AUTOPILOT',
                version = version + CASE
                  WHEN ownership <> 'AI' OR automation_mode <> 'AUTOPILOT'
                    THEN 1
                  ELSE 0
                END
          WHERE workspace_id = $1::uuid
            AND conversation_id = $2::uuid
            AND channel_code = 'SMS'
            AND channel_binding_id = $3::uuid
            AND contact_channel_address_id = $4::uuid
            AND channel_thread_key = $5`,
        [
          owner.workspaceId,
          conversationId,
          PHASE_TWELVE_EVALUATION_BINDING_ID,
          PHASE_TWELVE_EVALUATION_ADDRESS_ID,
          owner.expectedThreadKey,
        ],
      );
    }
    await client.query(
      `DELETE FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid`,
      [owner.workspaceId, evaluationAlternateServicePrincipalId],
    );
    await client.query(
      `DELETE FROM iam.principals
        WHERE principal_id = $1::uuid
          AND identity_provider = 'evaluation'
          AND external_subject = 'phase12-alternate-channel-service'
          AND metadata = '{"fixture":"phase12-channel-evaluation"}'::jsonb`,
      [evaluationAlternateServicePrincipalId],
    );
  });
}

export async function seedPhase12OutboundEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  conversationId: string,
): Promise<Phase12OutboundFixture> {
  assertOwner(owner);
  return await withEvaluationOwner(authorization, async (client) => {
    const conversation = await client.query<{
      last_message_sequence: string | number;
      version: string | number;
    }>(
      `SELECT last_message_sequence, version
         FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid
          AND channel_code = 'SMS'
          AND channel_binding_id = $3::uuid
          AND contact_channel_address_id = $4::uuid
          AND channel_thread_key = $5
          AND agent_id = $6::uuid
          AND ownership = 'AI'
          AND automation_mode = 'AUTOPILOT'
          AND status = 'OPEN'
        FOR UPDATE`,
      [
        owner.workspaceId,
        conversationId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        owner.expectedThreadKey,
        agentB,
      ],
    );
    const row = conversation.rows[0];
    if (
      row === undefined ||
      Number(row.last_message_sequence) !== 1 ||
      !Number.isSafeInteger(Number(row.version))
    ) {
      throw new Error("Phase 12 outbound conversation fixture is invalid");
    }

    const existing = await client.query<{ residue_count: number }>(
      `SELECT (
          (SELECT pg_catalog.count(*)
             FROM conversation.messages
            WHERE workspace_id = $1::uuid
              AND message_id = ANY($2::uuid[]))
          +
          (SELECT pg_catalog.count(*)
             FROM conversation.delivery_attempts
            WHERE workspace_id = $1::uuid
              AND delivery_attempt_id = ANY($3::uuid[]))
          +
          (SELECT pg_catalog.count(*)
             FROM infra.jobs
            WHERE workspace_id = $1::uuid
              AND job_id = ANY($4::uuid[]))
        )::integer AS residue_count`,
      [
        owner.workspaceId,
        [PHASE_TWELVE_AUTHORITY_MESSAGE_ID, PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID],
        [PHASE_TWELVE_AUTHORITY_ATTEMPT_ID, PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID],
        [PHASE_TWELVE_AUTHORITY_JOB_ID, PHASE_TWELVE_AMBIGUOUS_JOB_ID],
      ],
    );
    if (existing.rows[0]?.residue_count !== 0) {
      throw new Error("Phase 12 outbound fixture contains durable residue");
    }

    const insertedMessages = await client.query(
      `INSERT INTO conversation.messages (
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
          status,
          delivery_status
        ) VALUES
        (
          $1::uuid,
          $3::uuid,
          $2::uuid,
          2,
          'OUTBOUND',
          'AGENT',
          $5::uuid,
          $6,
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb,
          'phase12-evaluation-authority-message',
          'PERSISTED',
          'PENDING'
        ),
        (
          $1::uuid,
          $4::uuid,
          $2::uuid,
          3,
          'OUTBOUND',
          'AGENT',
          $5::uuid,
          $7,
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb,
          'phase12-evaluation-ambiguous-message',
          'PERSISTED',
          'PENDING'
        )`,
      [
        owner.workspaceId,
        conversationId,
        PHASE_TWELVE_AUTHORITY_MESSAGE_ID,
        PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
        agentB,
        owner.authorityMessageText,
        owner.ambiguousMessageText,
      ],
    );
    if (insertedMessages.rowCount !== 2) {
      throw new Error("Phase 12 outbound messages were not inserted exactly");
    }
    const advanced = await client.query(
      `UPDATE conversation.conversations
          SET last_message_sequence = 3,
              version = version + 2
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid
          AND last_message_sequence = 1
          AND version = $3::bigint`,
      [owner.workspaceId, conversationId, Number(row.version)],
    );
    if (advanced.rowCount !== 1) {
      throw new Error("Phase 12 outbound conversation fence failed");
    }

    const attempts = await client.query(
      `INSERT INTO conversation.delivery_attempts (
          workspace_id,
          delivery_attempt_id,
          conversation_id,
          message_id,
          channel_binding_id,
          attempt_number,
          logical_idempotency_key,
          status
        ) VALUES
        (
          $1::uuid,
          $2::uuid,
          $7::uuid,
          $3::uuid,
          $6::uuid,
          1,
          'phase12-evaluation-authority-delivery',
          'PENDING'
        ),
        (
          $1::uuid,
          $4::uuid,
          $7::uuid,
          $5::uuid,
          $6::uuid,
          1,
          'phase12-evaluation-ambiguous-delivery',
          'PENDING'
        )`,
      [
        owner.workspaceId,
        PHASE_TWELVE_AUTHORITY_ATTEMPT_ID,
        PHASE_TWELVE_AUTHORITY_MESSAGE_ID,
        PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID,
        PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        conversationId,
      ],
    );
    if (attempts.rowCount !== 2) {
      throw new Error("Phase 12 outbound attempts were not inserted exactly");
    }
    await client.query(
      `INSERT INTO conversation.delivery_events (
          workspace_id,
          delivery_event_id,
          delivery_attempt_id,
          event_number,
          event_type,
          from_status,
          to_status
        ) VALUES
        ($1::uuid, '12000000-0000-7000-8000-000000000051'::uuid,
         $2::uuid, 1, 'ATTEMPT_CREATED', NULL, 'PENDING'),
        ($1::uuid, '12000000-0000-7000-8000-000000000052'::uuid,
         $3::uuid, 1, 'ATTEMPT_CREATED', NULL, 'PENDING')`,
      [
        owner.workspaceId,
        PHASE_TWELVE_AUTHORITY_ATTEMPT_ID,
        PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID,
      ],
    );

    const jobs = await client.query<{
      job_id: string;
      lease_until: Date;
    }>(
      `INSERT INTO infra.jobs (
          workspace_id,
          job_id,
          queue_name,
          partition_key,
          job_type,
          payload_version,
          payload,
          dedupe_key,
          status,
          attempt_count,
          max_attempts,
          timeout_seconds,
          leased_at,
          lease_owner,
          lease_until,
          lease_version
        ) VALUES
        (
          $1::uuid,
          $3::uuid,
          $8,
          $2,
          'conversation.sms.deliver',
          1,
          pg_catalog.jsonb_build_object('messageId', $5),
          'phase12-evaluation-authority-job',
          'RUNNING',
          1,
          2,
          30,
          pg_catalog.clock_timestamp(),
          $7,
          pg_catalog.clock_timestamp() + interval '10 minutes',
          1
        ),
        (
          $1::uuid,
          $4::uuid,
          $8,
          $2,
          'conversation.sms.deliver',
          1,
          pg_catalog.jsonb_build_object('messageId', $6),
          'phase12-evaluation-ambiguous-job',
          'RUNNING',
          1,
          2,
          30,
          pg_catalog.clock_timestamp(),
          $7,
          pg_catalog.clock_timestamp() + interval '10 minutes',
          1
        )
        RETURNING job_id::text, lease_until`,
      [
        owner.workspaceId,
        conversationId,
        PHASE_TWELVE_AUTHORITY_JOB_ID,
        PHASE_TWELVE_AMBIGUOUS_JOB_ID,
        PHASE_TWELVE_AUTHORITY_MESSAGE_ID,
        PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
        evaluationJobLeaseOwner,
        phase12EvaluationDeliveryQueueName(),
      ],
    );
    const leaseByJob = new Map(
      jobs.rows.map((job) => [job.job_id, job.lease_until] as const),
    );
    const authorityLease = leaseByJob.get(PHASE_TWELVE_AUTHORITY_JOB_ID);
    const ambiguousLease = leaseByJob.get(PHASE_TWELVE_AMBIGUOUS_JOB_ID);
    if (authorityLease === undefined || ambiguousLease === undefined) {
      throw new Error("Phase 12 outbound jobs were not inserted exactly");
    }
    return {
      authority: {
        jobId: PHASE_TWELVE_AUTHORITY_JOB_ID,
        messageId: PHASE_TWELVE_AUTHORITY_MESSAGE_ID,
        deliveryAttemptId: PHASE_TWELVE_AUTHORITY_ATTEMPT_ID,
        partitionKey: conversationId,
        queueName: phase12EvaluationDeliveryQueueName(),
        leaseOwner: evaluationJobLeaseOwner,
        leaseVersion: 1,
        leaseUntil: authorityLease,
      },
      ambiguous: {
        jobId: PHASE_TWELVE_AMBIGUOUS_JOB_ID,
        messageId: PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
        deliveryAttemptId: PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID,
        partitionKey: conversationId,
        queueName: phase12EvaluationDeliveryQueueName(),
        leaseOwner: evaluationJobLeaseOwner,
        leaseVersion: 1,
        leaseUntil: ambiguousLease,
      },
    };
  });
}

export async function executePhase12DeliveryJob(
  config: KernelConfig,
  owner: Phase12IngressEvaluationOwner,
  fixture: Phase12DeliveryJobFixture,
  authority: "AUTHORIZED" | "BINDING_PRINCIPAL_MISMATCH",
  transport: TwilioSmsTransport,
): Promise<Readonly<Record<string, unknown>>> {
  assertOwner(owner);
  const expected =
    fixture.jobId === PHASE_TWELVE_AUTHORITY_JOB_ID
      ? {
          messageId: PHASE_TWELVE_AUTHORITY_MESSAGE_ID,
          attemptId: PHASE_TWELVE_AUTHORITY_ATTEMPT_ID,
        }
      : fixture.jobId === PHASE_TWELVE_AMBIGUOUS_JOB_ID
        ? {
            messageId: PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
            attemptId: PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID,
          }
        : null;
  if (
    config.environment !== "test" ||
    config.database.workerUrl === null ||
    expected === null ||
    fixture.messageId !== expected.messageId ||
    fixture.deliveryAttemptId !== expected.attemptId ||
    fixture.leaseOwner !== evaluationJobLeaseOwner ||
    fixture.leaseVersion !== 1 ||
    fixture.leaseUntil.getTime() <= Date.now() ||
    fixture.partitionKey.length === 0 ||
    fixture.queueName !== phase12EvaluationDeliveryQueueName()
  ) {
    throw new Error("Phase 12 delivery execution fixture is invalid");
  }
  const database = new PostgresConnection({
    url: config.database.workerUrl,
    poolMin: config.database.poolMin,
    poolMax: config.database.poolMax,
    applicationName: "durbash-phase12-evaluation-worker",
    statementTimeoutMs: config.database.statementTimeoutMs,
    lockTimeoutMs: config.database.lockTimeoutMs,
  });
  try {
    await database.assertRuntimeRole("durbash_worker");
    await database.assertMigrationVersion(36);
    const handler = new Phase12TwilioSmsDeliveryJobHandler(
      new PostgresTenantUnitOfWork(database),
      new UuidV7Generator(),
      transport,
      {
        accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        apiKeySid: evaluationApiKeySid,
        servicePrincipalId: PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        maxOutboundAttempts: 2,
        jobMaxAttempts: config.worker.maxAttempts,
        outboxMaxAttempts: config.outbox.maxAttempts,
      },
    );
    const job: ClaimedJob = {
      workspaceId: workspaceId(owner.workspaceId),
      jobId: jobId(fixture.jobId),
      queueName: fixture.queueName,
      jobType: "conversation.sms.deliver",
      partitionKey: fixture.partitionKey,
      payloadVersion: 1,
      payload: { messageId: fixture.messageId },
      attemptCount: 1,
      leaseOwner: fixture.leaseOwner,
      leaseVersion: fixture.leaseVersion,
      leaseUntil: fixture.leaseUntil,
    };
    return await handler.handle(job, {
      requestId: requestId(
        authority === "AUTHORIZED"
          ? "12000000-0000-7000-8000-000000000093"
          : "12000000-0000-7000-8000-000000000095",
      ),
      traceId: traceId(
        authority === "AUTHORIZED"
          ? "12000000-0000-7000-8000-000000000094"
          : "12000000-0000-7000-8000-000000000096",
      ),
      workspaceId: workspaceId(owner.workspaceId),
      principalId: principalId(
        authority === "AUTHORIZED"
          ? PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID
          : "00000000-0000-7000-8000-000000000102",
      ),
      principalType: "SERVICE",
      authenticationMethod: "API_KEY",
      membershipRole: "SERVICE",
      grantedPermissions: Object.freeze(["agent:execute"]),
      permissionsVersion: 1,
    });
  } finally {
    await database.destroy();
  }
}

export async function disablePhase12EvaluationBinding(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await setPhase12EvaluationBindingStatus(authorization, owner, "DISABLED");
}

export async function restorePhase12EvaluationBinding(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const restored = await client.query(
      `UPDATE conversation.channel_bindings
          SET status = 'ACTIVE'
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_account_id = $3
          AND business_address = $4
          AND service_principal_id = $5::uuid
          AND agent_id = $6::uuid
          AND status = 'DISABLED'`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        agentB,
      ],
    );
    if (restored.rowCount === 1) return;
    const active = await client.query<{ active_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS active_count
         FROM conversation.channel_bindings
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_account_id = $3
          AND business_address = $4
          AND service_principal_id = $5::uuid
          AND agent_id = $6::uuid
          AND status = 'ACTIVE'`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        agentB,
      ],
    );
    if (active.rows[0]?.active_count !== 1) {
      throw new Error("Phase 12 evaluation binding could not be restored");
    }
  });
}

export async function clearPhase12EvaluationServiceIdentity(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const principal = await client.query<{ fixture_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS fixture_count
         FROM iam.principals AS principal
         JOIN iam.workspace_memberships AS membership
           ON membership.principal_id = principal.principal_id
          AND membership.workspace_id = $1::uuid
        WHERE principal.principal_id = $2::uuid
          AND principal.principal_type = 'SERVICE'
          AND principal.identity_provider = 'evaluation'
          AND principal.external_subject = 'phase12-channel-service'
          AND principal.display_name = 'Phase 12 channel evaluation service'
          AND principal.status = 'ACTIVE'
          AND principal.metadata =
              '{"fixture":"phase12-channel-evaluation"}'::jsonb
          AND membership.role = 'SERVICE'
          AND membership.status = 'ACTIVE'
          AND membership.permissions @> ARRAY['job:execute']::text[]`,
      [owner.workspaceId, PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    if (principal.rows[0]?.fixture_count !== 1) {
      throw new Error("Phase 12 evaluation service identity is invalid");
    }

    const address = await client.query(
      `DELETE FROM conversation.contact_channel_addresses
        WHERE workspace_id = $1::uuid
          AND contact_channel_address_id = $2::uuid
          AND channel_binding_id = $3::uuid
          AND channel_code = 'SMS'
          AND contact_id = $4::uuid
          AND address = $5
          AND status = 'ACTIVE'
          AND consent_status = 'OPTED_IN'
          AND consent_source = 'EVALUATION_FIXTURE'
          AND consent_recorded_at IS NOT NULL
          AND opted_out_at IS NULL
          AND created_by_principal_id = $6::uuid`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        evaluationContactId,
        PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
      ],
    );
    if (address.rowCount !== 1) {
      throw new Error(
        "Phase 12 evaluation contact address was not cleared exactly",
      );
    }

    const binding = await client.query(
      `DELETE FROM conversation.channel_bindings
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND channel_code = 'SMS'
          AND provider_code = 'TWILIO'
          AND provider_account_id = $3
          AND business_address = $4
          AND credential_reference = $5
          AND agent_id = $6::uuid
          AND service_principal_id = $7::uuid
          AND status = 'ACTIVE'
          AND created_by_principal_id = $7::uuid`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
        evaluationApiKeySid,
        agentB,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
      ],
    );
    if (binding.rowCount !== 1) {
      throw new Error("Phase 12 evaluation binding was not cleared exactly");
    }

    await client.query(
      `DELETE FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid`,
      [owner.workspaceId, evaluationAlternateServicePrincipalId],
    );
    await client.query(
      `DELETE FROM iam.principals
        WHERE principal_id = $1::uuid
          AND identity_provider = 'evaluation'
          AND external_subject = 'phase12-alternate-channel-service'
          AND metadata =
              '{"fixture":"phase12-channel-evaluation"}'::jsonb`,
      [evaluationAlternateServicePrincipalId],
    );

    const membership = await client.query(
      `DELETE FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid
          AND role = 'SERVICE'
          AND status = 'ACTIVE'
          AND permissions @> ARRAY['job:execute']::text[]`,
      [owner.workspaceId, PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    if (membership.rowCount !== 1) {
      throw new Error(
        "Phase 12 evaluation service membership was not cleared exactly",
      );
    }
    const deletedPrincipal = await client.query(
      `DELETE FROM iam.principals
        WHERE principal_id = $1::uuid
          AND principal_type = 'SERVICE'
          AND identity_provider = 'evaluation'
          AND external_subject = 'phase12-channel-service'
          AND display_name = 'Phase 12 channel evaluation service'
          AND status = 'ACTIVE'
          AND metadata =
              '{"fixture":"phase12-channel-evaluation"}'::jsonb`,
      [PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID],
    );
    if (deletedPrincipal.rowCount !== 1) {
      throw new Error(
        "Phase 12 evaluation service principal was not cleared exactly",
      );
    }
  });
}

async function setPhase12EvaluationBindingStatus(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  status: "DISABLED",
): Promise<void> {
  await withEvaluationOwner(authorization, async (client) => {
    const updated = await client.query(
      `UPDATE conversation.channel_bindings
          SET status = $7
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_account_id = $3
          AND business_address = $4
          AND service_principal_id = $5::uuid
          AND agent_id = $6::uuid
          AND status = 'ACTIVE'`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
        PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
        agentB,
        status,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new Error("Phase 12 evaluation binding transition was not exact");
    }
  });
}

export async function inspectPhase12OutboundEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<Phase12OutboundSnapshot> {
  assertOwner(owner);
  return await withEvaluationOwner(authorization, async (client) => {
    const attempts = await client.query<{
      delivery_attempt_id: string;
      message_id: string;
      attempt_status: string;
      message_status: string | null;
      error_code: string | null;
      retryable: boolean;
      provider_message_id: string | null;
      message_provider_id: string | null;
      channel_binding_id: string;
    }>(
      `SELECT attempt.delivery_attempt_id::text,
              attempt.message_id::text,
              attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.error_code,
              attempt.retryable,
              attempt.provider_message_id,
              message.provider_message_id AS message_provider_id,
              attempt.channel_binding_id::text
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = ANY($2::uuid[])
        ORDER BY attempt.delivery_attempt_id`,
      [
        owner.workspaceId,
        [PHASE_TWELVE_AUTHORITY_ATTEMPT_ID, PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID],
      ],
    );
    if (
      attempts.rows.length !== 2 ||
      attempts.rows.some(
        (row) => row.channel_binding_id !== PHASE_TWELVE_EVALUATION_BINDING_ID,
      )
    ) {
      throw new Error("Phase 12 outbound attempt ownership is invalid");
    }
    const attemptById = new Map(
      attempts.rows.map((row) => [row.delivery_attempt_id, row] as const),
    );
    const authority = attemptById.get(PHASE_TWELVE_AUTHORITY_ATTEMPT_ID);
    const ambiguous = attemptById.get(PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID);
    if (
      authority?.message_id !== PHASE_TWELVE_AUTHORITY_MESSAGE_ID ||
      ambiguous?.message_id !== PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID
    ) {
      throw new Error("Phase 12 outbound message ownership is invalid");
    }

    const events = await client.query<{
      delivery_attempt_id: string;
      event_type: string;
      event_number: number;
      provider_event_id: string | null;
    }>(
      `SELECT delivery_attempt_id::text,
              event_type,
              event_number,
              provider_event_id::text
         FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = ANY($2::uuid[])
        ORDER BY delivery_attempt_id, event_number`,
      [
        owner.workspaceId,
        [PHASE_TWELVE_AUTHORITY_ATTEMPT_ID, PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID],
      ],
    );
    const eventTypes = (attemptId: string): string[] =>
      events.rows
        .filter((row) => row.delivery_attempt_id === attemptId)
        .map((row) => row.event_type);

    const callbackReceipts = await client.query<{
      provider_event_id: string;
      provider_event_key: string;
      payload_fingerprint: string;
      processing_status: string;
      conversation_id: string | null;
      message_id: string | null;
    }>(
      `SELECT provider_event_id::text,
              provider_event_key,
              payload_fingerprint,
              processing_status,
              conversation_id::text,
              message_id::text
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_code = 'TWILIO'
          AND provider_account_id = $3
          AND event_kind = 'DELIVERY_STATUS'
          AND provider_message_id = $4
          AND provider_event_key LIKE $5
        ORDER BY provider_event_key`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        owner.callbackMessageSid,
        `${owner.callbackMessageSid}:%:${PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID}`,
      ],
    );
    const callbackIds = callbackReceipts.rows.map(
      (row) => row.provider_event_id,
    );
    const callbackAppliedCount = events.rows.filter(
      (row) =>
        row.delivery_attempt_id === PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID &&
        row.event_type === "DELIVERY_STATUS_APPLIED" &&
        row.provider_event_id !== null &&
        callbackIds.includes(row.provider_event_id),
    ).length;
    const callbackIgnoredCount = events.rows.filter(
      (row) =>
        row.delivery_attempt_id === PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID &&
        row.event_type === "CALLBACK_IGNORED" &&
        row.provider_event_id !== null &&
        callbackIds.includes(row.provider_event_id),
    ).length;

    const evidence = await client.query<{
      authority_audit_count: number;
      authority_outbox_count: number;
      ambiguous_audit_count: number;
      ambiguous_outbox_count: number;
      binding_status: string;
    }>(
      `SELECT
        (SELECT pg_catalog.count(*)::integer
           FROM audit.audit_events
          WHERE workspace_id = $1::uuid
            AND action = 'conversation.message.suppressed'
            AND target_id = $2) AS authority_audit_count,
        (SELECT pg_catalog.count(*)::integer
           FROM infra.outbox_events
          WHERE workspace_id = $1::uuid
            AND event_type = 'conversation.message.suppressed'
            AND payload ->> 'messageId' = $2) AS authority_outbox_count,
        (SELECT pg_catalog.count(*)::integer
           FROM audit.audit_events
          WHERE workspace_id = $1::uuid
            AND (
              (action = 'conversation.message.reconciliation_required'
               AND target_id = $3)
              OR after_state ->> 'deliveryAttemptId' = $4
            )) AS ambiguous_audit_count,
        (SELECT pg_catalog.count(*)::integer
           FROM infra.outbox_events
          WHERE workspace_id = $1::uuid
            AND (
              (event_type = 'conversation.message.reconciliation_required'
               AND payload ->> 'messageId' = $3)
              OR payload ->> 'deliveryAttemptId' = $4
            )) AS ambiguous_outbox_count,
        (SELECT status
           FROM conversation.channel_bindings
          WHERE workspace_id = $1::uuid
            AND channel_binding_id = $5::uuid) AS binding_status`,
      [
        owner.workspaceId,
        PHASE_TWELVE_AUTHORITY_MESSAGE_ID,
        PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
        PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
      ],
    );
    const evidenceRow = evidence.rows[0];
    if (
      authority === undefined ||
      ambiguous === undefined ||
      evidenceRow === undefined
    ) {
      throw new Error("Phase 12 outbound evidence is incomplete");
    }
    return {
      authorityMessageStatus: authority.message_status ?? "MISSING",
      authorityAttemptStatus: authority.attempt_status,
      authorityFailureCode: authority.error_code ?? "MISSING",
      authorityRetryable: authority.retryable,
      authorityEventTypes: eventTypes(PHASE_TWELVE_AUTHORITY_ATTEMPT_ID),
      authorityAuditCount: evidenceRow.authority_audit_count,
      authorityOutboxCount: evidenceRow.authority_outbox_count,
      ambiguousMessageStatus: ambiguous.message_status ?? "MISSING",
      ambiguousAttemptStatus: ambiguous.attempt_status,
      ambiguousFailureCode: ambiguous.error_code ?? "MISSING",
      ambiguousRetryable: ambiguous.retryable,
      ambiguousProviderMessageAttached:
        ambiguous.provider_message_id === owner.callbackMessageSid &&
        ambiguous.message_provider_id === owner.callbackMessageSid,
      ambiguousEventTypes: eventTypes(PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID),
      ambiguousAuditCount: evidenceRow.ambiguous_audit_count,
      ambiguousOutboxCount: evidenceRow.ambiguous_outbox_count,
      callbackReceiptCount: callbackReceipts.rows.length,
      callbackAppliedCount,
      callbackIgnoredCount,
      callbackBoundToAttempt: callbackReceipts.rows.every(
        (row) =>
          row.provider_event_key.endsWith(
            `:${PHASE_TWELVE_AMBIGUOUS_ATTEMPT_ID}`,
          ) &&
          row.conversation_id !== null &&
          row.message_id === PHASE_TWELVE_AMBIGUOUS_MESSAGE_ID,
      ),
      callbackPayloadFingerprintsNormalized: callbackReceipts.rows.every(
        (row) => /^[0-9a-f]{64}$/u.test(row.payload_fingerprint),
      ),
      bindingStatus: evidenceRow.binding_status,
    };
  });
}

export async function inspectPhase12CallbackState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  deliveryAttemptId: string,
  messageId: string,
  providerMessageSid: string = owner.callbackMessageSid,
): Promise<Phase12CallbackSnapshot> {
  assertOwner(owner);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      deliveryAttemptId,
    ) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      messageId,
    ) ||
    !messageSidPattern.test(providerMessageSid) ||
    ![
      owner.callbackMessageSid,
      owner.conflictCallbackMessageSid,
      owner.responseFirstCallbackMessageSid,
      owner.responseFirstSynchronousMessageSid,
      owner.neverSentCallbackMessageSid,
      owner.pendingCallbackMessageSid,
    ].includes(providerMessageSid)
  ) {
    throw new Error("Phase 12 callback inspection identity is invalid");
  }
  return await withEvaluationOwner(authorization, async (client) => {
    const attempt = await client.query<{
      attempt_status: string;
      message_status: string | null;
      attempt_provider_message_id: string | null;
      message_provider_message_id: string | null;
      conflicting_provider_message_id: string | null;
      provider_response_fingerprint: string | null;
      error_code: string | null;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              message.provider_message_id AS message_provider_message_id,
              attempt.conflicting_provider_message_id,
              attempt.provider_response_fingerprint,
              attempt.error_code
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.conversation_id = attempt.conversation_id
          AND message.message_id = attempt.message_id
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid
          AND attempt.message_id = $3::uuid
          AND attempt.channel_binding_id = $4::uuid`,
      [
        owner.workspaceId,
        deliveryAttemptId,
        messageId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
      ],
    );
    const attemptRow = attempt.rows[0];
    if (attempt.rows.length !== 1 || attemptRow === undefined) {
      throw new Error("Phase 12 callback attempt ownership is invalid");
    }
    const receipts = await client.query<{
      provider_event_id: string;
      provider_event_key: string;
      payload_fingerprint: string;
      processing_status: string;
      conversation_id: string | null;
      message_id: string | null;
    }>(
      `SELECT provider_event_id::text,
              provider_event_key,
              payload_fingerprint,
              processing_status,
              conversation_id::text,
              message_id::text
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_code = 'TWILIO'
          AND provider_account_id = $3
          AND event_kind = 'DELIVERY_STATUS'
          AND provider_message_id = $4
          AND provider_event_key LIKE $5
        ORDER BY provider_event_key`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_BINDING_ID,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        providerMessageSid,
        `${providerMessageSid}:%:${deliveryAttemptId}`,
      ],
    );
    const receiptIds = receipts.rows.map(
      (receipt) => receipt.provider_event_id,
    );
    const timeline = await client.query<{
      event_type: string;
      provider_event_id: string | null;
    }>(
      `SELECT event_type, provider_event_id::text
         FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid
        ORDER BY event_number`,
      [owner.workspaceId, deliveryAttemptId],
    );
    const binding = await client.query<{ status: string }>(
      `SELECT status
         FROM conversation.channel_bindings
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [owner.workspaceId, PHASE_TWELVE_EVALUATION_BINDING_ID],
    );
    const evidence = await client.query<{
      audit_count: number;
      outbox_count: number;
    }>(
      `SELECT
          (SELECT pg_catalog.count(*)::integer
             FROM audit.audit_events
            WHERE workspace_id = $1::uuid
              AND action IN (
                'channel.sms.delivery_status_applied',
                'channel.sms.delivery_status_ignored'
              )
              AND target_type = 'delivery_attempt'
              AND target_id = $2
              AND after_state ->> 'providerEventId' = ANY($3::text[])
          ) AS audit_count,
          (SELECT pg_catalog.count(*)::integer
             FROM infra.outbox_events
            WHERE workspace_id = $1::uuid
              AND event_type IN (
                'channel.sms.delivery_status_applied',
                'channel.sms.delivery_status_ignored'
              )
              AND aggregate_type = 'delivery_attempt'
              AND aggregate_id = $2
              AND payload ->> 'providerEventId' = ANY($3::text[])
          ) AS outbox_count`,
      [owner.workspaceId, deliveryAttemptId, receiptIds],
    );
    const evidenceRow = evidence.rows[0];
    if (evidenceRow === undefined) {
      throw new Error("Phase 12 callback evidence inspection failed");
    }
    return {
      finalAttemptStatus: attemptRow.attempt_status,
      finalMessageStatus: attemptRow.message_status ?? "MISSING",
      providerMessageAttached:
        attemptRow.attempt_provider_message_id === providerMessageSid &&
        attemptRow.message_provider_message_id === providerMessageSid,
      callbackReceiptCount: receipts.rows.length,
      callbackProcessedReceiptCount: receipts.rows.filter(
        (receipt) => receipt.processing_status === "PROCESSED",
      ).length,
      callbackIgnoredReceiptCount: receipts.rows.filter(
        (receipt) => receipt.processing_status === "IGNORED",
      ).length,
      callbackAppliedCount: timeline.rows.filter(
        (event) =>
          event.event_type === "DELIVERY_STATUS_APPLIED" &&
          event.provider_event_id !== null &&
          receiptIds.includes(event.provider_event_id),
      ).length,
      callbackIgnoredCount: timeline.rows.filter(
        (event) =>
          event.event_type === "CALLBACK_IGNORED" &&
          event.provider_event_id !== null &&
          receiptIds.includes(event.provider_event_id),
      ).length,
      callbackBoundToAttempt:
        receipts.rows.length > 0 &&
        receipts.rows.every(
          (receipt) =>
            receipt.provider_event_key.endsWith(`:${deliveryAttemptId}`) &&
            receipt.conversation_id !== null &&
            receipt.message_id === messageId,
        ),
      callbackPayloadFingerprintsNormalized: receipts.rows.every((receipt) =>
        /^[0-9a-f]{64}$/u.test(receipt.payload_fingerprint),
      ),
      callbackAuditCount: evidenceRow.audit_count,
      callbackOutboxCount: evidenceRow.outbox_count,
      failureCode: attemptRow.error_code,
      conflictingProviderMessageId: attemptRow.conflicting_provider_message_id,
      providerResponseFingerprintNormalized:
        attemptRow.provider_response_fingerprint !== null &&
        /^[0-9a-f]{64}$/u.test(attemptRow.provider_response_fingerprint),
      bindingStatus: binding.rows[0]?.status ?? "MISSING",
    };
  });
}

export async function inspectPhase12IngressEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
  expectedMessageSids: readonly string[],
): Promise<Phase12IngressSnapshot> {
  assertOwner(owner);
  if (
    expectedMessageSids.length < 1 ||
    expectedMessageSids.length > 2 ||
    !expectedMessageSids.every((value) => messageSidPattern.test(value))
  ) {
    throw new Error("Phase 12 ingress inspection identity is invalid");
  }
  return await withEvaluationOwner(authorization, async (client) => {
    const events = await client.query<ProviderEventRow>(
      `SELECT provider_event_id::text,
              provider_event_key,
              provider_account_id,
              channel_binding_id::text,
              source_address_e164,
              payload_fingerprint,
              processing_status,
              conversation_id::text,
              message_id::text,
              received_at,
              processed_at
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND provider_code = 'TWILIO'
          AND provider_account_id = $2
          AND event_kind = 'INBOUND_MESSAGE'
          AND provider_event_key = ANY($3::text[])
        ORDER BY provider_event_key`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        expectedMessageSids,
      ],
    );
    const eventIds = events.rows.map((row) => row.provider_event_id);
    const messages = await client.query<MessageRow>(
      `SELECT event.provider_event_key,
              message.message_id::text,
              message.conversation_id::text,
              message.body_text,
              message.direction,
              message.sender_type,
              message.channel_message_key,
              message.provider_message_id,
              message.created_at
         FROM conversation.provider_events AS event
         JOIN conversation.messages AS message
           ON message.workspace_id = event.workspace_id
          AND message.conversation_id = event.conversation_id
          AND message.message_id = event.message_id
        WHERE event.workspace_id = $1::uuid
          AND event.provider_event_id = ANY($2::uuid[])
        ORDER BY event.provider_event_key`,
      [owner.workspaceId, eventIds],
    );
    const runs = await client.query<RunRow>(
      `SELECT event.provider_event_key,
              run.agent_run_id::text,
              run.input_message_id::text,
              run.status,
              run.initiated_by_principal_id::text,
              run.agent_id::text,
              run.created_at
         FROM conversation.provider_events AS event
         JOIN agent_runtime.agent_runs AS run
           ON run.workspace_id = event.workspace_id
          AND run.input_message_id = event.message_id
        WHERE event.workspace_id = $1::uuid
          AND event.provider_event_id = ANY($2::uuid[])
        ORDER BY event.provider_event_key`,
      [owner.workspaceId, eventIds],
    );
    const runIds = runs.rows.map((row) => row.agent_run_id);
    const jobs = await client.query<{ job_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS job_count
         FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND queue_name = $3
          AND job_type = 'conversation.turn.execute'
          AND payload ->> 'agentRunId' = ANY($2::text[])`,
      [owner.workspaceId, runIds, PHASE_TWELVE_EVALUATION_AGENT_QUEUE],
    );
    const outbox = await client.query<{ outbox_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS outbox_count
         FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_type = 'channel.sms.inbound_received'
          AND payload ->> 'providerEventId' = ANY($2::text[])`,
      [owner.workspaceId, eventIds],
    );
    const audits = await client.query<{ audit_count: number }>(
      `SELECT pg_catalog.count(*)::integer AS audit_count
         FROM audit.audit_events
        WHERE workspace_id = $1::uuid
          AND action = 'channel.sms.inbound_received'
          AND after_state ->> 'providerEventId' = ANY($2::text[])`,
      [owner.workspaceId, eventIds],
    );
    const conversationIds = [
      ...new Set(
        events.rows.flatMap((row) =>
          row.conversation_id === null ? [] : [row.conversation_id],
        ),
      ),
    ];
    const conversations = await client.query<ConversationRow>(
      `SELECT conversation_id::text,
              channel_thread_key,
              channel_binding_id::text,
              contact_channel_address_id::text,
              contact_id::text,
              agent_id::text,
              ownership,
              automation_mode,
              channel_code
         FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])`,
      [owner.workspaceId, conversationIds],
    );

    const expectedText = new Map([
      [owner.firstMessageSid, owner.firstMessageText],
      [owner.suppressedMessageSid, owner.suppressedMessageText],
    ]);
    const eventByKey = new Map(
      events.rows.map((row) => [row.provider_event_key, row] as const),
    );
    const messageByKey = new Map(
      messages.rows.map((row) => [row.provider_event_key, row] as const),
    );
    const runByKey = new Map(
      runs.rows.map((row) => [row.provider_event_key, row] as const),
    );
    const conversation = conversations.rows[0];
    const firstEvent = eventByKey.get(owner.firstMessageSid);
    const firstMessage = messageByKey.get(owner.firstMessageSid);
    const firstRun = runByKey.get(owner.firstMessageSid);
    const normalizedReceiptOnly = events.rows.every(
      (row) =>
        row.provider_account_id === PHASE_TWELVE_EVALUATION_ACCOUNT_SID &&
        row.channel_binding_id === PHASE_TWELVE_EVALUATION_BINDING_ID &&
        row.source_address_e164 === PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS &&
        /^[0-9a-f]{64}$/u.test(row.payload_fingerprint) &&
        row.processing_status === "PROCESSED",
    );
    const durableGraphLinked =
      events.rows.length === expectedMessageSids.length &&
      messages.rows.length === expectedMessageSids.length &&
      conversations.rows.length === 1 &&
      conversation !== undefined &&
      conversation.channel_code === "SMS" &&
      conversation.channel_thread_key === owner.expectedThreadKey &&
      conversation.channel_binding_id === PHASE_TWELVE_EVALUATION_BINDING_ID &&
      conversation.contact_channel_address_id ===
        PHASE_TWELVE_EVALUATION_ADDRESS_ID &&
      conversation.contact_id === evaluationContactId &&
      conversation.agent_id === agentB &&
      events.rows.every((event) => {
        const message = messageByKey.get(event.provider_event_key);
        return (
          event.conversation_id === conversation.conversation_id &&
          event.message_id === message?.message_id &&
          event.processed_at !== null &&
          message?.conversation_id === conversation.conversation_id &&
          message.body_text === expectedText.get(event.provider_event_key) &&
          message.direction === "INBOUND" &&
          message.sender_type === "CUSTOMER" &&
          message.channel_message_key === event.provider_event_key &&
          message.provider_message_id === event.provider_event_key
        );
      }) &&
      runs.rows.every(
        (run) =>
          run.input_message_id ===
            messageByKey.get(run.provider_event_key)?.message_id &&
          run.status === "CREATED" &&
          run.initiated_by_principal_id ===
            PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID &&
          run.agent_id === agentB,
      );

    return {
      providerEventCount: events.rows.length,
      messageCount: messages.rows.length,
      agentRunCount: runs.rows.length,
      agentJobCount: jobs.rows[0]?.job_count ?? 0,
      outboxCount: outbox.rows[0]?.outbox_count ?? 0,
      auditCount: audits.rows[0]?.audit_count ?? 0,
      firstEventCount: firstEvent === undefined ? 0 : 1,
      suppressedEventCount: eventByKey.has(owner.suppressedMessageSid) ? 1 : 0,
      firstMessageRunCount: firstRun === undefined ? 0 : 1,
      suppressedMessageRunCount: runByKey.has(owner.suppressedMessageSid)
        ? 1
        : 0,
      durableGraphLinked,
      receiptBeforeMessage:
        firstEvent !== undefined &&
        firstMessage !== undefined &&
        firstEvent.received_at.getTime() <= firstMessage.created_at.getTime(),
      messageBeforeRun:
        firstMessage !== undefined &&
        firstRun !== undefined &&
        firstMessage.created_at.getTime() <= firstRun.created_at.getTime(),
      processedAfterAdmission:
        firstEvent?.processed_at !== null &&
        firstEvent?.processed_at !== undefined &&
        firstRun !== undefined &&
        firstEvent.processed_at.getTime() >= firstRun.created_at.getTime(),
      normalizedReceiptOnly,
      conversationId: conversation?.conversation_id ?? "",
      ownership: conversation?.ownership ?? "MISSING",
      automationMode: conversation?.automation_mode ?? "MISSING",
    };
  });
}

export async function clearPhase12IngressEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: Phase12IngressEvaluationOwner,
): Promise<void> {
  assertOwner(owner);
  await withEvaluationOwner(authorization, async (client) => {
    const inboundSids = [
      ...owner.autonomousMessages.map((message) => message.messageSid),
      owner.suppressedMessageSid,
      owner.unknownMessageSid,
    ];
    const events = await client.query<
      ProviderEventRow & { event_kind: string }
    >(
      `SELECT provider_event_id::text,
              provider_event_key,
              provider_account_id,
              channel_binding_id::text,
              event_kind,
              source_address_e164,
              payload_fingerprint,
              processing_status,
              conversation_id::text,
              message_id::text,
              received_at,
              processed_at
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND provider_code = 'TWILIO'
          AND provider_account_id = $2
          AND (
            provider_event_key = ANY($3::text[])
            OR provider_event_key LIKE ANY($4::text[])
          )
        FOR UPDATE`,
      [
        owner.workspaceId,
        PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
        inboundSids,
        [
          `${owner.callbackMessageSid}:%`,
          `${owner.conflictCallbackMessageSid}:%`,
          `${owner.responseFirstCallbackMessageSid}:%`,
          `${owner.responseFirstSynchronousMessageSid}:%`,
          `${owner.neverSentCallbackMessageSid}:%`,
          `${owner.pendingCallbackMessageSid}:%`,
        ],
      ],
    );
    if (
      events.rows.some((row) => {
        if (
          row.channel_binding_id !== PHASE_TWELVE_EVALUATION_BINDING_ID ||
          !/^[0-9a-f]{64}$/u.test(row.payload_fingerprint)
        ) {
          return true;
        }
        if (row.event_kind === "DELIVERY_STATUS") {
          return (
            ![
              `${owner.callbackMessageSid}:`,
              `${owner.conflictCallbackMessageSid}:`,
              `${owner.responseFirstCallbackMessageSid}:`,
              `${owner.responseFirstSynchronousMessageSid}:`,
              `${owner.neverSentCallbackMessageSid}:`,
              `${owner.pendingCallbackMessageSid}:`,
            ].some((prefix) => row.provider_event_key.startsWith(prefix)) ||
            row.source_address_e164 !==
              PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS ||
            !["PROCESSED", "IGNORED"].includes(row.processing_status)
          );
        }
        if (row.event_kind !== "INBOUND_MESSAGE") return true;
        if (row.provider_event_key === owner.unknownMessageSid) {
          return (
            row.source_address_e164 !== owner.unknownSourceAddress ||
            row.processing_status !== "IGNORED" ||
            row.conversation_id !== null ||
            row.message_id !== null
          );
        }
        return (
          !inboundSids.includes(row.provider_event_key) ||
          row.source_address_e164 !== PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS ||
          row.processing_status !== "PROCESSED" ||
          row.conversation_id === null ||
          row.message_id === null
        );
      })
    ) {
      throw new Error("Phase 12 cleanup provider-event ownership failed");
    }
    const eventIds = events.rows.map((row) => row.provider_event_id);
    const conversationIds = [
      ...new Set(
        events.rows.flatMap((row) =>
          row.conversation_id === null ? [] : [row.conversation_id],
        ),
      ),
    ];
    const conversations = await client.query<ConversationRow>(
      `SELECT conversation_id::text,
              channel_thread_key,
              channel_binding_id::text,
              contact_channel_address_id::text,
              contact_id::text,
              agent_id::text,
              ownership,
              automation_mode,
              channel_code
         FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])
        FOR UPDATE`,
      [owner.workspaceId, conversationIds],
    );
    if (
      conversations.rows.length > 1 ||
      conversations.rows.some(
        (row) =>
          row.channel_code !== "SMS" ||
          row.channel_thread_key !== owner.expectedThreadKey ||
          row.channel_binding_id !== PHASE_TWELVE_EVALUATION_BINDING_ID ||
          row.contact_channel_address_id !==
            PHASE_TWELVE_EVALUATION_ADDRESS_ID ||
          row.contact_id !== evaluationContactId ||
          row.agent_id !== agentB,
      )
    ) {
      throw new Error("Phase 12 cleanup conversation ownership failed");
    }

    const messages = await client.query<{
      message_id: string;
      conversation_id: string;
      direction: string;
      sender_type: string;
      body_text: string;
      channel_message_key: string | null;
      producer_agent_run_id: string | null;
    }>(
      `SELECT message_id::text,
              conversation_id::text,
              direction,
              sender_type,
              body_text,
              channel_message_key,
              producer_agent_run_id::text
         FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])
        FOR UPDATE`,
      [owner.workspaceId, conversationIds],
    );
    const expectedInboundText = new Map([
      ...owner.autonomousMessages.map(
        (message) => [message.messageSid, message.text] as const,
      ),
      [owner.suppressedMessageSid, owner.suppressedMessageText] as const,
    ]);
    const runs = await client.query<{
      agent_run_id: string;
      conversation_id: string;
      input_message_id: string;
      output_message_id: string | null;
      initiated_by_principal_id: string | null;
      agent_id: string;
    }>(
      `SELECT agent_run_id::text,
              conversation_id::text,
              input_message_id::text,
              output_message_id::text,
              initiated_by_principal_id::text,
              agent_id::text
         FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])
        FOR UPDATE`,
      [owner.workspaceId, conversationIds],
    );
    const runIds = runs.rows.map((row) => row.agent_run_id);
    const runIdSet = new Set(runIds);
    const inputMessageIds = new Set(
      runs.rows.map((row) => row.input_message_id),
    );
    if (
      runs.rows.some(
        (row) =>
          row.initiated_by_principal_id !==
            PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID ||
          row.agent_id !== agentB ||
          !conversationIds.includes(row.conversation_id),
      ) ||
      messages.rows.some((message) => {
        if (!conversationIds.includes(message.conversation_id)) return true;
        if (message.direction === "INBOUND") {
          return (
            message.sender_type !== "CUSTOMER" ||
            message.channel_message_key === null ||
            message.body_text !==
              expectedInboundText.get(message.channel_message_key) ||
            (message.channel_message_key !== owner.suppressedMessageSid &&
              !inputMessageIds.has(message.message_id))
          );
        }
        return (
          message.direction !== "OUTBOUND" ||
          message.sender_type !== "AGENT" ||
          message.producer_agent_run_id === null ||
          !runIdSet.has(message.producer_agent_run_id)
        );
      })
    ) {
      throw new Error("Phase 12 cleanup message or AgentRun ownership failed");
    }
    const messageIds = messages.rows.map((row) => row.message_id);
    const outputMessageIds = messages.rows
      .filter((row) => row.direction === "OUTBOUND")
      .map((row) => row.message_id);
    const attempts = await client.query<{
      delivery_attempt_id: string;
      conversation_id: string;
      message_id: string;
      channel_binding_id: string;
    }>(
      `SELECT delivery_attempt_id::text,
              conversation_id::text,
              message_id::text,
              channel_binding_id::text
         FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])
        FOR UPDATE`,
      [owner.workspaceId, conversationIds],
    );
    if (
      attempts.rows.some(
        (attempt) =>
          !conversationIds.includes(attempt.conversation_id) ||
          !outputMessageIds.includes(attempt.message_id) ||
          attempt.channel_binding_id !== PHASE_TWELVE_EVALUATION_BINDING_ID,
      )
    ) {
      throw new Error("Phase 12 cleanup delivery ownership failed");
    }
    const attemptIds = attempts.rows.map((row) => row.delivery_attempt_id);
    const jobs = await client.query<{
      job_id: string;
      queue_name: string;
      partition_key: string;
      job_type: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT job_id::text, queue_name, partition_key, job_type, payload
         FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND (
            partition_key = ANY($2::text[])
            OR payload ->> 'agentRunId' = ANY($3::text[])
            OR payload ->> 'messageId' = ANY($4::text[])
          )
        FOR UPDATE`,
      [owner.workspaceId, conversationIds, runIds, outputMessageIds],
    );
    if (
      jobs.rows.some(
        (job) =>
          ![
            "conversation.turn.execute",
            "memory.post_turn",
            "conversation.sms.deliver",
          ].includes(job.job_type) ||
          (job.job_type === "conversation.sms.deliver" &&
            (job.queue_name !== phase12EvaluationDeliveryQueueName() ||
              !outputMessageIds.includes(String(job.payload["messageId"])))) ||
          (job.job_type === "conversation.turn.execute" &&
            (job.queue_name !== PHASE_TWELVE_EVALUATION_AGENT_QUEUE ||
              !runIds.includes(String(job.payload["agentRunId"])))) ||
          (job.job_type === "memory.post_turn" &&
            (job.queue_name !== PHASE_TWELVE_EVALUATION_POST_TURN_QUEUE ||
              !runIds.includes(String(job.payload["agentRunId"])))),
      )
    ) {
      throw new Error("Phase 12 cleanup job ownership failed");
    }
    const jobIds = jobs.rows.map((row) => row.job_id);
    const evidenceIdentifiers = [
      ...eventIds,
      ...conversationIds,
      ...messageIds,
      ...runIds,
      ...attemptIds,
    ];
    const outbox = await client.query<{ event_id: string }>(
      `SELECT event_id::text
         FROM infra.outbox_events AS event
        WHERE event.workspace_id = $1::uuid
          AND (
            event.aggregate_id = ANY($2::text[])
            OR EXISTS (
              SELECT 1
                FROM pg_catalog.unnest($2::text[]) AS owned(identifier)
               WHERE event.payload::text LIKE '%' || owned.identifier || '%'
            )
          )
        FOR UPDATE`,
      [owner.workspaceId, evidenceIdentifiers],
    );
    const outboxIds = outbox.rows.map((row) => row.event_id);

    await client.query(
      `DELETE FROM infra.inbox_receipts
        WHERE workspace_id = $1::uuid
          AND message_id = ANY($2::text[])`,
      [owner.workspaceId, outboxIds],
    );
    await client.query(
      `DELETE FROM audit.audit_events AS audit
        WHERE audit.workspace_id = $1::uuid
          AND (
            audit.target_id = ANY($2::text[])
            OR EXISTS (
              SELECT 1
                FROM pg_catalog.unnest($2::text[]) AS owned(identifier)
               WHERE COALESCE(audit.after_state, '{}'::jsonb)::text
                       LIKE '%' || owned.identifier || '%'
                  OR COALESCE(audit.before_state, '{}'::jsonb)::text
                       LIKE '%' || owned.identifier || '%'
            )
          )`,
      [owner.workspaceId, evidenceIdentifiers],
    );
    await client.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_id = ANY($2::uuid[])`,
      [owner.workspaceId, outboxIds],
    );
    await client.query(
      `DELETE FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND job_id = ANY($2::uuid[])`,
      [owner.workspaceId, jobIds],
    );

    await client.query(
      `DELETE FROM memory.memory_candidates
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM memory.memory_evidence
        WHERE workspace_id = $1::uuid
          AND memory_id IN (
            SELECT memory_id
              FROM memory.memory_records
             WHERE workspace_id = $1::uuid
               AND source_agent_run_id = ANY($2::uuid[])
          )`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM memory.memory_records
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM crm.field_candidates
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM agent_runtime.state_processing_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM memory.conversation_summaries
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])`,
      [owner.workspaceId, conversationIds],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_candidates
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id IN (
            SELECT retrieval_run_id
              FROM knowledge.retrieval_runs
             WHERE workspace_id = $1::uuid
               AND agent_run_id = ANY($2::uuid[])
          )`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `UPDATE agent_runtime.model_invocations
          SET context_build_id = NULL
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `UPDATE context_engine.context_builds
          SET reason = 'INITIAL',
              triggering_tool_execution_id = NULL
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM context_engine.context_items
        WHERE workspace_id = $1::uuid
          AND context_build_id IN (
            SELECT context_build_id
              FROM context_engine.context_builds
             WHERE workspace_id = $1::uuid
               AND agent_run_id = ANY($2::uuid[])
          )`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM crm.tasks
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM tool_runtime.tool_execution_events
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    for (const [table, runColumn] of [
      ["context_engine.context_builds", "agent_run_id"],
      ["crm.crm_changes", "source_agent_run_id"],
      ["tool_runtime.tool_executions", "agent_run_id"],
      ["agent_runtime.model_invocations", "agent_run_id"],
      ["agent_runtime.agent_run_events", "agent_run_id"],
    ] as const) {
      await client.query(
        `DELETE FROM ${table}
          WHERE workspace_id = $1::uuid
            AND ${runColumn} = ANY($2::uuid[])`,
        [owner.workspaceId, runIds],
      );
    }
    await client.query(
      `UPDATE crm.contact_field_values
          SET source_agent_run_id = NULL
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );

    await client.query(
      "ALTER TABLE conversation.delivery_events DISABLE TRIGGER delivery_events_reject_mutation",
    );
    await client.query(
      `DELETE FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = ANY($2::uuid[])`,
      [owner.workspaceId, attemptIds],
    );
    await client.query(
      "ALTER TABLE conversation.delivery_events ENABLE TRIGGER delivery_events_reject_mutation",
    );
    await client.query(
      `DELETE FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = ANY($2::uuid[])`,
      [owner.workspaceId, attemptIds],
    );
    await client.query(
      `DELETE FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND provider_event_id = ANY($2::uuid[])`,
      [owner.workspaceId, eventIds],
    );
    await client.query(
      `UPDATE agent_runtime.agent_runs
          SET output_message_id = NULL
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `UPDATE conversation.messages
          SET producer_agent_run_id = NULL
        WHERE workspace_id = $1::uuid
          AND producer_agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [owner.workspaceId, runIds],
    );
    await client.query(
      `DELETE FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND message_id = ANY($2::uuid[])`,
      [owner.workspaceId, messageIds],
    );
    await client.query(
      `DELETE FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])
          AND channel_thread_key = $3`,
      [owner.workspaceId, conversationIds, owner.expectedThreadKey],
    );

    const residue = await client.query<{ residue_count: number }>(
      `SELECT (
          (SELECT pg_catalog.count(*)
             FROM conversation.provider_events
            WHERE workspace_id = $1::uuid
              AND provider_event_id = ANY($2::uuid[]))
          +
          (SELECT pg_catalog.count(*)
             FROM conversation.conversations
            WHERE workspace_id = $1::uuid
              AND conversation_id = ANY($3::uuid[]))
          +
          (SELECT pg_catalog.count(*)
             FROM infra.jobs
            WHERE workspace_id = $1::uuid
              AND job_id = ANY($4::uuid[]))
        )::integer AS residue_count`,
      [owner.workspaceId, eventIds, conversationIds, jobIds],
    );
    if (residue.rows[0]?.residue_count !== 0) {
      throw new Error("Phase 12 evaluation cleanup left durable residue");
    }
  });
}
