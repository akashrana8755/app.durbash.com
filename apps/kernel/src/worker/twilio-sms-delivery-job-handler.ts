import { sql } from "kysely";

import type { ClaimedJob, JobHandler } from "@durbash/infra";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  sha256,
  type ActorContext,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import {
  TWILIO_SMS_MAX_TEXT_BYTES,
  twilioSmsDeliveryQueueName,
  type MessageDeliveryStatus,
  type TwilioSmsTransport,
  type TwilioSmsSendResult,
} from "../channel/index.js";

export const PHASE_TWELVE_OUTBOX_EVENT_TYPES = [
  "channel.sms.inbound_received",
  "channel.sms.inbound_ignored",
  "channel.sms.delivery_status_applied",
  "channel.sms.delivery_status_ignored",
  "conversation.message.sent",
  "conversation.message.failed",
  "conversation.message.suppressed",
  "conversation.message.reconciliation_required",
] as const;

interface DeliveryRow {
  message_id: string;
  conversation_id: string;
  body_text: string;
  message_delivery_status: MessageDeliveryStatus | null;
  message_provider_id: string | null;
  ownership: string;
  automation_mode: string;
  conversation_status: string;
  channel_code: string;
  channel_binding_id: string | null;
  contact_channel_address_id: string | null;
  binding_status: string | null;
  provider_account_id: string | null;
  credential_reference: string | null;
  service_principal_id: string | null;
  business_address: string | null;
  address: string | null;
  address_status: string | null;
  consent_status: string | null;
}

interface AttemptRow {
  delivery_attempt_id: string;
  conversation_id: string;
  channel_binding_id: string;
  attempt_number: number;
  logical_idempotency_key: string;
  provider_message_id: string | null;
  status: MessageDeliveryStatus;
  retryable: boolean;
}

type PreparedDelivery =
  | {
      readonly kind: "TERMINAL";
      readonly status: MessageDeliveryStatus;
      readonly replayed: boolean;
    }
  | {
      readonly kind: "SEND";
      readonly messageId: string;
      readonly deliveryAttemptId: string;
      readonly attemptNumber: number;
      readonly fromAddress: string;
      readonly toAddress: string;
      readonly text: string;
    };

export interface Phase12TwilioDeliveryOptions {
  readonly accountSid: string;
  readonly apiKeySid: string;
  readonly servicePrincipalId: string;
  readonly maxOutboundAttempts: number;
  readonly jobMaxAttempts: number;
  readonly outboxMaxAttempts: number;
}

export class Phase12TwilioSmsDeliveryJobHandler implements JobHandler {
  readonly queueName: string;
  readonly jobType = "conversation.sms.deliver";
  readonly payloadVersion = 1;

  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly ids: IdGenerator,
    private readonly transport: TwilioSmsTransport,
    private readonly options: Phase12TwilioDeliveryOptions,
  ) {
    this.queueName = twilioSmsDeliveryQueueName(options);
  }

  async handle(
    job: ClaimedJob,
    actor: ActorContext,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    const requestedMessageId = parseTwilioDeliveryJob(job, this.queueName);
    const prepared = await this.prepare(actor, job, requestedMessageId);
    if (prepared.kind === "TERMINAL") {
      return {
        messageId: requestedMessageId,
        deliveryStatus: prepared.status,
        replayed: prepared.replayed,
      };
    }

    const result = await this.transport.send(
      {
        deliveryAttemptId: prepared.deliveryAttemptId,
        fromAddress: prepared.fromAddress,
        toAddress: prepared.toAddress,
        text: prepared.text,
        attemptNumber: prepared.attemptNumber,
      },
      signal,
    );
    const outcome = await this.recordTransportResult(
      actor,
      job,
      prepared,
      result,
    );
    if (outcome.retry) {
      throw applicationFailure({
        code: outcome.errorCode,
        category: "DEPENDENCY",
        retryable: true,
        safeMessage: "The SMS provider rejected a retryable delivery attempt",
      });
    }
    return {
      messageId: requestedMessageId,
      deliveryStatus: outcome.status,
      attemptNumber: prepared.attemptNumber,
      replayed: false,
    };
  }

  private prepare(
    actor: ActorContext,
    job: ClaimedJob,
    requestedMessageId: string,
  ): Promise<PreparedDelivery> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertJobLease(scope, job);
      let attempt = await loadLatestAttempt(scope, requestedMessageId);
      if (attempt === null)
        throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_MISSING");
      const sendFenceAuthorized = await lockSmsSendFence(
        scope,
        requestedMessageId,
        actor.principalId,
      );
      const delivery = await loadDelivery(scope, requestedMessageId);
      if (delivery === null)
        throw deliveryFailure("CHANNEL_DELIVERY_NOT_FOUND");
      if (job.partitionKey !== delivery.conversation_id) {
        throw deliveryFailure("CHANNEL_DELIVERY_JOB_INVALID");
      }
      if (
        attempt.conversation_id !== delivery.conversation_id ||
        attempt.channel_binding_id !== delivery.channel_binding_id ||
        delivery.channel_code !== "SMS" ||
        delivery.channel_binding_id === null ||
        delivery.contact_channel_address_id === null ||
        delivery.service_principal_id === null ||
        delivery.business_address === null ||
        delivery.address === null
      ) {
        throw deliveryFailure("CHANNEL_DELIVERY_BINDING_INVALID");
      }
      if (
        [
          "SENT",
          "DELIVERED",
          "READ",
          "SUPPRESSED",
          "CANCELLED",
          "RECONCILIATION_REQUIRED",
        ].includes(attempt.status)
      ) {
        return { kind: "TERMINAL", status: attempt.status, replayed: true };
      }
      if (attempt.status === "SENDING") {
        await holdForReconciliation(
          scope,
          actor,
          this.ids,
          this.options.outboxMaxAttempts,
          delivery,
          attempt,
          "PRIOR_SEND_OUTCOME_UNKNOWN",
        );
        await assertJobLease(scope, job);
        return {
          kind: "TERMINAL",
          status: "RECONCILIATION_REQUIRED",
          replayed: false,
        };
      }
      if (attempt.status === "FAILED") {
        if (
          !attempt.retryable ||
          attempt.attempt_number >= this.options.maxOutboundAttempts
        ) {
          return { kind: "TERMINAL", status: "FAILED", replayed: true };
        }
        assertPendingMessage(delivery);
        attempt = await createRetryAttempt(
          scope,
          this.ids,
          delivery,
          attempt,
          attempt.attempt_number + 1,
        );
      }
      // Infrastructure claims and physical provider attempts are deliberately
      // separate counters. A lease expiry or a failure before SEND_STARTED can
      // consume one or more job claims without consuming an SMS attempt. Only
      // an authoritative retryable provider rejection creates the next
      // delivery_attempt row.
      if (attempt.status !== "PENDING") {
        throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
      }
      assertPendingMessage(delivery);

      const authorityAllowsSend =
        actor.principalType === "SERVICE" &&
        actor.membershipRole === "SERVICE" &&
        actor.authenticationMethod === "API_KEY" &&
        actor.principalId === this.options.servicePrincipalId &&
        actor.principalId === delivery.service_principal_id &&
        delivery.provider_account_id === this.options.accountSid &&
        delivery.credential_reference === this.options.apiKeySid &&
        sendFenceAuthorized;
      if (!authorityAllowsSend) {
        await suppressDelivery(
          scope,
          actor,
          this.ids,
          this.options.outboxMaxAttempts,
          delivery,
          attempt,
          "CHANNEL_AUTHORITY_SUPPRESSED",
        );
        await assertJobLease(scope, job);
        return { kind: "TERMINAL", status: "SUPPRESSED", replayed: false };
      }

      if (
        delivery.body_text.trim().length === 0 ||
        Buffer.byteLength(delivery.body_text, "utf8") >
          TWILIO_SMS_MAX_TEXT_BYTES
      ) {
        await suppressDelivery(
          scope,
          actor,
          this.ids,
          this.options.outboxMaxAttempts,
          delivery,
          attempt,
          "CHANNEL_CONTENT_SUPPRESSED",
        );
        await assertJobLease(scope, job);
        return { kind: "TERMINAL", status: "SUPPRESSED", replayed: false };
      }

      const policyAllowsSend =
        delivery.binding_status === "ACTIVE" &&
        delivery.address_status === "ACTIVE" &&
        delivery.consent_status === "OPTED_IN" &&
        delivery.automation_mode === "AUTOPILOT" &&
        ["AI", "HYBRID"].includes(delivery.ownership) &&
        ["OPEN", "WAITING_CUSTOMER", "WAITING_INTERNAL"].includes(
          delivery.conversation_status,
        );
      if (!policyAllowsSend) {
        await suppressDelivery(
          scope,
          actor,
          this.ids,
          this.options.outboxMaxAttempts,
          delivery,
          attempt,
          "CHANNEL_POLICY_SUPPRESSED",
        );
        await assertJobLease(scope, job);
        return { kind: "TERMINAL", status: "SUPPRESSED", replayed: false };
      }

      const started = await sql`
        UPDATE conversation.delivery_attempts
        SET status = 'SENDING',
            started_at = pg_catalog.clock_timestamp(),
            retryable = false,
            error_code = NULL
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND delivery_attempt_id = ${attempt.delivery_attempt_id}::uuid
          AND status = 'PENDING'
      `.execute(tenantDatabase(scope));
      if (started.numAffectedRows !== 1n) {
        throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
      }
      const messageStarted = await sql`
        UPDATE conversation.messages
        SET delivery_status = 'SENDING'
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND message_id = ${delivery.message_id}::uuid
          AND delivery_status = 'PENDING'
      `.execute(tenantDatabase(scope));
      if (messageStarted.numAffectedRows !== 1n) {
        throw deliveryFailure("CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT", true);
      }
      await appendDeliveryEvent(scope, this.ids, {
        deliveryAttemptId: attempt.delivery_attempt_id,
        eventType: "SEND_STARTED",
        fromStatus: "PENDING",
        toStatus: "SENDING",
        failureCode: null,
      });
      await assertJobLease(scope, job);
      return {
        kind: "SEND",
        messageId: delivery.message_id,
        deliveryAttemptId: attempt.delivery_attempt_id,
        attemptNumber: attempt.attempt_number,
        fromAddress: delivery.business_address,
        toAddress: delivery.address,
        text: delivery.body_text,
      };
    });
  }

  private recordTransportResult(
    actor: ActorContext,
    job: ClaimedJob,
    prepared: Extract<PreparedDelivery, { readonly kind: "SEND" }>,
    result: TwilioSmsSendResult,
  ): Promise<{
    readonly status: MessageDeliveryStatus;
    readonly retry: boolean;
    readonly errorCode: string;
  }> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertJobLease(scope, job);
      const current = await sql<{
        status: MessageDeliveryStatus;
        provider_message_id: string | null;
      }>`
        SELECT status,
               provider_message_id
        FROM conversation.delivery_attempts
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND delivery_attempt_id = ${prepared.deliveryAttemptId}::uuid
        FOR UPDATE
      `.execute(tenantDatabase(scope));
      const currentAttempt = current.rows[0];
      if (
        currentAttempt !== undefined &&
        currentAttempt.status !== "PENDING" &&
        currentAttempt.status !== "SENDING"
      ) {
        if (
          result.kind === "ACCEPTED" &&
          currentAttempt.provider_message_id !== null &&
          currentAttempt.provider_message_id !== result.providerMessageId
        ) {
          await holdAcceptedProviderIdConflict(
            scope,
            actor,
            this.ids,
            this.options.outboxMaxAttempts,
            job,
            prepared,
            currentAttempt.status,
            currentAttempt.provider_message_id,
            result,
          );
          return {
            status: "RECONCILIATION_REQUIRED",
            retry: false,
            errorCode: "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT",
          };
        }
        // A signed delivery callback can commit while the provider response is
        // still in flight. Its monotonic state is authoritative, so completing
        // this job must neither overwrite that evidence nor report a false
        // failure that could provoke a resend.
        return {
          status: currentAttempt.status,
          retry: false,
          errorCode: "",
        };
      }
      if (currentAttempt?.status !== "SENDING") {
        throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
      }
      const responseFingerprint = sha256(result);
      if (result.kind === "ACCEPTED") {
        const accepted = await sql`
          UPDATE conversation.delivery_attempts
          SET status = 'SENT',
              provider_message_id = ${result.providerMessageId},
              provider_request_id = ${result.providerRequestId},
              provider_status = ${result.providerStatus},
              provider_response_fingerprint = ${responseFingerprint},
              accepted_at = pg_catalog.clock_timestamp(),
              completed_at = pg_catalog.clock_timestamp(),
              error_code = NULL,
              retryable = false
          WHERE workspace_id = ${scope.workspaceId}::uuid
            AND delivery_attempt_id = ${prepared.deliveryAttemptId}::uuid
            AND status = 'SENDING'
        `.execute(tenantDatabase(scope));
        if (accepted.numAffectedRows !== 1n) {
          throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
        }
        const messageAccepted = await sql`
          UPDATE conversation.messages
          SET delivery_status = 'SENT',
              provider_message_id = ${result.providerMessageId}
          WHERE workspace_id = ${scope.workspaceId}::uuid
            AND message_id = ${prepared.messageId}::uuid
            AND delivery_status = 'SENDING'
        `.execute(tenantDatabase(scope));
        if (messageAccepted.numAffectedRows !== 1n) {
          throw deliveryFailure(
            "CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT",
            true,
          );
        }
        await appendDeliveryEvent(scope, this.ids, {
          deliveryAttemptId: prepared.deliveryAttemptId,
          eventType: "SEND_ACCEPTED",
          fromStatus: "SENDING",
          toStatus: "SENT",
          failureCode: null,
          providerStatus: result.providerStatus,
        });
        await writeDeliveryEvidence(
          scope,
          actor,
          this.ids,
          this.options.outboxMaxAttempts,
          {
            action: "conversation.message.sent",
            eventType: "conversation.message.sent",
            messageId: prepared.messageId,
            attemptNumber: prepared.attemptNumber,
            status: "SENT",
          },
        );
        await assertJobLease(scope, job);
        return { status: "SENT", retry: false, errorCode: "" };
      }

      if (result.kind === "AMBIGUOUS") {
        const delivery = await loadDelivery(scope, prepared.messageId);
        const attempt = await loadLatestAttempt(scope, prepared.messageId);
        if (delivery === null || attempt === null) {
          throw deliveryFailure("CHANNEL_DELIVERY_NOT_FOUND");
        }
        await holdForReconciliation(
          scope,
          actor,
          this.ids,
          this.options.outboxMaxAttempts,
          delivery,
          attempt,
          result.errorCode,
          responseFingerprint,
          result.providerRequestId,
        );
        await assertJobLease(scope, job);
        return {
          status: "RECONCILIATION_REQUIRED",
          retry: false,
          errorCode: result.errorCode,
        };
      }

      const willRetry =
        result.retryable &&
        prepared.attemptNumber < this.options.maxOutboundAttempts &&
        job.attemptCount < this.options.jobMaxAttempts;
      const failed = await sql`
        UPDATE conversation.delivery_attempts
        SET status = 'FAILED',
            provider_request_id = ${result.providerRequestId},
            provider_response_fingerprint = ${responseFingerprint},
            error_code = ${result.errorCode},
            retryable = ${willRetry},
            completed_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND delivery_attempt_id = ${prepared.deliveryAttemptId}::uuid
          AND status = 'SENDING'
      `.execute(tenantDatabase(scope));
      if (failed.numAffectedRows !== 1n) {
        throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
      }
      const messageFailed = await sql`
        UPDATE conversation.messages
        SET delivery_status = ${willRetry ? "PENDING" : "FAILED"}
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND message_id = ${prepared.messageId}::uuid
          AND delivery_status = 'SENDING'
      `.execute(tenantDatabase(scope));
      if (messageFailed.numAffectedRows !== 1n) {
        throw deliveryFailure("CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT", true);
      }
      await appendDeliveryEvent(scope, this.ids, {
        deliveryAttemptId: prepared.deliveryAttemptId,
        eventType: "SEND_FAILED",
        fromStatus: "SENDING",
        toStatus: "FAILED",
        failureCode: result.errorCode,
      });
      await writeDeliveryEvidence(
        scope,
        actor,
        this.ids,
        this.options.outboxMaxAttempts,
        {
          action: willRetry
            ? "conversation.message.delivery_attempt_failed"
            : "conversation.message.failed",
          eventType: willRetry ? null : "conversation.message.failed",
          messageId: prepared.messageId,
          attemptNumber: prepared.attemptNumber,
          status: willRetry ? "PENDING" : "FAILED",
          failureCode: result.errorCode,
        },
      );
      await assertJobLease(scope, job);
      return {
        status: willRetry ? "PENDING" : "FAILED",
        retry: willRetry,
        errorCode: result.errorCode,
      };
    });
  }
}

async function lockSmsSendFence(
  scope: TenantScope,
  messageId: string,
  servicePrincipalId: string,
): Promise<boolean> {
  const result = await sql<{ authorized: boolean }>`
    SELECT conversation.lock_twilio_sms_send_fence(
      ${scope.workspaceId}::uuid,
      ${messageId}::uuid,
      ${servicePrincipalId}::uuid
    ) AS authorized
  `.execute(tenantDatabase(scope));
  return result.rows[0]?.authorized === true;
}

export function parseTwilioDeliveryJob(
  job: ClaimedJob,
  expectedQueueName: string,
): string {
  if (
    job.queueName !== expectedQueueName ||
    job.jobType !== "conversation.sms.deliver" ||
    job.payloadVersion !== 1 ||
    Object.keys(job.payload).length !== 1 ||
    typeof job.payload["messageId"] !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      job.payload["messageId"],
    ) ||
    job.partitionKey.trim().length === 0
  ) {
    throw deliveryFailure("CHANNEL_DELIVERY_JOB_INVALID");
  }
  return job.payload["messageId"];
}

function assertPendingMessage(delivery: DeliveryRow): void {
  if (
    delivery.message_delivery_status !== "PENDING" ||
    delivery.message_provider_id !== null
  ) {
    throw deliveryFailure("CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT");
  }
}

async function loadDelivery(
  scope: TenantScope,
  requestedMessageId: string,
): Promise<DeliveryRow | null> {
  const result = await sql<DeliveryRow>`
    SELECT message.message_id,
           message.conversation_id,
           message.body_text,
           message.delivery_status AS message_delivery_status,
           message.provider_message_id AS message_provider_id,
           conversation.ownership,
           conversation.automation_mode,
           conversation.status AS conversation_status,
           conversation.channel_code,
           conversation.channel_binding_id,
           conversation.contact_channel_address_id,
           binding.status AS binding_status,
           binding.provider_account_id,
           binding.credential_reference,
           binding.service_principal_id,
           binding.business_address,
           address.address,
           address.status AS address_status,
           address.consent_status
    FROM conversation.messages AS message
    JOIN conversation.conversations AS conversation
      ON conversation.workspace_id = message.workspace_id
     AND conversation.conversation_id = message.conversation_id
    LEFT JOIN conversation.channel_bindings AS binding
      ON binding.workspace_id = conversation.workspace_id
     AND binding.channel_binding_id = conversation.channel_binding_id
    LEFT JOIN conversation.contact_channel_addresses AS address
      ON address.workspace_id = conversation.workspace_id
     AND address.channel_binding_id = conversation.channel_binding_id
     AND address.contact_channel_address_id =
         conversation.contact_channel_address_id
     AND address.contact_id = conversation.contact_id
    WHERE message.workspace_id = ${scope.workspaceId}::uuid
      AND message.message_id = ${requestedMessageId}::uuid
      AND message.direction = 'OUTBOUND'
    FOR UPDATE OF message, conversation
  `.execute(tenantDatabase(scope));
  return result.rows[0] ?? null;
}

async function loadLatestAttempt(
  scope: TenantScope,
  requestedMessageId: string,
): Promise<AttemptRow | null> {
  const result = await sql<AttemptRow>`
    SELECT delivery_attempt_id,
           conversation_id,
           channel_binding_id,
           attempt_number,
           logical_idempotency_key,
           provider_message_id,
           status,
           retryable
    FROM conversation.delivery_attempts
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND message_id = ${requestedMessageId}::uuid
    ORDER BY attempt_number DESC
    LIMIT 1
    FOR UPDATE
  `.execute(tenantDatabase(scope));
  return result.rows[0] ?? null;
}

async function createRetryAttempt(
  scope: TenantScope,
  ids: IdGenerator,
  delivery: DeliveryRow,
  previous: AttemptRow,
  attemptNumber: number,
): Promise<AttemptRow> {
  if (delivery.channel_binding_id === null) {
    throw deliveryFailure("CHANNEL_DELIVERY_BINDING_INVALID");
  }
  const deliveryAttemptId = ids.next();
  await sql`
    INSERT INTO conversation.delivery_attempts (
      workspace_id,
      delivery_attempt_id,
      conversation_id,
      message_id,
      channel_binding_id,
      attempt_number,
      logical_idempotency_key,
      status
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${deliveryAttemptId}::uuid,
      ${delivery.conversation_id}::uuid,
      ${delivery.message_id}::uuid,
      ${delivery.channel_binding_id}::uuid,
      ${attemptNumber},
      ${previous.logical_idempotency_key},
      'PENDING'
    )
  `.execute(tenantDatabase(scope));
  await appendDeliveryEvent(scope, ids, {
    deliveryAttemptId,
    eventType: "ATTEMPT_CREATED",
    fromStatus: null,
    toStatus: "PENDING",
    failureCode: null,
  });
  return {
    delivery_attempt_id: deliveryAttemptId,
    conversation_id: delivery.conversation_id,
    channel_binding_id: delivery.channel_binding_id,
    attempt_number: attemptNumber,
    logical_idempotency_key: previous.logical_idempotency_key,
    provider_message_id: null,
    status: "PENDING",
    retryable: false,
  };
}

async function suppressDelivery(
  scope: TenantScope,
  actor: ActorContext,
  ids: IdGenerator,
  outboxMaxAttempts: number,
  delivery: DeliveryRow,
  attempt: AttemptRow,
  failureCode:
    | "CHANNEL_AUTHORITY_SUPPRESSED"
    | "CHANNEL_CONTENT_SUPPRESSED"
    | "CHANNEL_POLICY_SUPPRESSED",
): Promise<void> {
  const suppressed = await sql`
    UPDATE conversation.delivery_attempts
    SET status = 'SUPPRESSED',
        started_at = COALESCE(started_at, pg_catalog.clock_timestamp()),
        completed_at = pg_catalog.clock_timestamp(),
        error_code = ${failureCode},
        retryable = false
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND delivery_attempt_id = ${attempt.delivery_attempt_id}::uuid
      AND status = 'PENDING'
  `.execute(tenantDatabase(scope));
  if (suppressed.numAffectedRows !== 1n) {
    throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
  }
  const messageSuppressed = await sql`
    UPDATE conversation.messages
    SET delivery_status = 'SUPPRESSED'
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND message_id = ${delivery.message_id}::uuid
      AND delivery_status = 'PENDING'
  `.execute(tenantDatabase(scope));
  if (messageSuppressed.numAffectedRows !== 1n) {
    throw deliveryFailure("CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT", true);
  }
  await appendDeliveryEvent(scope, ids, {
    deliveryAttemptId: attempt.delivery_attempt_id,
    eventType: "SEND_SUPPRESSED",
    fromStatus: "PENDING",
    toStatus: "SUPPRESSED",
    failureCode,
  });
  await writeDeliveryEvidence(scope, actor, ids, outboxMaxAttempts, {
    action: "conversation.message.suppressed",
    eventType: "conversation.message.suppressed",
    messageId: delivery.message_id,
    attemptNumber: attempt.attempt_number,
    status: "SUPPRESSED",
    failureCode,
  });
}

async function holdForReconciliation(
  scope: TenantScope,
  actor: ActorContext,
  ids: IdGenerator,
  outboxMaxAttempts: number,
  delivery: DeliveryRow,
  attempt: AttemptRow,
  errorCode: string,
  responseFingerprint: string | null = null,
  providerRequestId: string | null = null,
): Promise<void> {
  const held = await sql`
    UPDATE conversation.delivery_attempts
    SET status = 'RECONCILIATION_REQUIRED',
        started_at = COALESCE(started_at, pg_catalog.clock_timestamp()),
        completed_at = pg_catalog.clock_timestamp(),
        provider_request_id = ${providerRequestId},
        provider_response_fingerprint = ${responseFingerprint},
        error_code = ${errorCode},
        retryable = false
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND delivery_attempt_id = ${attempt.delivery_attempt_id}::uuid
      AND status = 'SENDING'
  `.execute(tenantDatabase(scope));
  if (held.numAffectedRows !== 1n) {
    throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
  }
  const messageHeld = await sql`
    UPDATE conversation.messages
    SET delivery_status = 'RECONCILIATION_REQUIRED'
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND message_id = ${delivery.message_id}::uuid
      AND delivery_status = 'SENDING'
  `.execute(tenantDatabase(scope));
  if (messageHeld.numAffectedRows !== 1n) {
    throw deliveryFailure("CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT", true);
  }
  await appendDeliveryEvent(scope, ids, {
    deliveryAttemptId: attempt.delivery_attempt_id,
    eventType: "RECONCILIATION_REQUIRED",
    fromStatus: "SENDING",
    toStatus: "RECONCILIATION_REQUIRED",
    failureCode: errorCode,
  });
  await writeDeliveryEvidence(scope, actor, ids, outboxMaxAttempts, {
    action: "conversation.message.reconciliation_required",
    eventType: "conversation.message.reconciliation_required",
    messageId: delivery.message_id,
    attemptNumber: attempt.attempt_number,
    status: "RECONCILIATION_REQUIRED",
    failureCode: errorCode,
  });
}

async function holdAcceptedProviderIdConflict(
  scope: TenantScope,
  actor: ActorContext,
  ids: IdGenerator,
  outboxMaxAttempts: number,
  job: ClaimedJob,
  prepared: Extract<PreparedDelivery, { readonly kind: "SEND" }>,
  currentStatus: MessageDeliveryStatus,
  currentProviderMessageId: string,
  result: Extract<TwilioSmsSendResult, { readonly kind: "ACCEPTED" }>,
): Promise<void> {
  const failureCode = "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT";
  const responseFingerprint = sha256(result);
  const held = await sql`
    UPDATE conversation.delivery_attempts
    SET status = 'RECONCILIATION_REQUIRED',
        conflicting_provider_message_id = ${result.providerMessageId},
        provider_request_id = ${result.providerRequestId},
        provider_response_fingerprint = ${responseFingerprint},
        error_code = ${failureCode},
        retryable = false,
        completed_at = pg_catalog.clock_timestamp()
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND delivery_attempt_id = ${prepared.deliveryAttemptId}::uuid
      AND status = ${currentStatus}
      AND provider_message_id = ${currentProviderMessageId}
  `.execute(tenantDatabase(scope));
  if (held.numAffectedRows !== 1n) {
    throw deliveryFailure("CHANNEL_DELIVERY_ATTEMPT_CONFLICT", true);
  }
  const messageHeld = await sql`
    UPDATE conversation.messages
    SET delivery_status = 'RECONCILIATION_REQUIRED'
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND message_id = ${prepared.messageId}::uuid
      AND delivery_status = ${currentStatus}
      AND provider_message_id = ${currentProviderMessageId}
  `.execute(tenantDatabase(scope));
  if (messageHeld.numAffectedRows !== 1n) {
    throw deliveryFailure("CHANNEL_DELIVERY_MESSAGE_STATE_CONFLICT", true);
  }
  await appendDeliveryEvent(scope, ids, {
    deliveryAttemptId: prepared.deliveryAttemptId,
    eventType: "RECONCILIATION_REQUIRED",
    fromStatus: currentStatus,
    toStatus: "RECONCILIATION_REQUIRED",
    failureCode,
  });
  await writeDeliveryEvidence(scope, actor, ids, outboxMaxAttempts, {
    action: "conversation.message.reconciliation_required",
    eventType: "conversation.message.reconciliation_required",
    messageId: prepared.messageId,
    attemptNumber: prepared.attemptNumber,
    status: "RECONCILIATION_REQUIRED",
    failureCode,
  });
  await assertJobLease(scope, job);
}

async function appendDeliveryEvent(
  scope: TenantScope,
  ids: IdGenerator,
  input: {
    readonly deliveryAttemptId: string;
    readonly eventType: string;
    readonly fromStatus: MessageDeliveryStatus | null;
    readonly toStatus: MessageDeliveryStatus;
    readonly failureCode: string | null;
    readonly providerStatus?: string;
  },
): Promise<void> {
  await sql`
    INSERT INTO conversation.delivery_events (
      workspace_id,
      delivery_event_id,
      delivery_attempt_id,
      event_number,
      event_type,
      from_status,
      to_status,
      provider_status,
      failure_code
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${ids.next()}::uuid,
      ${input.deliveryAttemptId}::uuid,
      (
        SELECT COALESCE(MAX(event_number), 0) + 1
        FROM conversation.delivery_events
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND delivery_attempt_id = ${input.deliveryAttemptId}::uuid
      ),
      ${input.eventType},
      ${input.fromStatus},
      ${input.toStatus},
      ${input.providerStatus ?? null},
      ${input.failureCode}
    )
  `.execute(tenantDatabase(scope));
}

async function writeDeliveryEvidence(
  scope: TenantScope,
  actor: ActorContext,
  ids: IdGenerator,
  outboxMaxAttempts: number,
  input: {
    readonly action: string;
    readonly eventType: string | null;
    readonly messageId: string;
    readonly attemptNumber: number;
    readonly status: MessageDeliveryStatus;
    readonly failureCode?: string;
  },
): Promise<void> {
  const afterState = {
    deliveryStatus: input.status,
    attemptNumber: input.attemptNumber,
    ...(input.failureCode === undefined
      ? {}
      : { failureCode: input.failureCode }),
  };
  await sql`
    INSERT INTO audit.audit_events (
      workspace_id,
      actor_type,
      actor_principal_id,
      action,
      target_type,
      target_id,
      request_id,
      correlation_id,
      after_state,
      metadata
    ) VALUES (
      ${scope.workspaceId}::uuid,
      'WORKER',
      ${actor.principalId}::uuid,
      ${input.action},
      'conversation_message',
      ${input.messageId},
      ${actor.requestId},
      ${actor.requestId},
      ${JSON.stringify(afterState)}::jsonb,
      ${JSON.stringify({ traceId: actor.traceId })}::jsonb
    )
  `.execute(tenantDatabase(scope));
  if (input.eventType === null) return;
  const eventId = ids.next();
  await sql`
    INSERT INTO infra.outbox_events (
      workspace_id,
      event_id,
      event_version,
      event_type,
      aggregate_type,
      aggregate_id,
      aggregate_version,
      trace_id,
      correlation_id,
      payload,
      dedupe_key,
      max_attempts
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${eventId}::uuid,
      1,
      ${input.eventType},
      'conversation_message',
      ${input.messageId},
      ${input.attemptNumber}::bigint,
      ${actor.traceId},
      ${actor.requestId},
      ${JSON.stringify({
        messageId: input.messageId,
        deliveryStatus: input.status,
        attemptNumber: input.attemptNumber,
        ...(input.failureCode === undefined
          ? {}
          : { failureCode: input.failureCode }),
      })}::jsonb,
      ${`${input.eventType}:${input.messageId}:${input.attemptNumber}`},
      ${outboxMaxAttempts}
    )
  `.execute(tenantDatabase(scope));
}

async function assertJobLease(
  scope: TenantScope,
  job: ClaimedJob,
): Promise<void> {
  await sql`
    SELECT infra.assert_job_lease(
      ${scope.workspaceId}::uuid,
      ${job.jobId}::uuid,
      ${job.leaseOwner},
      ${job.leaseVersion}::bigint
    )
  `.execute(tenantDatabase(scope));
}

function deliveryFailure(code: string, retryable = false): Error {
  return applicationFailure({
    code,
    category: retryable ? "DEPENDENCY" : "CONFLICT",
    retryable,
    safeMessage: "The SMS delivery could not be processed",
  });
}
