import { sql } from "kysely";

import {
  tenantDatabase,
  type PostgresConnection,
} from "@durbash/infra/postgres";
import {
  applicationFailure,
  principalId,
  sha256,
  workspaceId,
  type ActorContext,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import {
  applyTwilioDeliveryStatus,
  type MessageDeliveryStatus,
  type NormalizedTwilioDeliveryEvent,
  type NormalizedTwilioInboundSms,
  type TwilioWebhookPersistence,
  type TwilioWebhookRequestContext,
  type TwilioWebhookResult,
} from "../channel/index.js";

interface ResolvedTwilioBindingRow {
  readonly workspace_id: string;
  readonly channel_binding_id: string;
  readonly service_principal_id: string;
  readonly agent_id: string;
}

interface ActiveTwilioBindingRow extends ResolvedTwilioBindingRow {
  readonly permissions: string[];
  readonly permissions_version: string | number;
  readonly agent_config_version_id: string;
  readonly model_provider: string;
  readonly model_name: string;
  readonly config: Record<string, unknown>;
}

interface ContactChannelAddressRow {
  readonly contact_channel_address_id: string;
  readonly contact_id: string;
  readonly consent_status: "UNKNOWN" | "OPTED_IN" | "OPTED_OUT";
}

interface ProviderEventRow {
  readonly provider_event_id: string;
  readonly channel_binding_id: string;
  readonly event_kind: "INBOUND_MESSAGE" | "DELIVERY_STATUS";
  readonly provider_message_id: string | null;
  readonly source_address_e164: string | null;
  readonly payload_fingerprint: string;
  readonly processing_status: "RECEIVED" | "PROCESSED" | "IGNORED" | "FAILED";
}

interface SmsConversationRow {
  readonly conversation_id: string;
  readonly contact_channel_address_id: string;
  readonly contact_id: string;
  readonly agent_id: string;
  readonly status: string;
  readonly ownership: string;
  readonly automation_mode: string;
  readonly last_message_sequence: string | number;
  readonly version: string | number;
}

interface DeliveryAttemptCallbackRow {
  readonly delivery_attempt_id: string;
  readonly message_id: string;
  readonly conversation_id: string;
  readonly expected_to_address: string;
  readonly status: MessageDeliveryStatus;
  readonly provider_message_id: string | null;
  readonly conflicting_provider_message_id: string | null;
  readonly provider_response_fingerprint: string | null;
  readonly error_code: string | null;
}

export interface PostgresTwilioWebhookOptions {
  readonly jobMaxAttempts: number;
  readonly outboxMaxAttempts: number;
  readonly modelProvider: string;
  readonly modelName: string;
  /** Internal deterministic-evaluation isolation; never sourced from runtime config. */
  readonly agentTurnQueueName?: string;
}

interface ValidatedPostgresTwilioWebhookOptions extends Omit<
  PostgresTwilioWebhookOptions,
  "agentTurnQueueName"
> {
  readonly agentTurnQueueName: string;
}

interface ProviderEventIdentity {
  readonly eventKind: "INBOUND_MESSAGE" | "DELIVERY_STATUS";
  readonly providerEventKey: string;
  readonly providerMessageId: string;
  readonly providerAccountId: string;
  readonly sourceAddress: string;
  readonly payloadFingerprint: string;
}

type ProviderEventReservation =
  | { readonly kind: "NEW"; readonly providerEventId: string }
  | {
      readonly kind: "REPLAY";
      readonly providerEventId: string;
      readonly result: TwilioWebhookResult;
    };

const ACTIVE_RUN_LIMITS = Object.freeze({
  maxModelCalls: 3,
  maxToolCalls: 4,
  maxTotalSteps: 6,
  maxInvalidOutputRepairs: 1,
  maxProviderRetries: 1,
  maxRunDurationMs: 30_000,
  maxContextTokens: 4_000,
  maxOutputTokens: 1_000,
  parallelTools: false,
});

export function resolveTwilioWebhookAgentTurnQueueName(value: unknown): string {
  const queueName = value === undefined ? "agent-turns" : value;
  if (
    typeof queueName !== "string" ||
    queueName.trim() !== queueName ||
    queueName.length === 0 ||
    queueName.length > 128 ||
    !/^[a-z0-9][a-z0-9._-]*$/u.test(queueName)
  ) {
    throw new Error("Agent-turn queue name is invalid");
  }
  return queueName;
}

export class PostgresTwilioWebhookPersistence implements TwilioWebhookPersistence {
  private readonly options: ValidatedPostgresTwilioWebhookOptions;

  constructor(
    private readonly connection: PostgresConnection,
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly ids: IdGenerator,
    options: PostgresTwilioWebhookOptions,
  ) {
    this.options = Object.freeze({
      jobMaxAttempts: options.jobMaxAttempts,
      outboxMaxAttempts: options.outboxMaxAttempts,
      modelProvider: options.modelProvider,
      modelName: options.modelName,
      agentTurnQueueName: resolveTwilioWebhookAgentTurnQueueName(
        options.agentTurnQueueName,
      ),
    });
  }

  async persistInbound(
    event: NormalizedTwilioInboundSms,
    context: TwilioWebhookRequestContext,
  ): Promise<TwilioWebhookResult> {
    const binding = await this.resolveBinding(
      event.providerAccountId,
      event.toAddress,
    );
    const provisionalActor = webhookActor(binding, context, [], 1);
    return await this.unitOfWork.withActor(provisionalActor, async (scope) => {
      const activeBinding = await this.requireActiveBinding(
        scope,
        binding,
        event.providerAccountId,
        event.toAddress,
        false,
      );
      const actor = webhookActor(
        binding,
        context,
        activeBinding.permissions,
        Number(activeBinding.permissions_version),
      );
      const receipt = await this.reserveProviderEvent(scope, binding, {
        eventKind: event.eventKind,
        providerEventKey: event.providerEventKey,
        providerMessageId: event.providerMessageId,
        providerAccountId: event.providerAccountId,
        sourceAddress: event.fromAddress,
        payloadFingerprint: event.payloadFingerprint,
      });
      if (receipt.kind === "REPLAY") return receipt.result;

      const address = await this.findActiveContactAddress(
        scope,
        binding.channel_binding_id,
        binding.service_principal_id,
        event.fromAddress,
      );
      if (address === null) {
        await this.finishProviderEvent(
          scope,
          receipt.providerEventId,
          "IGNORED",
          null,
          null,
        );
        await this.writeAudit(scope, actor, {
          action: "channel.sms.inbound_ignored",
          targetType: "provider_event",
          targetId: receipt.providerEventId,
          state: {
            providerEventId: receipt.providerEventId,
            channelBindingId: binding.channel_binding_id,
            reasonCode: "CONTACT_ADDRESS_NOT_PROVISIONED",
          },
        });
        await this.writeOutbox(scope, actor, {
          eventType: "channel.sms.inbound_ignored",
          aggregateType: "provider_event",
          aggregateId: receipt.providerEventId,
          payload: {
            providerEventId: receipt.providerEventId,
            channelBindingId: binding.channel_binding_id,
          },
        });
        return { outcome: "IGNORED", replayed: false };
      }

      const threadKey = `twilio-sms:${sha256({
        channelBindingId: binding.channel_binding_id,
        contactChannelAddressId: address.contact_channel_address_id,
      })}`;
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended(${threadKey}, 0)
        )
      `.execute(tenantDatabase(scope));
      const conversation = await this.findOrCreateConversation(
        scope,
        actor,
        binding,
        address,
        threadKey,
      );
      const nextSequence = Number(conversation.last_message_sequence) + 1;
      const admittedConversationVersion = Number(conversation.version) + 1;
      const messageIdentifier = this.ids.next();
      await sql`
        UPDATE conversation.conversations
        SET last_message_sequence = ${nextSequence}::bigint,
            version = version + 1
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND conversation_id = ${conversation.conversation_id}::uuid
      `.execute(tenantDatabase(scope));
      await sql`
        INSERT INTO conversation.messages (
          workspace_id,
          message_id,
          conversation_id,
          sequence_number,
          direction,
          sender_type,
          body_text,
          content,
          channel_message_key,
          provider_message_id,
          status
        ) VALUES (
          ${scope.workspaceId}::uuid,
          ${messageIdentifier}::uuid,
          ${conversation.conversation_id}::uuid,
          ${nextSequence}::bigint,
          'INBOUND',
          'CUSTOMER',
          ${event.text},
          ${JSON.stringify({ format: "PLAIN_TEXT", channel: "SMS" })}::jsonb,
          ${event.providerMessageId},
          ${event.providerMessageId},
          'PERSISTED'
        )
      `.execute(tenantDatabase(scope));

      const policy = activeRunPolicy(activeBinding.config);
      const eligible =
        address.consent_status === "OPTED_IN" &&
        activeBinding.permissions.includes("job:execute") &&
        conversation.automation_mode === "AUTOPILOT" &&
        ["AI", "HYBRID"].includes(conversation.ownership) &&
        ["OPEN", "WAITING_CUSTOMER", "WAITING_INTERNAL"].includes(
          conversation.status,
        ) &&
        activeBinding.model_provider === this.options.modelProvider &&
        activeBinding.model_name === this.options.modelName &&
        policy !== null;
      let createdAgentRunId: string | null = null;
      if (eligible && policy !== null) {
        createdAgentRunId = await this.createAgentRun(
          scope,
          actor,
          activeBinding,
          policy,
          conversation.conversation_id,
          messageIdentifier,
          nextSequence,
          admittedConversationVersion,
        );
      }

      await this.finishProviderEvent(
        scope,
        receipt.providerEventId,
        "PROCESSED",
        conversation.conversation_id,
        messageIdentifier,
      );
      await this.writeAudit(scope, actor, {
        action: "channel.sms.inbound_received",
        targetType: "message",
        targetId: messageIdentifier,
        state: {
          providerEventId: receipt.providerEventId,
          channelBindingId: binding.channel_binding_id,
          conversationId: conversation.conversation_id,
          messageId: messageIdentifier,
          ...(createdAgentRunId === null
            ? { autonomousRunCreated: false }
            : {
                autonomousRunCreated: true,
                agentRunId: createdAgentRunId,
              }),
        },
      });
      await this.writeOutbox(scope, actor, {
        eventType: "channel.sms.inbound_received",
        aggregateType: "conversation",
        aggregateId: conversation.conversation_id,
        aggregateVersion: nextSequence,
        payload: {
          providerEventId: receipt.providerEventId,
          channelBindingId: binding.channel_binding_id,
          conversationId: conversation.conversation_id,
          messageId: messageIdentifier,
          ...(createdAgentRunId === null
            ? {}
            : { agentRunId: createdAgentRunId }),
        },
      });
      return { outcome: "PROCESSED", replayed: false };
    });
  }

  async persistDeliveryStatus(
    deliveryAttemptId: string,
    event: NormalizedTwilioDeliveryEvent,
    context: TwilioWebhookRequestContext,
  ): Promise<TwilioWebhookResult> {
    const binding = await this.resolveBinding(
      event.providerAccountId,
      event.fromAddress,
    );
    const provisionalActor = webhookActor(binding, context, [], 1);
    return await this.unitOfWork.withActor(provisionalActor, async (scope) => {
      const activeBinding = await this.requireActiveBinding(
        scope,
        binding,
        event.providerAccountId,
        event.fromAddress,
        true,
      );
      const actor = webhookActor(
        binding,
        context,
        activeBinding.permissions,
        Number(activeBinding.permissions_version),
      );
      const receiptIdentity = bindDeliveryCallbackReceiptIdentity(
        deliveryAttemptId,
        event,
      );
      const receipt = await this.reserveProviderEvent(scope, binding, {
        eventKind: event.eventKind,
        providerEventKey: receiptIdentity.providerEventKey,
        providerMessageId: event.providerMessageId,
        providerAccountId: event.providerAccountId,
        sourceAddress: event.fromAddress,
        payloadFingerprint: receiptIdentity.payloadFingerprint,
      });
      if (receipt.kind === "REPLAY") return receipt.result;

      const attemptResult = await sql<DeliveryAttemptCallbackRow>`
        SELECT attempt.delivery_attempt_id,
               attempt.message_id,
               message.conversation_id,
               address.address AS expected_to_address,
               attempt.status,
               attempt.provider_message_id,
               attempt.conflicting_provider_message_id,
               attempt.provider_response_fingerprint,
               attempt.error_code
        FROM conversation.delivery_attempts AS attempt
        JOIN conversation.messages AS message
          ON message.workspace_id = attempt.workspace_id
         AND message.message_id = attempt.message_id
        JOIN conversation.conversations AS conversation
          ON conversation.workspace_id = message.workspace_id
         AND conversation.conversation_id = message.conversation_id
         AND conversation.channel_binding_id = attempt.channel_binding_id
        JOIN conversation.contact_channel_addresses AS address
          ON address.workspace_id = conversation.workspace_id
         AND address.contact_channel_address_id =
             conversation.contact_channel_address_id
         AND address.channel_binding_id = attempt.channel_binding_id
         AND address.contact_id = conversation.contact_id
        WHERE attempt.workspace_id = ${scope.workspaceId}::uuid
          AND attempt.delivery_attempt_id = ${deliveryAttemptId}::uuid
          AND attempt.channel_binding_id = ${binding.channel_binding_id}::uuid
        FOR UPDATE OF attempt, message
      `.execute(tenantDatabase(scope));
      const attempt = attemptResult.rows[0];
      if (
        attempt === undefined ||
        (event.toAddress !== null &&
          event.toAddress !== attempt.expected_to_address)
      ) {
        await this.finishProviderEvent(
          scope,
          receipt.providerEventId,
          "IGNORED",
          null,
          null,
        );
        await this.writeCallbackEvidence(scope, actor, binding, {
          providerEventId: receipt.providerEventId,
          outcome: "IGNORED",
          deliveryAttemptId,
          conversationId: null,
          messageId: null,
        });
        return { outcome: "IGNORED", replayed: false };
      }

      // Twilio receives the attempt-specific callback URL only after the worker
      // has durably committed SENDING. Even if a malformed-but-schema-valid
      // PENDING row already carries provider identity, the callback cannot be
      // evidence for that attempt and must not enter any identity conflict path.
      if (attempt.status === "PENDING") {
        return await this.ignorePendingDeliveryStatus(
          scope,
          actor,
          binding,
          receipt.providerEventId,
          attempt,
          event,
        );
      }

      const providerMessageOwnedElsewhere =
        await this.providerMessageBelongsToAnotherMessage(
          scope,
          deliveryAttemptId,
          attempt.message_id,
          event.providerMessageId,
        );
      if (providerMessageOwnedElsewhere) {
        await this.finishProviderEvent(
          scope,
          receipt.providerEventId,
          "IGNORED",
          null,
          null,
        );
        await this.writeCallbackEvidence(scope, actor, binding, {
          providerEventId: receipt.providerEventId,
          outcome: "IGNORED",
          deliveryAttemptId,
          conversationId: null,
          messageId: null,
        });
        return { outcome: "IGNORED", replayed: false };
      }

      const identityConflictHeld =
        attempt.status === "RECONCILIATION_REQUIRED" &&
        attempt.error_code === "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT" &&
        attempt.conflicting_provider_message_id !== null;
      if (
        !identityConflictHeld &&
        attempt.provider_message_id !== null &&
        attempt.provider_message_id !== event.providerMessageId &&
        attempt.provider_response_fingerprint !== null
      ) {
        await this.holdCallbackProviderIdentityConflict(
          scope,
          attempt,
          receipt.providerEventId,
          event,
        );
        await this.finishProviderEvent(
          scope,
          receipt.providerEventId,
          "PROCESSED",
          attempt.conversation_id,
          attempt.message_id,
        );
        await this.writeCallbackEvidence(scope, actor, binding, {
          providerEventId: receipt.providerEventId,
          outcome: "PROCESSED",
          deliveryAttemptId: attempt.delivery_attempt_id,
          conversationId: attempt.conversation_id,
          messageId: attempt.message_id,
          failureCode: "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT",
        });
        await this.writeCallbackReconciliationEvidence(
          scope,
          actor,
          binding,
          receipt.providerEventId,
          attempt,
        );
        return { outcome: "PROCESSED", replayed: false };
      }
      if (
        !identityConflictHeld &&
        attempt.provider_message_id !== null &&
        attempt.provider_message_id !== event.providerMessageId
      ) {
        await this.finishProviderEvent(
          scope,
          receipt.providerEventId,
          "IGNORED",
          null,
          null,
        );
        await this.writeCallbackEvidence(scope, actor, binding, {
          providerEventId: receipt.providerEventId,
          outcome: "IGNORED",
          deliveryAttemptId,
          conversationId: null,
          messageId: null,
        });
        return { outcome: "IGNORED", replayed: false };
      }
      const transition = identityConflictHeld
        ? ({
            outcome: "IGNORED_STALE",
            nextStatus: "RECONCILIATION_REQUIRED",
          } as const)
        : applyTwilioDeliveryStatus(attempt.status, event.providerStatus);
      const failureCode = identityConflictHeld
        ? "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT"
        : callbackFailureCode(transition.nextStatus, event.errorCode);
      if (transition.outcome === "APPLIED") {
        await sql`
          UPDATE conversation.delivery_attempts
          SET provider_message_id = COALESCE(
                  provider_message_id,
                  ${event.providerMessageId}
              ),
              provider_status = ${event.providerStatus},
              status = ${transition.nextStatus},
              error_code = ${failureCode},
              retryable = false,
              started_at = COALESCE(
                started_at,
                pg_catalog.clock_timestamp()
              ),
              accepted_at = CASE
                WHEN ${transition.nextStatus} IN ('SENT', 'DELIVERED', 'READ')
                  THEN COALESCE(accepted_at, pg_catalog.clock_timestamp())
                ELSE accepted_at
              END,
              completed_at = CASE
                WHEN ${transition.nextStatus} IN (
                  'DELIVERED', 'READ', 'FAILED', 'CANCELLED'
                ) THEN COALESCE(completed_at, pg_catalog.clock_timestamp())
                ELSE completed_at
              END
          WHERE workspace_id = ${scope.workspaceId}::uuid
            AND delivery_attempt_id = ${attempt.delivery_attempt_id}::uuid
        `.execute(tenantDatabase(scope));
        await sql`
          UPDATE conversation.messages
          SET provider_message_id = COALESCE(
                  provider_message_id,
                  ${event.providerMessageId}
              ),
              delivery_status = ${transition.nextStatus}
          WHERE workspace_id = ${scope.workspaceId}::uuid
            AND message_id = ${attempt.message_id}::uuid
        `.execute(tenantDatabase(scope));
      }

      const eventNumber = await this.nextDeliveryEventNumber(
        scope,
        attempt.delivery_attempt_id,
      );
      await sql`
        INSERT INTO conversation.delivery_events (
          workspace_id,
          delivery_event_id,
          delivery_attempt_id,
          event_number,
          event_type,
          from_status,
          to_status,
          provider_event_id,
          provider_status,
          failure_code
        ) VALUES (
          ${scope.workspaceId}::uuid,
          ${this.ids.next()}::uuid,
          ${attempt.delivery_attempt_id}::uuid,
          ${eventNumber},
          ${
            transition.outcome === "APPLIED"
              ? "DELIVERY_STATUS_APPLIED"
              : "CALLBACK_IGNORED"
          },
          ${attempt.status},
          ${transition.nextStatus},
          ${receipt.providerEventId}::uuid,
          ${event.providerStatus},
          ${failureCode}
        )
      `.execute(tenantDatabase(scope));
      const processingStatus =
        transition.outcome === "APPLIED" ? "PROCESSED" : "IGNORED";
      await this.finishProviderEvent(
        scope,
        receipt.providerEventId,
        processingStatus,
        attempt.conversation_id,
        attempt.message_id,
      );
      await this.writeCallbackEvidence(scope, actor, binding, {
        providerEventId: receipt.providerEventId,
        outcome: processingStatus,
        deliveryAttemptId: attempt.delivery_attempt_id,
        conversationId: attempt.conversation_id,
        messageId: attempt.message_id,
      });
      return {
        outcome: processingStatus,
        replayed: false,
      };
    });
  }

  private async ignorePendingDeliveryStatus(
    scope: TenantScope,
    actor: ActorContext,
    binding: ResolvedTwilioBindingRow,
    providerEventId: string,
    attempt: DeliveryAttemptCallbackRow,
    event: NormalizedTwilioDeliveryEvent,
  ): Promise<TwilioWebhookResult> {
    if (attempt.status !== "PENDING") {
      throw webhookPersistenceInvariantFailure();
    }
    const eventNumber = await this.nextDeliveryEventNumber(
      scope,
      attempt.delivery_attempt_id,
    );
    await sql`
      INSERT INTO conversation.delivery_events (
        workspace_id,
        delivery_event_id,
        delivery_attempt_id,
        event_number,
        event_type,
        from_status,
        to_status,
        provider_event_id,
        provider_status
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${this.ids.next()}::uuid,
        ${attempt.delivery_attempt_id}::uuid,
        ${eventNumber},
        'CALLBACK_IGNORED',
        'PENDING',
        'PENDING',
        ${providerEventId}::uuid,
        ${event.providerStatus}
      )
    `.execute(tenantDatabase(scope));
    await this.finishProviderEvent(
      scope,
      providerEventId,
      "IGNORED",
      attempt.conversation_id,
      attempt.message_id,
    );
    await this.writeCallbackEvidence(scope, actor, binding, {
      providerEventId,
      outcome: "IGNORED",
      deliveryAttemptId: attempt.delivery_attempt_id,
      conversationId: attempt.conversation_id,
      messageId: attempt.message_id,
    });
    return { outcome: "IGNORED", replayed: false };
  }

  private async resolveBinding(
    providerAccountId: string,
    businessAddress: string,
  ): Promise<ResolvedTwilioBindingRow> {
    const result = await sql<ResolvedTwilioBindingRow>`
      SELECT workspace_id,
             channel_binding_id,
             service_principal_id,
             agent_id
      FROM conversation.resolve_twilio_sms_binding(
        ${providerAccountId},
        ${businessAddress}
      )
    `.execute(this.connection.database);
    if (result.rows.length !== 1 || result.rows[0] === undefined) {
      throw webhookBindingUnavailable();
    }
    return result.rows[0];
  }

  private async requireActiveBinding(
    scope: TenantScope,
    binding: ResolvedTwilioBindingRow,
    providerAccountId: string,
    businessAddress: string,
    allowDisabledBinding: boolean,
  ): Promise<ActiveTwilioBindingRow> {
    if (!allowDisabledBinding) {
      const fence = await sql<{ authorized: boolean }>`
        SELECT conversation.lock_twilio_sms_inbound_binding_authority(
                 ${scope.workspaceId}::uuid,
                 ${binding.channel_binding_id}::uuid,
                 ${binding.service_principal_id}::uuid,
                 ${binding.agent_id}::uuid,
                 ${providerAccountId},
                 ${businessAddress}
               ) AS authorized
      `.execute(tenantDatabase(scope));
      if (fence.rows[0]?.authorized !== true) {
        throw webhookBindingUnavailable();
      }
    }

    const result = await sql<ActiveTwilioBindingRow>`
      SELECT binding.workspace_id,
             binding.channel_binding_id,
             binding.service_principal_id,
             binding.agent_id,
             membership.permissions,
             membership.permissions_version,
             config.agent_config_version_id,
             config.model_provider,
             config.model_name,
             config.config
      FROM conversation.channel_bindings AS binding
      JOIN platform.workspaces AS workspace
        ON workspace.workspace_id = binding.workspace_id
       AND workspace.status = 'ACTIVE'
       AND workspace.deleted_at IS NULL
      JOIN iam.principals AS principal
        ON principal.principal_id = binding.service_principal_id
       AND principal.principal_type = 'SERVICE'
       AND principal.status = 'ACTIVE'
      JOIN iam.workspace_memberships AS membership
        ON membership.workspace_id = binding.workspace_id
       AND membership.principal_id = binding.service_principal_id
       AND membership.role = 'SERVICE'
       AND membership.status = 'ACTIVE'
      JOIN agent.agents AS agent
        ON agent.workspace_id = binding.workspace_id
       AND agent.agent_id = binding.agent_id
       AND agent.status = 'ACTIVE'
      JOIN agent.agent_config_versions AS config
        ON config.workspace_id = agent.workspace_id
       AND config.agent_id = agent.agent_id
       AND config.agent_config_version_id = agent.active_config_version_id
       AND config.lifecycle_status = 'PUBLISHED'
      WHERE binding.workspace_id = ${scope.workspaceId}::uuid
        AND binding.workspace_id = ${binding.workspace_id}::uuid
        AND binding.channel_binding_id = ${binding.channel_binding_id}::uuid
        AND binding.service_principal_id = ${binding.service_principal_id}::uuid
        AND binding.agent_id = ${binding.agent_id}::uuid
        AND binding.provider_code = 'TWILIO'
        AND binding.channel_code = 'SMS'
        AND binding.provider_account_id = ${providerAccountId}
        AND binding.business_address = ${businessAddress}
        AND (${allowDisabledBinding}::boolean OR binding.status = 'ACTIVE')
    `.execute(tenantDatabase(scope));
    const active = result.rows[0];
    if (active === undefined) throw webhookBindingUnavailable();
    return active;
  }

  private async reserveProviderEvent(
    scope: TenantScope,
    binding: ResolvedTwilioBindingRow,
    event: ProviderEventIdentity,
  ): Promise<ProviderEventReservation> {
    const providerEventId = this.ids.next();
    const inserted = await sql<{ provider_event_id: string }>`
      INSERT INTO conversation.provider_events (
        workspace_id,
        provider_event_id,
        channel_binding_id,
        provider_code,
        provider_account_id,
        event_kind,
        provider_event_key,
        provider_message_id,
        source_address_e164,
        payload_fingerprint,
        processing_status
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${providerEventId}::uuid,
        ${binding.channel_binding_id}::uuid,
        'TWILIO',
        ${event.providerAccountId},
        ${event.eventKind},
        ${event.providerEventKey},
        ${event.providerMessageId},
        ${event.sourceAddress},
        ${event.payloadFingerprint},
        'RECEIVED'
      )
      ON CONFLICT (
        provider_code,
        provider_account_id,
        provider_event_key
      ) DO NOTHING
      RETURNING provider_event_id
    `.execute(tenantDatabase(scope));
    if (inserted.rows[0] !== undefined) {
      return { kind: "NEW", providerEventId };
    }

    const existingResult = await sql<ProviderEventRow>`
      SELECT provider_event_id,
             channel_binding_id,
             event_kind,
             provider_message_id,
             source_address_e164,
             payload_fingerprint,
             processing_status
      FROM conversation.provider_events
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND provider_code = 'TWILIO'
        AND provider_account_id = ${event.providerAccountId}
        AND provider_event_key = ${event.providerEventKey}
      FOR UPDATE
    `.execute(tenantDatabase(scope));
    const existing = existingResult.rows[0];
    if (
      existing === undefined ||
      existing.channel_binding_id !== binding.channel_binding_id ||
      existing.event_kind !== event.eventKind ||
      existing.provider_message_id !== event.providerMessageId ||
      existing.source_address_e164 !== event.sourceAddress ||
      existing.payload_fingerprint !== event.payloadFingerprint
    ) {
      throw applicationFailure({
        code: "CHANNEL_PROVIDER_EVENT_CONFLICT",
        category: "CONFLICT",
        retryable: false,
        safeMessage:
          "The provider event identity was reused with different data",
      });
    }
    return {
      kind: "REPLAY",
      providerEventId: existing.provider_event_id,
      result: {
        outcome:
          existing.processing_status === "IGNORED" ? "IGNORED" : "PROCESSED",
        replayed: true,
      },
    };
  }

  private async findActiveContactAddress(
    scope: TenantScope,
    channelBindingId: string,
    servicePrincipalId: string,
    address: string,
  ): Promise<ContactChannelAddressRow | null> {
    const fence = await sql<{ authorized: boolean }>`
      SELECT conversation.lock_twilio_sms_inbound_contact_address(
               ${scope.workspaceId}::uuid,
               ${channelBindingId}::uuid,
               ${servicePrincipalId}::uuid,
               ${address}
             ) AS authorized
    `.execute(tenantDatabase(scope));
    if (fence.rows[0]?.authorized !== true) return null;

    const result = await sql<ContactChannelAddressRow>`
      SELECT channel_address.contact_channel_address_id,
             channel_address.contact_id,
             channel_address.consent_status
      FROM conversation.contact_channel_addresses AS channel_address
      JOIN crm.contacts AS contact
        ON contact.workspace_id = channel_address.workspace_id
       AND contact.contact_id = channel_address.contact_id
       AND contact.status = 'ACTIVE'
      WHERE channel_address.workspace_id = ${scope.workspaceId}::uuid
        AND channel_address.channel_binding_id = ${channelBindingId}::uuid
        AND channel_address.channel_code = 'SMS'
        AND channel_address.address = ${address}
        AND channel_address.status = 'ACTIVE'
    `.execute(tenantDatabase(scope));
    return result.rows[0] ?? null;
  }

  private async findOrCreateConversation(
    scope: TenantScope,
    actor: ActorContext,
    binding: ResolvedTwilioBindingRow,
    address: ContactChannelAddressRow,
    threadKey: string,
  ): Promise<SmsConversationRow> {
    const existingResult = await sql<SmsConversationRow>`
      SELECT conversation_id,
             contact_channel_address_id,
             contact_id,
             agent_id,
             status,
             ownership,
             automation_mode,
             last_message_sequence,
             version
      FROM conversation.conversations
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND channel_code = 'SMS'
        AND channel_binding_id = ${binding.channel_binding_id}::uuid
        AND contact_channel_address_id =
            ${address.contact_channel_address_id}::uuid
        AND channel_thread_key = ${threadKey}
      FOR UPDATE
    `.execute(tenantDatabase(scope));
    const existing = existingResult.rows[0];
    if (existing !== undefined) {
      if (
        existing.contact_id !== address.contact_id ||
        existing.agent_id !== binding.agent_id ||
        existing.contact_channel_address_id !==
          address.contact_channel_address_id
      ) {
        throw webhookPersistenceInvariantFailure();
      }
      return existing;
    }

    const conversationIdentifier = this.ids.next();
    const inserted = await sql<SmsConversationRow>`
      INSERT INTO conversation.conversations (
        workspace_id,
        conversation_id,
        channel_code,
        channel_binding_id,
        contact_channel_address_id,
        channel_thread_key,
        contact_id,
        agent_id,
        status,
        ownership,
        automation_mode,
        created_by_principal_id
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${conversationIdentifier}::uuid,
        'SMS',
        ${binding.channel_binding_id}::uuid,
        ${address.contact_channel_address_id}::uuid,
        ${threadKey},
        ${address.contact_id}::uuid,
        ${binding.agent_id}::uuid,
        'OPEN',
        'AI',
        'AUTOPILOT',
        ${actor.principalId}::uuid
      )
      RETURNING conversation_id,
                contact_channel_address_id,
                contact_id,
                agent_id,
                status,
                ownership,
                automation_mode,
                last_message_sequence,
                version
    `.execute(tenantDatabase(scope));
    const created = inserted.rows[0];
    if (created === undefined) throw webhookPersistenceInvariantFailure();
    return created;
  }

  private async createAgentRun(
    scope: TenantScope,
    actor: ActorContext,
    binding: ActiveTwilioBindingRow,
    policy: ActiveRunPolicy,
    conversationId: string,
    messageId: string,
    inputSequenceNumber: number,
    conversationVersionAtAdmission: number,
  ): Promise<string> {
    const runIdentifier = this.ids.next();
    const jobIdentifier = this.ids.next();
    await sql`
      INSERT INTO agent_runtime.agent_runs (
        workspace_id,
        agent_run_id,
        conversation_id,
        input_message_id,
        input_sequence_number,
        conversation_version_at_admission,
        agent_id,
        agent_config_version_id,
        initiated_by_principal_id,
        status,
        execution_provider,
        execution_model,
        tool_registry_version,
        context_policy_version,
        state_policy_version,
        knowledge_retrieval_policy_version,
        state_processing_status,
        limits,
        trace_id,
        correlation_id
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${runIdentifier}::uuid,
        ${conversationId}::uuid,
        ${messageId}::uuid,
        ${inputSequenceNumber}::bigint,
        ${conversationVersionAtAdmission}::bigint,
        ${binding.agent_id}::uuid,
        ${binding.agent_config_version_id}::uuid,
        ${actor.principalId}::uuid,
        'CREATED',
        ${binding.model_provider},
        ${binding.model_name},
        ${policy.toolRegistryVersion},
        ${policy.contextPolicyVersion},
        ${policy.statePolicyVersion},
        ${policy.knowledgeRetrievalPolicyVersion},
        ${policy.statePolicyVersion === 0 ? "NOT_REQUESTED" : "PENDING"},
        ${JSON.stringify(ACTIVE_RUN_LIMITS)}::jsonb,
        ${actor.traceId}::uuid,
        ${actor.requestId}
      )
    `.execute(tenantDatabase(scope));
    await sql`
      INSERT INTO agent_runtime.agent_run_events (
        workspace_id,
        agent_run_event_id,
        agent_run_id,
        event_number,
        event_type,
        from_status,
        to_status,
        lease_version,
        payload
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${this.ids.next()}::uuid,
        ${runIdentifier}::uuid,
        1,
        'RUN_CREATED',
        NULL,
        'CREATED',
        0,
        ${JSON.stringify({ inputMessageId: messageId })}::jsonb
      )
    `.execute(tenantDatabase(scope));
    await sql`
      INSERT INTO infra.jobs (
        workspace_id,
        job_id,
        queue_name,
        partition_key,
        job_type,
        payload_version,
        payload,
        dedupe_key,
        max_attempts,
        timeout_seconds
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${jobIdentifier}::uuid,
        ${this.options.agentTurnQueueName},
        ${conversationId},
        'conversation.turn.execute',
        1,
        ${JSON.stringify({ agentRunId: runIdentifier })}::jsonb,
        ${`agent-run:${runIdentifier}`},
        ${this.options.jobMaxAttempts},
        30
      )
    `.execute(tenantDatabase(scope));
    return runIdentifier;
  }

  private async finishProviderEvent(
    scope: TenantScope,
    providerEventId: string,
    status: "PROCESSED" | "IGNORED",
    conversationId: string | null,
    messageId: string | null,
  ): Promise<void> {
    const updated = await sql`
      UPDATE conversation.provider_events
      SET processing_status = ${status},
          conversation_id = ${conversationId}::uuid,
          message_id = ${messageId}::uuid,
          failure_code = NULL,
          processed_at = pg_catalog.clock_timestamp()
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND provider_event_id = ${providerEventId}::uuid
        AND processing_status = 'RECEIVED'
    `.execute(tenantDatabase(scope));
    if (updated.numAffectedRows !== 1n) {
      throw webhookPersistenceInvariantFailure();
    }
  }

  private async providerMessageBelongsToAnotherMessage(
    scope: TenantScope,
    deliveryAttemptId: string,
    messageId: string,
    providerMessageId: string,
  ): Promise<boolean> {
    const result = await sql<{ found: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM conversation.delivery_attempts
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND provider_message_id = ${providerMessageId}
          AND delivery_attempt_id <> ${deliveryAttemptId}::uuid
        UNION ALL
        SELECT 1
        FROM conversation.messages
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND provider_message_id = ${providerMessageId}
          AND message_id <> ${messageId}::uuid
      ) AS found
    `.execute(tenantDatabase(scope));
    return result.rows[0]?.found === true;
  }

  private async holdCallbackProviderIdentityConflict(
    scope: TenantScope,
    attempt: DeliveryAttemptCallbackRow,
    providerEventId: string,
    event: NormalizedTwilioDeliveryEvent,
  ): Promise<void> {
    if (attempt.provider_message_id === null) {
      throw webhookPersistenceInvariantFailure();
    }
    const failureCode = "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT";
    const held = await sql`
      UPDATE conversation.delivery_attempts
      SET status = 'RECONCILIATION_REQUIRED',
          conflicting_provider_message_id = ${event.providerMessageId},
          error_code = ${failureCode},
          retryable = false,
          completed_at = COALESCE(
            completed_at,
            pg_catalog.clock_timestamp()
          )
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND delivery_attempt_id = ${attempt.delivery_attempt_id}::uuid
        AND status = ${attempt.status}
        AND provider_message_id = ${attempt.provider_message_id}
        AND conflicting_provider_message_id IS NULL
    `.execute(tenantDatabase(scope));
    if (held.numAffectedRows !== 1n) {
      throw webhookPersistenceInvariantFailure();
    }
    const messageHeld = await sql`
      UPDATE conversation.messages
      SET delivery_status = 'RECONCILIATION_REQUIRED'
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND message_id = ${attempt.message_id}::uuid
        AND delivery_status = ${attempt.status}
        AND provider_message_id = ${attempt.provider_message_id}
    `.execute(tenantDatabase(scope));
    if (messageHeld.numAffectedRows !== 1n) {
      throw webhookPersistenceInvariantFailure();
    }
    const eventNumber = await this.nextDeliveryEventNumber(
      scope,
      attempt.delivery_attempt_id,
    );
    await sql`
      INSERT INTO conversation.delivery_events (
        workspace_id,
        delivery_event_id,
        delivery_attempt_id,
        event_number,
        event_type,
        from_status,
        to_status,
        provider_event_id,
        provider_status,
        failure_code
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${this.ids.next()}::uuid,
        ${attempt.delivery_attempt_id}::uuid,
        ${eventNumber},
        'RECONCILIATION_REQUIRED',
        ${attempt.status},
        'RECONCILIATION_REQUIRED',
        ${providerEventId}::uuid,
        ${event.providerStatus},
        ${failureCode}
      )
    `.execute(tenantDatabase(scope));
  }

  private async nextDeliveryEventNumber(
    scope: TenantScope,
    deliveryAttemptId: string,
  ): Promise<number> {
    const result = await sql<{ next_number: string | number }>`
      SELECT COALESCE(MAX(event_number), 0) + 1 AS next_number
      FROM conversation.delivery_events
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND delivery_attempt_id = ${deliveryAttemptId}::uuid
    `.execute(tenantDatabase(scope));
    const next = Number(result.rows[0]?.next_number);
    if (!Number.isSafeInteger(next) || next < 1) {
      throw webhookPersistenceInvariantFailure();
    }
    return next;
  }

  private async writeCallbackEvidence(
    scope: TenantScope,
    actor: ActorContext,
    binding: ResolvedTwilioBindingRow,
    input: {
      readonly providerEventId: string;
      readonly outcome: "PROCESSED" | "IGNORED";
      readonly deliveryAttemptId: string;
      readonly conversationId: string | null;
      readonly messageId: string | null;
      readonly failureCode?: string;
    },
  ): Promise<void> {
    await this.writeAudit(scope, actor, {
      action:
        input.outcome === "PROCESSED"
          ? "channel.sms.delivery_status_applied"
          : "channel.sms.delivery_status_ignored",
      targetType: "delivery_attempt",
      targetId: input.deliveryAttemptId,
      state: {
        providerEventId: input.providerEventId,
        channelBindingId: binding.channel_binding_id,
        deliveryAttemptId: input.deliveryAttemptId,
        ...(input.conversationId === null
          ? {}
          : { conversationId: input.conversationId }),
        ...(input.messageId === null ? {} : { messageId: input.messageId }),
        outcome: input.outcome,
        ...(input.failureCode === undefined
          ? {}
          : { failureCode: input.failureCode }),
      },
    });
    await this.writeOutbox(scope, actor, {
      eventType:
        input.outcome === "PROCESSED"
          ? "channel.sms.delivery_status_applied"
          : "channel.sms.delivery_status_ignored",
      aggregateType: "delivery_attempt",
      aggregateId: input.deliveryAttemptId,
      payload: {
        providerEventId: input.providerEventId,
        channelBindingId: binding.channel_binding_id,
        deliveryAttemptId: input.deliveryAttemptId,
        ...(input.conversationId === null
          ? {}
          : { conversationId: input.conversationId }),
        ...(input.messageId === null ? {} : { messageId: input.messageId }),
        outcome: input.outcome,
        ...(input.failureCode === undefined
          ? {}
          : { failureCode: input.failureCode }),
      },
    });
  }

  private async writeCallbackReconciliationEvidence(
    scope: TenantScope,
    actor: ActorContext,
    binding: ResolvedTwilioBindingRow,
    providerEventId: string,
    attempt: DeliveryAttemptCallbackRow,
  ): Promise<void> {
    const failureCode = "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT";
    const state = {
      providerEventId,
      channelBindingId: binding.channel_binding_id,
      deliveryAttemptId: attempt.delivery_attempt_id,
      conversationId: attempt.conversation_id,
      messageId: attempt.message_id,
      deliveryStatus: "RECONCILIATION_REQUIRED",
      failureCode,
    } as const;
    await this.writeAudit(scope, actor, {
      action: "conversation.message.reconciliation_required",
      targetType: "conversation_message",
      targetId: attempt.message_id,
      state,
    });
    await this.writeOutbox(scope, actor, {
      eventType: "conversation.message.reconciliation_required",
      aggregateType: "conversation_message",
      aggregateId: attempt.message_id,
      payload: state,
    });
  }

  private async writeAudit(
    scope: TenantScope,
    actor: ActorContext,
    input: {
      readonly action: string;
      readonly targetType: string;
      readonly targetId: string;
      readonly state: Readonly<Record<string, unknown>>;
    },
  ): Promise<void> {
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
        'SERVICE',
        ${actor.principalId}::uuid,
        ${input.action},
        ${input.targetType},
        ${input.targetId},
        ${actor.requestId},
        ${actor.traceId},
        ${JSON.stringify(input.state)}::jsonb,
        ${JSON.stringify({ authenticationMethod: "WEBHOOK" })}::jsonb
      )
    `.execute(tenantDatabase(scope));
  }

  private async writeOutbox(
    scope: TenantScope,
    actor: ActorContext,
    input: {
      readonly eventType: string;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly aggregateVersion?: number;
      readonly payload: Readonly<Record<string, unknown>> & {
        readonly providerEventId: string;
      };
    },
  ): Promise<void> {
    const eventIdentifier = this.ids.next();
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
        ${eventIdentifier}::uuid,
        1,
        ${input.eventType},
        ${input.aggregateType},
        ${input.aggregateId},
        ${input.aggregateVersion ?? 1}::bigint,
        ${actor.traceId},
        ${actor.requestId},
        ${JSON.stringify(input.payload)}::jsonb,
        ${`${input.eventType}:${input.payload.providerEventId}`},
        ${this.options.outboxMaxAttempts}
      )
    `.execute(tenantDatabase(scope));
  }
}

interface ActiveRunPolicy {
  readonly toolRegistryVersion: number;
  readonly contextPolicyVersion: number;
  readonly statePolicyVersion: number;
  readonly knowledgeRetrievalPolicyVersion: number;
}

export function bindDeliveryCallbackReceiptIdentity(
  deliveryAttemptId: string,
  event: Pick<
    NormalizedTwilioDeliveryEvent,
    "providerEventKey" | "payloadFingerprint"
  >,
): {
  readonly providerEventKey: string;
  readonly payloadFingerprint: string;
} {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      deliveryAttemptId,
    )
  ) {
    throw webhookPersistenceInvariantFailure();
  }
  const providerEventKey = `${event.providerEventKey}:${deliveryAttemptId}`;
  if (providerEventKey.length > 256) {
    throw webhookPersistenceInvariantFailure();
  }
  return Object.freeze({
    providerEventKey,
    payloadFingerprint: sha256({
      normalizedPayloadFingerprint: event.payloadFingerprint,
      deliveryAttemptId,
    }),
  });
}

function activeRunPolicy(
  config: Readonly<Record<string, unknown>>,
): ActiveRunPolicy | null {
  const toolRegistryVersion = configInteger(config["tool_registry_version"], 1);
  const contextPolicyVersion = configInteger(
    config["context_policy_version"],
    1,
  );
  const statePolicyVersion = configInteger(
    config["state_policy_version"] ?? 0,
    0,
  );
  const knowledgeRetrievalPolicyVersion = configInteger(
    config["knowledge_retrieval_policy_version"] ?? 1,
    1,
  );
  return toolRegistryVersion === null ||
    contextPolicyVersion === null ||
    statePolicyVersion === null ||
    knowledgeRetrievalPolicyVersion === null
    ? null
    : {
        toolRegistryVersion,
        contextPolicyVersion,
        statePolicyVersion,
        knowledgeRetrievalPolicyVersion,
      };
}

function configInteger(value: unknown, minimum: number): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum
    ? value
    : null;
}

function webhookActor(
  binding: ResolvedTwilioBindingRow,
  context: TwilioWebhookRequestContext,
  permissions: readonly string[],
  permissionsVersion: number,
): ActorContext {
  return Object.freeze({
    requestId: context.requestId,
    traceId: context.traceId,
    workspaceId: workspaceId(binding.workspace_id),
    principalId: principalId(binding.service_principal_id),
    principalType: "SERVICE",
    authenticationMethod: "WEBHOOK",
    membershipRole: "SERVICE",
    grantedPermissions: Object.freeze([...permissions]),
    permissionsVersion,
  });
}

function callbackFailureCode(
  status: MessageDeliveryStatus,
  providerErrorCode: string | null,
): string | null {
  if (status === "FAILED") {
    return providerErrorCode === null
      ? "TWILIO_DELIVERY_FAILED"
      : `TWILIO_${providerErrorCode}`;
  }
  if (status === "CANCELLED") return "TWILIO_DELIVERY_CANCELLED";
  return null;
}

function webhookBindingUnavailable(): Error {
  return applicationFailure({
    code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "Webhook authentication failed",
  });
}

function webhookPersistenceInvariantFailure(): Error {
  return applicationFailure({
    code: "CHANNEL_WEBHOOK_PERSISTENCE_INVARIANT_FAILED",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "The provider event could not be persisted",
  });
}
