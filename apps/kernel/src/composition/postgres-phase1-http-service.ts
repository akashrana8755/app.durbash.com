import { Value } from "@sinclair/typebox/value";
import { sql } from "kysely";

import {
  AcceptMessageResponseSchema,
  CONTACT_LIST_DEFAULT_LIMIT,
  CONTACT_LIST_MAX_LIMIT,
  CONVERSATION_LIST_DEFAULT_LIMIT,
  CONVERSATION_LIST_MAX_LIMIT,
  CONVERSATION_MESSAGES_DEFAULT_LIMIT,
  CONVERSATION_MESSAGES_MAX_LIMIT,
  CreateConversationResponseSchema,
  type AcceptMessageRequest,
  type AcceptMessageResponse,
  type AgentRunResponse,
  type AgentRunTraceResponse,
  type ContactField,
  type ContactListResponse,
  type ContactSummary,
  type ConversationListResponse,
  type ConversationMessage,
  type ConversationMessagesResponse,
  type ConversationSummary,
  type ContextItemTrace,
  type CreateConversationRequest,
  type CreateConversationResponse,
} from "@durbash/contracts";
import { normalizeMessageText } from "@durbash/conversation";
import type {
  IdempotencyRecord,
  IdempotencyReservation,
  IdempotencyStore,
} from "@durbash/infra";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  agentRunId,
  applicationFailure,
  conversationId,
  messageId,
  sha256,
  type ActorContext,
  type AgentRunId,
  type Clock,
  type ContactId,
  type ConversationId,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import type {
  PageCursorCodec,
  Phase1HttpService,
  ProductListPageRequest,
} from "../phase1/index.js";

interface ContactRow {
  contact_id: string;
  display_name: string;
  status: "ACTIVE" | "ARCHIVED";
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

interface ContactListRow extends ContactRow {
  created_at_cursor: string;
}

interface FieldRow {
  contact_id: string;
  field_key: string;
  value: unknown;
  classification: ContactField["classification"];
  confidence: string | number;
  version: string | number;
}

interface OpportunityRow {
  contact_id: string;
  opportunity_id: string;
  stage_code: string;
  version: string | number;
}

interface ConversationRow {
  conversation_id: string;
  contact_id: string;
  agent_id: string;
  channel_code: "LOCAL" | "SMS";
  status: ConversationSummary["status"];
  ownership: ConversationSummary["owner"];
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

interface ConversationListRow extends ConversationRow {
  updated_at_cursor: string;
}

interface MessageRow {
  message_id: string;
  conversation_id: string;
  sequence_number: string | number;
  direction: ConversationMessage["direction"];
  sender_type: "CUSTOMER" | "HUMAN" | "AGENT" | "SYSTEM";
  body_text: string;
  producer_agent_run_id: string | null;
  delivery_status: ConversationMessage["deliveryStatus"];
  provider_message_id: string | null;
  created_at: Date;
}

interface AgentRunRow {
  agent_run_id: string;
  conversation_id: string;
  input_message_id: string;
  output_message_id: string | null;
  status: AgentRunResponse["status"];
  version: string | number;
  model_call_count: number;
  tool_call_count: number;
  step_count: number;
  failure_code: string | null;
  state_policy_version: number;
  state_processing_status: AgentRunResponse["stateProcessingStatus"];
  state_processed_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

interface ActiveAgentConfigRow {
  agent_id: string;
  agent_config_version_id: string;
  config: Record<string, unknown>;
  model_name: string;
  model_provider: string;
}

interface ExistingChannelMessageRow {
  agent_run_id: string;
  body_text: string;
  message_id: string;
}

interface JsonRecordRow {
  record: Readonly<Record<string, unknown>>;
}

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

function pageLimit(
  page: ProductListPageRequest | undefined,
  defaultLimit: number,
  maximum: number,
): number {
  const limit = page?.limit ?? defaultLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum) {
    throw applicationFailure({
      code: "PAGINATION_LIMIT_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `The page limit must be between 1 and ${maximum}`,
    });
  }
  return limit;
}

export class PostgresPhase1HttpService implements Phase1HttpService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly idempotency: IdempotencyStore,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly pageCursors: PageCursorCodec,
    private readonly options: {
      readonly jobMaxAttempts: number;
      readonly outboxMaxAttempts: number;
      readonly modelProvider: string;
      readonly modelName: string;
    },
  ) {}

  listContacts(
    actor: ActorContext,
    page?: ProductListPageRequest,
  ): Promise<ContactListResponse> {
    const limit = pageLimit(
      page,
      CONTACT_LIST_DEFAULT_LIMIT,
      CONTACT_LIST_MAX_LIMIT,
    );
    const after =
      page?.cursor === undefined
        ? null
        : this.pageCursors.decodeContacts(actor.workspaceId, page.cursor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const afterPredicate =
        after === null
          ? sql``
          : sql`AND (created_at, contact_id) >
              (${after.createdAt}::timestamptz, ${after.contactId}::uuid)`;
      const contactResult = await sql<ContactListRow>`
        SELECT contact_id,
               display_name,
               status,
               version,
               created_at,
               updated_at,
               pg_catalog.to_char(
                 created_at AT TIME ZONE 'UTC',
                 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
               ) AS created_at_cursor
        FROM crm.contacts
        WHERE workspace_id = ${scope.workspaceId}::uuid
          ${afterPredicate}
        ORDER BY created_at, contact_id
        LIMIT ${limit + 1}
      `.execute(tenantDatabase(scope));

      const contactRows = contactResult.rows.slice(0, limit);
      if (contactRows.length === 0) {
        return { contacts: [], truncated: false, nextCursor: null };
      }

      // Keep list projection work bounded to three queries regardless of the
      // number of contacts returned. The former per-contact read path issued
      // three additional queries for every row (an N+1 amplification).
      const contactIds = contactRows.map((row) => row.contact_id);
      const contactIdList = sql.join(
        contactIds.map((selectedContactId) => sql`${selectedContactId}::uuid`),
      );
      const fieldsResult = await sql<FieldRow>`
        SELECT value.contact_id,
               definition.field_key,
               value.value,
               value.classification,
               value.confidence,
               value.version
        FROM crm.contact_field_values AS value
        JOIN crm.field_definitions AS definition
          ON definition.workspace_id = value.workspace_id
         AND definition.field_definition_id = value.field_definition_id
        WHERE value.workspace_id = ${scope.workspaceId}::uuid
          AND value.contact_id IN (${contactIdList})
          AND definition.status = 'ACTIVE'
        ORDER BY value.contact_id, definition.field_key
      `.execute(tenantDatabase(scope));
      const opportunityResult = await sql<OpportunityRow>`
        SELECT DISTINCT ON (contact_id)
               contact_id,
               opportunity_id,
               stage_code,
               version
        FROM crm.opportunities
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND contact_id IN (${contactIdList})
          AND status = 'OPEN'
        ORDER BY contact_id, updated_at DESC, opportunity_id
      `.execute(tenantDatabase(scope));

      const fieldsByContact = new Map<string, FieldRow[]>();
      for (const field of fieldsResult.rows) {
        const fields = fieldsByContact.get(field.contact_id) ?? [];
        fields.push(field);
        fieldsByContact.set(field.contact_id, fields);
      }
      const opportunityByContact = new Map(
        opportunityResult.rows.map((opportunity) => [
          opportunity.contact_id,
          opportunity,
        ]),
      );
      const truncated = contactResult.rows.length > limit;
      const lastContact = contactRows.at(-1);
      return {
        contacts: contactRows.map((contact) =>
          mapContact(
            contact,
            fieldsByContact.get(contact.contact_id) ?? [],
            opportunityByContact.get(contact.contact_id),
          ),
        ),
        truncated,
        nextCursor:
          page !== undefined && truncated && lastContact !== undefined
            ? this.pageCursors.encodeContacts(scope.workspaceId, {
                createdAt: lastContact.created_at_cursor,
                contactId: lastContact.contact_id,
              })
            : null,
      };
    });
  }

  getContact(
    actor: ActorContext,
    requestedContactId: ContactId,
  ): Promise<ContactSummary> {
    return this.unitOfWork.withActor(actor, (scope) =>
      this.readContact(scope, requestedContactId),
    );
  }

  listConversations(
    actor: ActorContext,
    page?: ProductListPageRequest,
  ): Promise<ConversationListResponse> {
    const limit = pageLimit(
      page,
      CONVERSATION_LIST_DEFAULT_LIMIT,
      CONVERSATION_LIST_MAX_LIMIT,
    );
    const after =
      page?.cursor === undefined
        ? null
        : this.pageCursors.decodeConversations(actor.workspaceId, page.cursor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const rows = await this.selectConversations(scope, limit, after);
      const conversationRows = rows.slice(0, limit);
      const truncated = rows.length > limit;
      const lastConversation = conversationRows.at(-1);
      return {
        conversations: conversationRows.map(mapConversation),
        truncated,
        nextCursor:
          page !== undefined && truncated && lastConversation !== undefined
            ? this.pageCursors.encodeConversations(scope.workspaceId, {
                updatedAt: lastConversation.updated_at_cursor,
                conversationId: lastConversation.conversation_id,
              })
            : null,
      };
    });
  }

  getConversation(
    actor: ActorContext,
    requestedConversationId: ConversationId,
  ): Promise<ConversationSummary> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      const row = await this.selectConversation(scope, requestedConversationId);
      if (row === null)
        throw notFound("CONVERSATION_NOT_FOUND", "conversation");
      return mapConversation(row);
    });
  }

  createConversation(
    actor: ActorContext,
    idempotencyKey: string,
    request: CreateConversationRequest,
  ): Promise<CreateConversationResponse> {
    const requestHash = sha256({
      operation: "conversation.create@1",
      agentId: request.agentId,
      contactId: request.contactId,
    });
    return this.unitOfWork.withActor(actor, async (scope) => {
      const reservation = await this.reserve(
        scope,
        actor,
        "conversation.create@1",
        idempotencyKey,
        requestHash,
      );
      const replay = replayCreateConversation(reservation);
      if (replay !== null) return replay;

      await this.requireActiveContact(scope, request.contactId);
      await this.requireActiveAgentConfig(scope, request.agentId);
      const createdConversationId = this.ids.next();
      const result = await sql<ConversationRow>`
        INSERT INTO conversation.conversations (
          workspace_id,
          conversation_id,
          channel_code,
          contact_id,
          agent_id,
          status,
          ownership,
          automation_mode,
          created_by_principal_id
        ) VALUES (
          ${scope.workspaceId}::uuid,
          ${createdConversationId}::uuid,
          'LOCAL',
          ${request.contactId}::uuid,
          ${request.agentId}::uuid,
          'OPEN',
          'AI',
          'AUTOPILOT',
          ${actor.principalId}::uuid
        )
        RETURNING conversation_id,
                  contact_id,
                  agent_id,
                  channel_code,
                  status,
                  ownership,
                  version,
                  created_at,
                  updated_at
      `.execute(tenantDatabase(scope));
      await this.writeAudit(scope, actor, {
        action: "conversation.created",
        targetType: "conversation",
        targetId: createdConversationId,
        afterState: { status: "OPEN", ownership: "AI" },
      });
      await this.writeOutbox(scope, actor, {
        eventType: "conversation.created",
        aggregateType: "conversation",
        aggregateId: createdConversationId,
        aggregateVersion: 1,
        payload: { conversationId: createdConversationId },
      });
      const response: CreateConversationResponse = {
        conversation: mapConversation(result.rows[0]!),
        replayed: false,
      };
      await this.complete(
        scope,
        actor,
        "conversation.create@1",
        idempotencyKey,
        requestHash,
        createdConversationId,
        201,
        response,
      );
      return response;
    });
  }

  acceptMessage(
    actor: ActorContext,
    requestedConversationId: ConversationId,
    idempotencyKey: string,
    request: AcceptMessageRequest,
  ): Promise<AcceptMessageResponse> {
    const normalizedRequest = normalizeMessageRequest(request);
    const requestHash = sha256({
      operation: "conversation.message.accept@1",
      conversationId: requestedConversationId,
      clientMessageId: normalizedRequest.clientMessageId,
      text: normalizedRequest.text,
    });
    return this.unitOfWork.withActor(actor, async (scope) => {
      const reservation = await this.reserve(
        scope,
        actor,
        "conversation.message.accept@1",
        idempotencyKey,
        requestHash,
      );
      const replay = replayAcceptedMessage(reservation);
      if (replay !== null) return replay;

      const locked = await sql<{
        agent_id: string;
        channel_code: "LOCAL" | "SMS";
        automation_mode: string;
        ownership: string;
        status: string;
        last_message_sequence: string | number;
        version: string | number;
      }>`
        SELECT agent_id,
               channel_code,
               automation_mode,
               ownership,
               status,
               last_message_sequence,
               version
        FROM conversation.conversations
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND conversation_id = ${requestedConversationId}::uuid
        FOR UPDATE
      `.execute(tenantDatabase(scope));
      const conversation = locked.rows[0];
      if (conversation === undefined) {
        throw notFound("CONVERSATION_NOT_FOUND", "conversation");
      }
      if (conversation.channel_code !== "LOCAL") {
        throw applicationFailure({
          code: "CHANNEL_MESSAGE_SOURCE_NOT_ALLOWED",
          category: "CONFLICT",
          retryable: false,
          safeMessage:
            "This conversation accepts messages only through its configured channel",
        });
      }
      if (
        conversation.automation_mode !== "AUTOPILOT" ||
        !["AI", "HYBRID"].includes(conversation.ownership) ||
        !["OPEN", "WAITING_CUSTOMER", "WAITING_INTERNAL"].includes(
          conversation.status,
        )
      ) {
        throw applicationFailure({
          code: "CONVERSATION_AUTOMATION_DISABLED",
          category: "CONFLICT",
          retryable: false,
          safeMessage:
            "This conversation is not eligible for autonomous execution",
        });
      }
      const channelReplay = await sql<ExistingChannelMessageRow>`
        SELECT message.message_id,
               message.body_text,
               run.agent_run_id
        FROM conversation.messages AS message
        JOIN agent_runtime.agent_runs AS run
          ON run.workspace_id = message.workspace_id
         AND run.input_message_id = message.message_id
        WHERE message.workspace_id = ${scope.workspaceId}::uuid
          AND message.conversation_id = ${requestedConversationId}::uuid
          AND message.channel_message_key = ${normalizedRequest.clientMessageId}
        LIMIT 1
      `.execute(tenantDatabase(scope));
      const existingChannelMessage = channelReplay.rows[0];
      if (existingChannelMessage !== undefined) {
        if (existingChannelMessage.body_text !== normalizedRequest.text) {
          throw applicationFailure({
            code: "CHANNEL_MESSAGE_CONFLICT",
            category: "CONFLICT",
            retryable: false,
            safeMessage:
              "The client message identifier was used for different content",
          });
        }
        const channelResponse: AcceptMessageResponse = {
          messageId: existingChannelMessage.message_id,
          agentRunId: existingChannelMessage.agent_run_id,
          status: "CREATED",
          replayed: true,
        };
        await this.complete(
          scope,
          actor,
          "conversation.message.accept@1",
          idempotencyKey,
          requestHash,
          existingChannelMessage.agent_run_id,
          202,
          channelResponse,
        );
        return channelResponse;
      }
      const config = await this.requireActiveAgentConfig(
        scope,
        conversation.agent_id,
      );
      if (
        config.model_provider !== this.options.modelProvider ||
        config.model_name !== this.options.modelName
      ) {
        throw applicationFailure({
          code: "AGENT_MODEL_CONFIG_UNAVAILABLE",
          category: "CONFLICT",
          retryable: false,
          safeMessage:
            "The active agent model is not available in this kernel deployment",
        });
      }
      const nextSequence = Number(conversation.last_message_sequence) + 1;
      const createdMessageId = this.ids.next();
      const createdAgentRunId = this.ids.next();
      const createdJobId = this.ids.next();
      const trace = actor.traceId;
      const conversationVersionAtAdmission = Number(conversation.version) + 1;
      const toolRegistryVersion = positiveConfigInteger(
        config.config["tool_registry_version"],
        "tool_registry_version",
      );
      const contextPolicyVersion = positiveConfigInteger(
        config.config["context_policy_version"],
        "context_policy_version",
      );
      const statePolicyVersion = nonNegativeConfigInteger(
        config.config["state_policy_version"] ?? 0,
        "state_policy_version",
      );
      const knowledgeRetrievalPolicyVersion = positiveConfigInteger(
        config.config["knowledge_retrieval_policy_version"] ?? 1,
        "knowledge_retrieval_policy_version",
      );

      await sql`
        UPDATE conversation.conversations
        SET last_message_sequence = ${nextSequence}::bigint,
            version = version + 1
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND conversation_id = ${requestedConversationId}::uuid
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
          status
        ) VALUES (
          ${scope.workspaceId}::uuid,
          ${createdMessageId}::uuid,
          ${requestedConversationId}::uuid,
          ${nextSequence}::bigint,
          'INBOUND',
          'CUSTOMER',
          ${normalizedRequest.text},
          ${JSON.stringify({ format: "PLAIN_TEXT" })}::jsonb,
          ${normalizedRequest.clientMessageId},
          'PERSISTED'
        )
      `.execute(tenantDatabase(scope));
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
          ${createdAgentRunId}::uuid,
          ${requestedConversationId}::uuid,
          ${createdMessageId}::uuid,
          ${nextSequence}::bigint,
          ${conversationVersionAtAdmission}::bigint,
          ${config.agent_id}::uuid,
          ${config.agent_config_version_id}::uuid,
          ${actor.principalId}::uuid,
          'CREATED',
          ${config.model_provider},
          ${config.model_name},
          ${toolRegistryVersion},
          ${contextPolicyVersion},
          ${statePolicyVersion},
          ${knowledgeRetrievalPolicyVersion},
          ${statePolicyVersion === 0 ? "NOT_REQUESTED" : "PENDING"},
          ${JSON.stringify(ACTIVE_RUN_LIMITS)}::jsonb,
          ${trace}::uuid,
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
          ${createdAgentRunId}::uuid,
          1,
          'RUN_CREATED',
          NULL,
          'CREATED',
          0,
          ${JSON.stringify({ inputMessageId: createdMessageId })}::jsonb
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
          ${createdJobId}::uuid,
          'agent-turns',
          ${requestedConversationId},
          'conversation.turn.execute',
          1,
          ${JSON.stringify({ agentRunId: createdAgentRunId })}::jsonb,
          ${`agent-run:${createdAgentRunId}`},
          ${this.options.jobMaxAttempts},
          30
        )
      `.execute(tenantDatabase(scope));
      await this.writeAudit(scope, actor, {
        action: "conversation.message.accepted",
        targetType: "agent_run",
        targetId: createdAgentRunId,
        afterState: {
          conversationId: requestedConversationId,
          inputMessageId: createdMessageId,
          status: "CREATED",
        },
      });
      await this.writeOutbox(scope, actor, {
        eventType: "conversation.message.received",
        aggregateType: "conversation",
        aggregateId: requestedConversationId,
        aggregateVersion: nextSequence,
        payload: {
          conversationId: requestedConversationId,
          messageId: createdMessageId,
          agentRunId: createdAgentRunId,
        },
      });
      const response: AcceptMessageResponse = {
        messageId: createdMessageId,
        agentRunId: createdAgentRunId,
        status: "CREATED",
        replayed: false,
      };
      await this.complete(
        scope,
        actor,
        "conversation.message.accept@1",
        idempotencyKey,
        requestHash,
        createdAgentRunId,
        202,
        response,
      );
      return response;
    });
  }

  listMessages(
    actor: ActorContext,
    requestedConversationId: ConversationId,
    page?: ProductListPageRequest,
  ): Promise<ConversationMessagesResponse> {
    const limit = pageLimit(
      page,
      CONVERSATION_MESSAGES_DEFAULT_LIMIT,
      CONVERSATION_MESSAGES_MAX_LIMIT,
    );
    const before =
      page?.cursor === undefined
        ? null
        : this.pageCursors.decodeConversationMessages(
            actor.workspaceId,
            requestedConversationId,
            page.cursor,
          );
    return this.unitOfWork.withActor(actor, async (scope) => {
      if (
        (await this.selectConversation(scope, requestedConversationId)) === null
      ) {
        throw notFound("CONVERSATION_NOT_FOUND", "conversation");
      }
      const beforePredicate =
        before === null
          ? sql``
          : sql`AND (sequence_number, message_id) <
              (${before.sequence}::bigint, ${before.messageId}::uuid)`;
      const result = await sql<MessageRow>`
        SELECT message_id,
               conversation_id,
               sequence_number,
               direction,
               sender_type,
               body_text,
               producer_agent_run_id,
               delivery_status,
               provider_message_id,
               created_at
        FROM (
          SELECT message_id,
                 conversation_id,
                 sequence_number,
                 direction,
                 sender_type,
                 body_text,
                 producer_agent_run_id,
                 delivery_status,
                 provider_message_id,
                 created_at
          FROM conversation.messages
          WHERE workspace_id = ${scope.workspaceId}::uuid
            AND conversation_id = ${requestedConversationId}::uuid
            AND status = 'PERSISTED'
            ${beforePredicate}
          ORDER BY sequence_number DESC, message_id DESC
          LIMIT ${limit + 1}
        ) AS recent_messages
        ORDER BY sequence_number, message_id
      `.execute(tenantDatabase(scope));
      const messageRows = result.rows.slice(-limit);
      const truncated = result.rows.length > limit;
      const oldestMessage = messageRows[0];
      return {
        messages: messageRows.map(mapMessage),
        truncated,
        nextCursor:
          page !== undefined && truncated && oldestMessage !== undefined
            ? this.pageCursors.encodeConversationMessages(
                scope.workspaceId,
                requestedConversationId,
                {
                  sequence: String(oldestMessage.sequence_number),
                  messageId: oldestMessage.message_id,
                },
              )
            : null,
      };
    });
  }

  getAgentRun(
    actor: ActorContext,
    requestedAgentRunId: AgentRunId,
  ): Promise<AgentRunResponse> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      const row = await this.selectAgentRun(scope, requestedAgentRunId);
      if (row === null) throw notFound("AGENT_RUN_NOT_FOUND", "agent run");
      return mapAgentRun(row);
    });
  }

  getAgentRunTrace(
    actor: ActorContext,
    requestedAgentRunId: AgentRunId,
  ): Promise<AgentRunTraceResponse> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      const row = await this.selectAgentRun(scope, requestedAgentRunId);
      if (row === null) throw notFound("AGENT_RUN_NOT_FOUND", "agent run");
      const run = mapAgentRun(row);
      const canReadCrm = actor.grantedPermissions.includes("crm:read");
      const canReadKnowledge =
        actor.grantedPermissions.includes("knowledge:read");
      const canReadMemory = actor.grantedPermissions.includes("memory:read");
      const [
        events,
        contextBuilds,
        contextItems,
        modelInvocations,
        toolExecutions,
        toolExecutionEvents,
        crmChanges,
        crmFieldCandidates,
        retrievalRuns,
        memoryCandidates,
        stateProcessingRuns,
      ] = await Promise.all([
        traceRows(scope, "events", requestedAgentRunId),
        traceRows(scope, "contextBuilds", requestedAgentRunId),
        contextItemTraceRows(scope, requestedAgentRunId),
        traceRows(scope, "modelInvocations", requestedAgentRunId),
        traceRows(scope, "toolExecutions", requestedAgentRunId),
        traceRows(scope, "toolExecutionEvents", requestedAgentRunId),
        canReadCrm
          ? traceRows(scope, "crmChanges", requestedAgentRunId)
          : Promise.resolve([]),
        canReadCrm
          ? traceRows(scope, "crmFieldCandidates", requestedAgentRunId)
          : Promise.resolve([]),
        canReadKnowledge
          ? traceRows(scope, "retrievalRuns", requestedAgentRunId)
          : Promise.resolve([]),
        canReadMemory
          ? traceRows(scope, "memoryCandidates", requestedAgentRunId)
          : Promise.resolve([]),
        traceRows(scope, "stateProcessingRuns", requestedAgentRunId),
      ]);
      const writeToolExecutionIds = new Set(
        toolExecutions.flatMap((execution) => {
          const executionId = execution["tool_execution_id"];
          return execution["risk_level"] !== "READ" &&
            typeof executionId === "string"
            ? [executionId]
            : [];
        }),
      );
      return {
        run,
        events: events.map((event) =>
          redactAgentRunEventTrace(event, {
            canReadCrm,
            writeToolExecutionIds,
          }),
        ),
        contextBuilds: contextBuilds.map((build) =>
          redactContextBuildTrace(build, {
            canReadCrm,
            canReadKnowledge,
            canReadMemory,
          }),
        ),
        contextItems: contextItems.map((item) =>
          redactContextItemTrace(item, {
            canReadCrm,
            canReadKnowledge,
            canReadMemory,
          }),
        ),
        modelInvocations,
        toolExecutions: toolExecutions.map((execution) =>
          redactToolTrace(execution, { canReadCrm, canReadKnowledge }),
        ),
        toolExecutionEvents: toolExecutionEvents.map((event) =>
          redactToolExecutionEventTrace(event, {
            canReadCrm,
            canReadKnowledge,
          }),
        ),
        crmChanges,
        crmFieldCandidates,
        retrievalRuns,
        memoryCandidates,
        stateProcessingRuns: stateProcessingRuns.map((stateRun) =>
          redactStateProcessingTrace(stateRun, { canReadCrm, canReadMemory }),
        ),
      };
    });
  }

  private async readContact(
    scope: TenantScope,
    requestedContactId: ContactId,
  ): Promise<ContactSummary> {
    const contactResult = await sql<ContactRow>`
      SELECT contact_id, display_name, status, version, created_at, updated_at
      FROM crm.contacts
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const contact = contactResult.rows[0];
    if (contact === undefined)
      throw notFound("CRM_CONTACT_NOT_FOUND", "contact");
    const fieldsResult = await sql<FieldRow>`
      SELECT value.contact_id,
             definition.field_key,
             value.value,
             value.classification,
             value.confidence,
             value.version
      FROM crm.contact_field_values AS value
      JOIN crm.field_definitions AS definition
        ON definition.workspace_id = value.workspace_id
       AND definition.field_definition_id = value.field_definition_id
      WHERE value.workspace_id = ${scope.workspaceId}::uuid
        AND value.contact_id = ${requestedContactId}::uuid
        AND definition.status = 'ACTIVE'
      ORDER BY definition.field_key
    `.execute(tenantDatabase(scope));
    const opportunityResult = await sql<OpportunityRow>`
      SELECT contact_id, opportunity_id, stage_code, version
      FROM crm.opportunities
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
        AND status = 'OPEN'
      ORDER BY updated_at DESC, opportunity_id
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const opportunity = opportunityResult.rows[0];
    return mapContact(contact, fieldsResult.rows, opportunity);
  }

  private async requireActiveContact(
    scope: TenantScope,
    requestedContactId: string,
  ): Promise<void> {
    const result = await sql<{ found: boolean }>`
      SELECT true AS found
      FROM crm.contacts
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
        AND status = 'ACTIVE'
    `.execute(tenantDatabase(scope));
    if (result.rows.length === 0) {
      throw notFound("CRM_CONTACT_NOT_FOUND", "contact");
    }
  }

  private async requireActiveAgentConfig(
    scope: TenantScope,
    requestedAgentId: string,
  ): Promise<ActiveAgentConfigRow> {
    const result = await sql<ActiveAgentConfigRow>`
      SELECT agent.agent_id,
             config.agent_config_version_id,
             config.model_provider,
             config.model_name,
             config.config
      FROM agent.agents AS agent
      JOIN agent.agent_config_versions AS config
        ON config.workspace_id = agent.workspace_id
       AND config.agent_id = agent.agent_id
       AND config.agent_config_version_id = agent.active_config_version_id
      WHERE agent.workspace_id = ${scope.workspaceId}::uuid
        AND agent.agent_id = ${requestedAgentId}::uuid
        AND agent.status = 'ACTIVE'
        AND config.lifecycle_status = 'PUBLISHED'
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    if (row === undefined) throw notFound("AGENT_NOT_FOUND", "agent");
    return row;
  }

  private async selectConversations(
    scope: TenantScope,
    limit: number,
    after: {
      readonly updatedAt: string;
      readonly conversationId: string;
    } | null,
  ): Promise<readonly ConversationListRow[]> {
    const afterPredicate =
      after === null
        ? sql``
        : sql`AND (
            updated_at < ${after.updatedAt}::timestamptz
            OR (
              updated_at = ${after.updatedAt}::timestamptz
              AND conversation_id > ${after.conversationId}::uuid
            )
          )`;
    const result = await sql<ConversationListRow>`
      SELECT conversation_id,
             contact_id,
             agent_id,
             channel_code,
             status,
             ownership,
             version,
             created_at,
             updated_at,
             pg_catalog.to_char(
               updated_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
             ) AS updated_at_cursor
      FROM conversation.conversations
      WHERE workspace_id = ${scope.workspaceId}::uuid
        ${afterPredicate}
      ORDER BY updated_at DESC, conversation_id
      LIMIT ${limit + 1}
    `.execute(tenantDatabase(scope));
    return result.rows;
  }

  private async selectConversation(
    scope: TenantScope,
    requestedConversationId: ConversationId,
  ): Promise<ConversationRow | null> {
    const result = await sql<ConversationRow>`
      SELECT conversation_id,
             contact_id,
             agent_id,
             channel_code,
             status,
             ownership,
             version,
             created_at,
             updated_at
      FROM conversation.conversations
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND conversation_id = ${requestedConversationId}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    return result.rows[0] ?? null;
  }

  private async selectAgentRun(
    scope: TenantScope,
    requestedAgentRunId: AgentRunId,
  ): Promise<AgentRunRow | null> {
    const result = await sql<AgentRunRow>`
      SELECT agent_run_id,
             conversation_id,
             input_message_id,
             output_message_id,
             status,
             version,
             model_call_count,
             tool_call_count,
             step_count,
             failure_code,
             state_policy_version,
             state_processing_status,
             state_processed_at,
             created_at,
             started_at,
             completed_at
      FROM agent_runtime.agent_runs
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND agent_run_id = ${requestedAgentRunId}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    return result.rows[0] ?? null;
  }

  private async reserve(
    scope: TenantScope,
    actor: ActorContext,
    commandScope: string,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<IdempotencyReservation> {
    const now = this.clock.now();
    const reservation = await this.idempotency.reserve(scope, {
      scope: commandScope,
      idempotencyKey,
      requestHash,
      leaseOwner: `request:${actor.requestId}`,
      leaseUntil: new Date(now.getTime() + 30_000),
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    });
    return reservation;
  }

  private async complete(
    scope: TenantScope,
    actor: ActorContext,
    commandScope: string,
    idempotencyKey: string,
    requestHash: string,
    resultReference: string,
    responseStatus: number,
    responseBody: unknown,
  ): Promise<void> {
    const completed = await this.idempotency.complete(scope, {
      scope: commandScope,
      idempotencyKey,
      requestHash,
      leaseOwner: `request:${actor.requestId}`,
      status: "SUCCEEDED",
      resultReference,
      responseStatus,
      responseBody,
    });
    if (!completed) {
      throw applicationFailure({
        code: "IDEMPOTENCY_LOST",
        category: "CONFLICT",
        retryable: true,
        safeMessage: "The command lease was lost before completion",
      });
    }
  }

  private async writeAudit(
    scope: TenantScope,
    actor: ActorContext,
    input: {
      readonly action: string;
      readonly targetType: string;
      readonly targetId: string;
      readonly afterState: Readonly<Record<string, unknown>>;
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
        ${actor.principalType},
        ${actor.principalId}::uuid,
        ${input.action},
        ${input.targetType},
        ${input.targetId},
        ${actor.requestId},
        ${actor.traceId},
        ${JSON.stringify(input.afterState)}::jsonb,
        ${JSON.stringify({ authenticationMethod: actor.authenticationMethod })}::jsonb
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
      readonly aggregateVersion: number;
      readonly payload: Readonly<Record<string, unknown>>;
    },
  ): Promise<void> {
    const eventId = this.ids.next();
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
        ${input.aggregateType},
        ${input.aggregateId},
        ${input.aggregateVersion}::bigint,
        ${actor.traceId},
        ${actor.requestId},
        ${JSON.stringify(input.payload)}::jsonb,
        ${`${input.eventType}:${eventId}`},
        ${this.options.outboxMaxAttempts}
      )
    `.execute(tenantDatabase(scope));
  }
}

function mapContact(
  contact: ContactRow,
  fields: readonly FieldRow[],
  opportunity: OpportunityRow | undefined,
): ContactSummary {
  return {
    contactId: contact.contact_id,
    displayName: contact.display_name,
    status: contact.status,
    version: Number(contact.version),
    fields: fields.map(mapContactField),
    opportunity:
      opportunity === undefined
        ? null
        : {
            opportunityId: opportunity.opportunity_id,
            stageCode: opportunity.stage_code,
            version: Number(opportunity.version),
          },
    createdAt: contact.created_at.toISOString(),
    updatedAt: contact.updated_at.toISOString(),
  };
}

function mapContactField(field: FieldRow): ContactField {
  return {
    key: field.field_key,
    value: field.value,
    classification: field.classification,
    confidence: Number(field.confidence),
    version: Number(field.version),
  };
}

function mapConversation(row: ConversationRow): ConversationSummary {
  return {
    conversationId: row.conversation_id,
    contactId: row.contact_id,
    agentId: row.agent_id,
    channel: row.channel_code,
    status: row.status,
    owner: row.ownership,
    version: Number(row.version),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapMessage(row: MessageRow): ConversationMessage {
  return {
    messageId: messageId(row.message_id),
    conversationId: conversationId(row.conversation_id),
    direction: row.direction,
    authorType: row.sender_type === "CUSTOMER" ? "CONTACT" : row.sender_type,
    text: row.body_text,
    sequence: Number(row.sequence_number),
    agentRunId:
      row.producer_agent_run_id === null
        ? null
        : agentRunId(row.producer_agent_run_id),
    deliveryStatus: row.delivery_status,
    providerMessageId: row.provider_message_id,
    createdAt: row.created_at.toISOString(),
  };
}

function mapAgentRun(row: AgentRunRow): AgentRunResponse {
  return {
    agentRunId: row.agent_run_id,
    conversationId: row.conversation_id,
    inputMessageId: row.input_message_id,
    outputMessageId: row.output_message_id,
    status: row.status,
    version: Number(row.version),
    modelCalls: row.model_call_count,
    toolCalls: row.tool_call_count,
    totalSteps: row.step_count,
    failureCode: row.failure_code,
    statePolicyVersion: row.state_policy_version,
    stateProcessingStatus: row.state_processing_status,
    stateProcessedAt: row.state_processed_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

function replayCreateConversation(
  reservation: IdempotencyReservation,
): CreateConversationResponse | null {
  const record = replayRecord(reservation);
  if (record === null) return null;
  if (
    record.responseStatus !== 201 ||
    !Value.Check(CreateConversationResponseSchema, record.responseBody)
  ) {
    throw missingIdempotencyResult();
  }
  const response = record.responseBody;
  if (response.conversation.conversationId !== record.resultReference) {
    throw missingIdempotencyResult();
  }
  return { ...response, replayed: true };
}

function replayAcceptedMessage(
  reservation: IdempotencyReservation,
): AcceptMessageResponse | null {
  const record = replayRecord(reservation);
  if (record === null) return null;
  if (
    record.responseStatus !== 202 ||
    !Value.Check(AcceptMessageResponseSchema, record.responseBody)
  ) {
    throw missingIdempotencyResult();
  }
  const response = record.responseBody;
  if (response.agentRunId !== record.resultReference) {
    throw missingIdempotencyResult();
  }
  return { ...response, replayed: true };
}

function replayRecord(
  reservation: IdempotencyReservation,
): IdempotencyRecord | null {
  switch (reservation.kind) {
    case "ACQUIRED":
      return null;
    case "CONFLICT":
      throw applicationFailure({
        code: "IDEMPOTENCY_CONFLICT",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "The idempotency key was used for a different request",
      });
    case "IN_PROGRESS":
      throw applicationFailure({
        code: "IDEMPOTENCY_IN_PROGRESS",
        category: "CONFLICT",
        retryable: true,
        safeMessage: "The idempotent command is already in progress",
      });
    case "REPLAY":
      if (reservation.record.resultReference === null) {
        throw applicationFailure({
          code: reservation.record.errorCode ?? "IDEMPOTENT_COMMAND_FAILED",
          category: "CONFLICT",
          retryable: reservation.record.status === "FAILED_RETRYABLE",
          safeMessage: "The earlier command did not produce a result",
        });
      }
      return reservation.record;
  }
}

function missingIdempotencyResult(): Error {
  return applicationFailure({
    code: "IDEMPOTENCY_RESULT_MISSING",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "The stored command result is unavailable",
  });
}

function notFound(code: string, noun: string): Error {
  return applicationFailure({
    code,
    category: "NOT_FOUND",
    retryable: false,
    safeMessage: `The requested ${noun} was not found`,
  });
}

function normalizeMessageRequest(
  request: AcceptMessageRequest,
): AcceptMessageRequest {
  const text = normalizeMessageText(request.text);
  if (Buffer.byteLength(text, "utf8") > 8_192) {
    throw applicationFailure({
      code: "CONVERSATION_MESSAGE_TOO_LARGE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Message text must not exceed 8192 UTF-8 bytes",
    });
  }
  const clientMessageId = request.clientMessageId.trim();
  if (clientMessageId.length === 0) {
    throw applicationFailure({
      code: "CONVERSATION_INVALID_CLIENT_MESSAGE_ID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The client message identifier cannot be blank",
    });
  }
  return { clientMessageId, text };
}

function positiveConfigInteger(value: unknown, key: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw applicationFailure({
      code: "AGENT_CONFIG_INVALID",
      category: "CONFLICT",
      retryable: false,
      safeMessage: `The active agent ${key} is invalid`,
    });
  }
  return Number(value);
}

function nonNegativeConfigInteger(value: unknown, key: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw applicationFailure({
      code: "AGENT_CONFIG_INVALID",
      category: "CONFLICT",
      retryable: false,
      safeMessage: `The active agent ${key} is invalid`,
    });
  }
  return Number(value);
}

const TRACE_PROJECTIONS = {
  events: {
    tableName: "agent_runtime.agent_run_events",
    runColumn: "trace_row.agent_run_id",
    orderColumn: "trace_row.event_number",
    recordSql: `pg_catalog.jsonb_build_object(
      'event_number', trace_row.event_number,
      'event_type', trace_row.event_type,
      'from_status', trace_row.from_status,
      'to_status', trace_row.to_status,
      'lease_version', trace_row.lease_version,
      'payload', trace_row.payload,
      'occurred_at', trace_row.occurred_at
    )`,
  },
  contextBuilds: {
    tableName: "context_engine.context_builds",
    runColumn: "trace_row.agent_run_id",
    orderColumn: "trace_row.build_number",
    recordSql: `pg_catalog.jsonb_build_object(
      'context_build_id', trace_row.context_build_id,
      'build_number', trace_row.build_number,
      'reason', trace_row.reason,
      'triggering_tool_execution_id', trace_row.triggering_tool_execution_id,
      'policy_version', trace_row.policy_version,
      'status', trace_row.status,
      'max_tokens', trace_row.max_tokens,
      'used_tokens', trace_row.used_tokens,
      'execution_path', trace_row.execution_path,
      'planner_version', trace_row.planner_version,
      'plan_trace', trace_row.plan_trace,
      'resolution_trace', trace_row.resolution_trace,
      'conflict_trace', trace_row.conflict_trace,
      'degradations', trace_row.degradations,
      'source_usage', trace_row.source_usage,
      'token_estimator_version', trace_row.token_estimator_version,
      'package_hash', trace_row.package_hash,
      'created_at', trace_row.created_at,
      'completed_at', trace_row.completed_at
    )`,
  },
  modelInvocations: {
    tableName: "agent_runtime.model_invocations",
    runColumn: "trace_row.agent_run_id",
    orderColumn: "trace_row.invocation_number",
    recordSql: `pg_catalog.jsonb_build_object(
      'model_invocation_id', trace_row.model_invocation_id,
      'invocation_number', trace_row.invocation_number,
      'logical_invocation_number', trace_row.logical_invocation_number,
      'attempt_number', trace_row.attempt_number,
      'context_build_id', trace_row.context_build_id,
      'provider', trace_row.provider,
      'model_name', trace_row.model_name,
      'request_hash', trace_row.request_hash,
      'provider_invocation_id_hash', trace_row.provider_invocation_id_hash,
      'status', trace_row.status,
      'output_type', trace_row.output_type,
      'tool_call_count', trace_row.tool_call_count,
      'usage', trace_row.usage,
      'duration_ms', trace_row.duration_ms,
      'error', trace_row.error,
      'created_at', trace_row.created_at
    )`,
  },
  toolExecutions: {
    tableName: "tool_runtime.tool_executions",
    runColumn: "trace_row.agent_run_id",
    orderColumn: "trace_row.call_sequence",
    recordSql: `pg_catalog.jsonb_build_object(
      'tool_execution_id', trace_row.tool_execution_id,
      'model_invocation_id', trace_row.model_invocation_id,
      'call_sequence', trace_row.call_sequence,
      'tool_call_id', trace_row.tool_call_id,
      'tool_name', trace_row.tool_name,
      'tool_version', trace_row.tool_version,
      'tool_registry_version', trace_row.tool_registry_version,
      'authorization_policy_version', trace_row.authorization_policy_version,
      'risk_level', trace_row.risk_level,
      'side_effect_class', trace_row.side_effect_class,
      'authorization_decision', trace_row.authorization_decision,
      'validation_status', trace_row.validation_status,
      'status', trace_row.status,
      'arguments_hash', trace_row.arguments_hash,
      'arguments_redacted', trace_row.arguments_redacted,
      'idempotency_policy', trace_row.idempotency_policy,
      'timeout_ms', trace_row.timeout_ms,
      'max_result_bytes', trace_row.max_result_bytes,
      'max_attempts', trace_row.max_attempts,
      'retry_policy', trace_row.retry_policy,
      'attempt_count', trace_row.attempt_count,
      'replay_count', trace_row.replay_count,
      'last_replayed_at', trace_row.last_replayed_at,
      'result_summary', CASE
        WHEN trace_row.result IS NULL THEN NULL
        ELSE pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'updatedFields', trace_row.result -> 'updatedFields',
          'contactVersion', trace_row.result -> 'contactVersion',
          'replayed', trace_row.result -> 'replayed',
          'taskId', trace_row.result -> 'taskId',
          'contactId', trace_row.result -> 'contactId',
          'status', trace_row.result -> 'status',
          'dueAt', trace_row.result -> 'dueAt',
          'version', trace_row.result -> 'version',
          'day', trace_row.result -> 'day',
          'availableSlots', trace_row.result -> 'availableSlots',
          'authoritative', trace_row.result -> 'authoritative',
          'scheduled', trace_row.result -> 'scheduled'
        ))
      END,
      'result_bytes', trace_row.result_bytes,
      'result_hash', trace_row.result_hash,
      'terminal_reason_code', trace_row.terminal_reason_code,
      'handler_name', trace_row.handler_name,
      'lifecycle_version', trace_row.lifecycle_version,
      'context_invalidations', trace_row.context_invalidations,
      'started_at', trace_row.started_at,
      'completed_at', trace_row.completed_at
    )`,
  },
  toolExecutionEvents: {
    tableName: "tool_runtime.tool_execution_events",
    runColumn: "trace_row.agent_run_id",
    orderColumn:
      "trace_row.call_sequence, trace_row.occurred_at, trace_row.tool_execution_event_id",
    recordSql: `pg_catalog.jsonb_build_object(
      'tool_execution_event_id', trace_row.tool_execution_event_id,
      'tool_execution_id', trace_row.tool_execution_id,
      'model_invocation_id', trace_row.model_invocation_id,
      'call_sequence', trace_row.call_sequence,
      'tool_call_id', trace_row.tool_call_id,
      'tool_name', trace_row.tool_name,
      'event_type', trace_row.event_type,
      'attempt_number', trace_row.attempt_number,
      'reason_code', trace_row.reason_code,
      'detail', trace_row.detail,
      'occurred_at', trace_row.occurred_at,
      'created_at', trace_row.created_at
    )`,
  },
  crmChanges: {
    tableName: "crm.crm_changes",
    runColumn: "trace_row.source_agent_run_id",
    orderColumn: "trace_row.occurred_at",
    recordSql: `pg_catalog.jsonb_build_object(
      'change_id', trace_row.change_id,
      'entity_type', trace_row.entity_type,
      'entity_id', trace_row.entity_id,
      'field_key', trace_row.field_key,
      'before_value', trace_row.before_value,
      'after_value', trace_row.after_value,
      'classification', trace_row.classification,
      'confidence', trace_row.metadata -> 'confidence',
      'evidence_type', trace_row.evidence_type,
      'evidence_id', trace_row.evidence_id,
      'tool_execution_id', trace_row.tool_execution_id,
      'occurred_at', trace_row.occurred_at
    )`,
  },
  crmFieldCandidates: {
    tableName: "crm.field_candidates",
    runColumn: "trace_row.source_agent_run_id",
    orderColumn: "trace_row.created_at",
    recordSql: `pg_catalog.jsonb_build_object(
      'crm_field_candidate_id', trace_row.crm_field_candidate_id,
      'contact_id', trace_row.contact_id,
      'source_message_id', trace_row.source_message_id,
      'field_key', trace_row.field_key,
      'classification', trace_row.classification,
      'confidence', trace_row.confidence,
      'evidence_type', trace_row.evidence_type,
      'evidence_id', trace_row.evidence_id,
      'extractor_version', trace_row.extractor_version,
      'status', trace_row.status,
      'decision_reason', trace_row.decision_reason,
      'applied_change_id', trace_row.applied_change_id,
      'created_at', trace_row.created_at,
      'decided_at', trace_row.decided_at
    )`,
  },
  retrievalRuns: {
    tableName: "knowledge.retrieval_runs",
    runColumn: "trace_row.agent_run_id",
    orderColumn: "trace_row.started_at",
    recordSql: `pg_catalog.jsonb_build_object(
      'retrieval_run_id', trace_row.retrieval_run_id,
      'knowledge_base_id', trace_row.knowledge_base_id,
      'status', trace_row.status,
      'retrieval_policy_version', trace_row.retrieval_policy_version,
      'retrieval_strategy', trace_row.retrieval_strategy,
      'pipeline_version', trace_row.pipeline_version,
      'embedding_model_version', trace_row.embedding_model_version,
      'embedding_dimensions', trace_row.embedding_dimensions,
      'query_embedding_hash', trace_row.query_embedding_hash,
      'embedding_failure_code', trace_row.embedding_failure_code,
      'minimum_score', trace_row.minimum_score,
      'lexical_candidate_count', trace_row.lexical_candidate_count,
      'semantic_candidate_count', trace_row.semantic_candidate_count,
      'merged_candidate_count', trace_row.merged_candidate_count,
      'fusion_version', trace_row.fusion_version,
      'reranker_version', trace_row.reranker_version,
      'max_results', trace_row.max_results,
      'result_count', trace_row.result_count,
      'started_at', trace_row.started_at,
      'completed_at', trace_row.completed_at
    )`,
  },
  memoryCandidates: {
    tableName: "memory.memory_candidates",
    runColumn: "trace_row.source_agent_run_id",
    orderColumn: "trace_row.created_at",
    recordSql: `pg_catalog.jsonb_build_object(
      'memory_candidate_id', trace_row.memory_candidate_id,
      'contact_id', trace_row.contact_id,
      'conversation_id', trace_row.conversation_id,
      'proposed_kind', trace_row.proposed_kind,
      'semantic_key_hash', CASE
        WHEN trace_row.semantic_key IS NULL THEN NULL
        ELSE pg_catalog.encode(
          public.digest(trace_row.semantic_key, 'sha256'),
          'hex'
        )
      END,
      'importance', trace_row.importance,
      'durability', trace_row.durability,
      'sensitivity', trace_row.sensitivity,
      'extraction_reason', trace_row.extraction_reason,
      'policy_version', trace_row.policy_version,
      'evidence_type', trace_row.evidence_type,
      'evidence_reference_hash', pg_catalog.encode(
        public.digest(
          trace_row.evidence_type || ':' || trace_row.evidence_id,
          'sha256'
        ),
        'hex'
      ),
      'confidence', trace_row.confidence,
      'status', trace_row.status,
      'decision_reason', trace_row.decision_reason,
      'accepted_memory_id', trace_row.accepted_memory_id,
      'created_at', trace_row.created_at,
      'decided_at', trace_row.decided_at
    )`,
  },
  stateProcessingRuns: {
    tableName: "agent_runtime.state_processing_runs",
    runColumn: "trace_row.agent_run_id",
    orderColumn: "trace_row.started_at",
    recordSql: `pg_catalog.jsonb_build_object(
      'state_processing_run_id', trace_row.state_processing_run_id,
      'policy_version', trace_row.policy_version,
      'extractor_version', trace_row.extractor_version,
      'status', trace_row.status,
      'attempt_count', trace_row.attempt_count,
      'crm_candidate_count', trace_row.crm_candidate_count,
      'memory_candidate_count', trace_row.memory_candidate_count,
      'applied_count', trace_row.applied_count,
      'rejected_count', trace_row.rejected_count,
      'conflict_count', trace_row.conflict_count,
      'decision_trace', trace_row.decision_trace,
      'started_at', trace_row.started_at,
      'completed_at', trace_row.completed_at
    )`,
  },
} as const;

type TraceProjectionName = keyof typeof TRACE_PROJECTIONS;

type SensitiveEventPayloadContext = "CRM_CHANGE" | "WRITE_TOOL_EXECUTION";

function redactAgentRunEventTrace(
  event: Record<string, unknown>,
  permissions: {
    readonly canReadCrm: boolean;
    readonly writeToolExecutionIds: ReadonlySet<string>;
  },
): Record<string, unknown> {
  if (permissions.canReadCrm) return event;
  return {
    ...event,
    payload: redactCrmEventPayload(
      event["payload"],
      permissions.writeToolExecutionIds,
    ),
  };
}

function redactCrmEventPayload(
  value: unknown,
  writeToolExecutionIds: ReadonlySet<string>,
  context?: SensitiveEventPayloadContext,
  redactPrimitiveCollectionValues = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (
        typeof item === "string" &&
        (redactPrimitiveCollectionValues || writeToolExecutionIds.has(item))
      ) {
        return "[REDACTED]";
      }
      return redactCrmEventPayload(
        item,
        writeToolExecutionIds,
        context,
        redactPrimitiveCollectionValues,
      );
    });
  }
  if (value === null || typeof value !== "object") return value;

  const redacted: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    const normalizedKey = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (
      isDirectCrmChangeIdentifierKey(normalizedKey) ||
      isDirectWriteToolExecutionIdentifierKey(normalizedKey) ||
      isContextualIdentifierKey(normalizedKey, context) ||
      (typeof nested === "string" && writeToolExecutionIds.has(nested))
    ) {
      continue;
    }

    const nestedContext =
      sensitiveEventPayloadContext(normalizedKey) ?? context;
    redacted[key] = redactCrmEventPayload(
      nested,
      writeToolExecutionIds,
      nestedContext,
      nestedContext !== context,
    );
  }
  return redacted;
}

function sensitiveEventPayloadContext(
  normalizedKey: string,
): SensitiveEventPayloadContext | undefined {
  if (normalizedKey.includes("crmchange") && !normalizedKey.endsWith("count")) {
    return "CRM_CHANGE";
  }
  if (
    normalizedKey.includes("writetoolexecution") &&
    !normalizedKey.endsWith("count")
  ) {
    return "WRITE_TOOL_EXECUTION";
  }
  return undefined;
}

function isDirectCrmChangeIdentifierKey(normalizedKey: string): boolean {
  return normalizedKey === "crmchangeid" || normalizedKey === "crmchangeids";
}

function isDirectWriteToolExecutionIdentifierKey(
  normalizedKey: string,
): boolean {
  return (
    normalizedKey === "writetoolexecutionid" ||
    normalizedKey === "writetoolexecutionids"
  );
}

function isContextualIdentifierKey(
  normalizedKey: string,
  context: SensitiveEventPayloadContext | undefined,
): boolean {
  if (context === "CRM_CHANGE") {
    return ["id", "ids", "changeid", "changeids"].includes(normalizedKey);
  }
  if (context === "WRITE_TOOL_EXECUTION") {
    return [
      "id",
      "ids",
      "executionid",
      "executionids",
      "toolexecutionid",
      "toolexecutionids",
    ].includes(normalizedKey);
  }
  return false;
}

function redactToolTrace(
  execution: Record<string, unknown>,
  permissions: {
    readonly canReadCrm: boolean;
    readonly canReadKnowledge: boolean;
  },
): Record<string, unknown> {
  const toolName = execution["tool_name"];
  const hidesCrm =
    typeof toolName === "string" &&
    toolName.startsWith("crm.") &&
    !permissions.canReadCrm;
  const hidesKnowledge =
    toolName === "viewing.check_availability@1" &&
    !permissions.canReadKnowledge;
  if (!hidesCrm && !hidesKnowledge) return execution;
  return {
    ...execution,
    arguments_redacted: { redacted: true },
    arguments_hash: "[REDACTED]",
    result_summary: { redacted: true },
    result_hash: execution["result_hash"] === null ? null : "[REDACTED]",
    context_invalidations: [],
  };
}

function redactToolExecutionEventTrace(
  event: Record<string, unknown>,
  permissions: {
    readonly canReadCrm: boolean;
    readonly canReadKnowledge: boolean;
  },
): Record<string, unknown> {
  const toolName = event["tool_name"];
  const hidesCrm =
    typeof toolName === "string" &&
    toolName.startsWith("crm.") &&
    !permissions.canReadCrm;
  const hidesKnowledge =
    toolName === "viewing.check_availability@1" &&
    !permissions.canReadKnowledge;
  return hidesCrm || hidesKnowledge
    ? { ...event, detail: { redacted: true } }
    : event;
}

interface ContextTracePermissions {
  readonly canReadCrm: boolean;
  readonly canReadKnowledge: boolean;
  readonly canReadMemory: boolean;
}

function redactStateProcessingTrace(
  stateRun: Record<string, unknown>,
  permissions: {
    readonly canReadCrm: boolean;
    readonly canReadMemory: boolean;
  },
): Record<string, unknown> {
  const trace = stateRun["decision_trace"];
  if (trace === null || typeof trace !== "object" || Array.isArray(trace)) {
    return { ...stateRun, decision_trace: {} };
  }
  const projectedStateRun = { ...stateRun };
  const projected = { ...(trace as Record<string, unknown>) };
  if (!permissions.canReadCrm) {
    projected["crm"] = { redacted: true };
    projectedStateRun["crm_candidate_count"] = { redacted: true };
  }
  if (!permissions.canReadMemory) {
    projected["memory"] = { redacted: true };
    projectedStateRun["memory_candidate_count"] = { redacted: true };
  }
  if (!permissions.canReadCrm || !permissions.canReadMemory) {
    projectedStateRun["applied_count"] = { redacted: true };
    projectedStateRun["rejected_count"] = { redacted: true };
    projectedStateRun["conflict_count"] = { redacted: true };
  }
  const rejected = projected["rejected"];
  if (Array.isArray(rejected)) {
    projected["rejected"] = rejected.filter((observation) => {
      if (
        observation === null ||
        typeof observation !== "object" ||
        Array.isArray(observation)
      ) {
        return false;
      }
      const target = (observation as Record<string, unknown>)["target"];
      return (
        (target === "CRM" && permissions.canReadCrm) ||
        (target === "MEMORY" && permissions.canReadMemory)
      );
    });
  } else if (!permissions.canReadCrm || !permissions.canReadMemory) {
    projected["rejected"] = { redacted: true };
  }
  return { ...projectedStateRun, decision_trace: projected };
}

function contextSourceAllowed(
  sourceType: string,
  permissions: ContextTracePermissions,
): boolean {
  switch (sourceType) {
    case "CRM":
      return permissions.canReadCrm;
    case "MEMORY":
      return permissions.canReadMemory;
    case "KNOWLEDGE":
      return permissions.canReadKnowledge;
    default:
      return true;
  }
}

function redactContextItemTrace(
  item: ContextItemTrace,
  permissions: ContextTracePermissions,
): ContextItemTrace {
  if (contextSourceAllowed(item.source_type, permissions)) return item;
  return {
    ...item,
    source_id: "[REDACTED]",
    provenance: { redacted: true },
    ranking_signals: { redacted: true },
    dedupe_key: null,
    fact_key: null,
    fact_value_hash: null,
    supporting_provenance: [],
    conflict_keys: [],
  };
}

function redactContextBuildTrace(
  build: Record<string, unknown>,
  permissions: ContextTracePermissions,
): Record<string, unknown> {
  return {
    ...build,
    plan_trace: redactStructuredContextTrace(build["plan_trace"], permissions),
    resolution_trace: redactStructuredContextTrace(
      build["resolution_trace"],
      permissions,
    ),
    conflict_trace: redactStructuredContextTrace(
      build["conflict_trace"],
      permissions,
    ),
    degradations: redactStructuredContextTrace(
      build["degradations"],
      permissions,
    ),
    source_usage: redactStructuredContextTrace(
      build["source_usage"],
      permissions,
    ),
  };
}

function redactStructuredContextTrace(
  value: unknown,
  permissions: ContextTracePermissions,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactStructuredContextTrace(item, permissions));
  }
  if (value === null || typeof value !== "object") return value;

  const input = value as Record<string, unknown>;
  const declaredSource = declaredContextSource(input);
  if (
    declaredSource !== undefined &&
    !contextSourceAllowed(declaredSource, permissions)
  ) {
    return redactDeniedContextTraceObject(input);
  }

  const conflictProjection = projectConflictEvidenceReferences(
    input,
    permissions,
  );
  const redacted: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(input)) {
    const normalizedKey = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (conflictProjection !== undefined) {
      if (
        normalizedKey === "claimkeyhash" &&
        conflictProjection.hasDeniedEvidence
      ) {
        continue;
      }
      if (normalizedKey === "winnerreferencehash") {
        if (
          typeof nested !== "string" ||
          !conflictProjection.permittedReferenceHashes.has(nested)
        ) {
          continue;
        }
      }
      if (normalizedKey === "supersededreferencehashes") {
        redacted[key] = Array.isArray(nested)
          ? nested.filter(
              (candidate): candidate is string =>
                typeof candidate === "string" &&
                conflictProjection.permittedReferenceHashes.has(candidate),
            )
          : [];
        continue;
      }
    }
    const sourceFromKey = contextSourceFromKey(key);
    if (
      sourceFromKey !== undefined &&
      !contextSourceAllowed(sourceFromKey, permissions)
    ) {
      redacted[key] = { redacted: true };
      continue;
    }
    if (isRawContextTraceKey(key)) {
      redacted[key] = "[REDACTED]";
      continue;
    }
    redacted[key] = redactStructuredContextTrace(nested, permissions);
  }
  return redacted;
}

function projectConflictEvidenceReferences(
  value: Record<string, unknown>,
  permissions: ContextTracePermissions,
):
  | {
      readonly hasDeniedEvidence: boolean;
      readonly permittedReferenceHashes: ReadonlySet<string>;
    }
  | undefined {
  if (!Array.isArray(value["evidence"]) || value["evidence"].length === 0) {
    return undefined;
  }
  let hasDeniedEvidence = false;
  const permittedReferenceHashes = new Set<string>();
  for (const candidate of value["evidence"]) {
    if (candidate === null || typeof candidate !== "object") {
      hasDeniedEvidence = true;
      continue;
    }
    const evidence = candidate as Record<string, unknown>;
    const source = declaredContextSource(evidence);
    const referenceHash = evidence["referenceHash"];
    if (
      source === undefined ||
      !contextSourceAllowed(source, permissions) ||
      typeof referenceHash !== "string"
    ) {
      hasDeniedEvidence = true;
      continue;
    }
    permittedReferenceHashes.add(referenceHash);
  }
  return { hasDeniedEvidence, permittedReferenceHashes };
}

function declaredContextSource(
  value: Record<string, unknown>,
): string | undefined {
  for (const key of ["sourceType", "source_type", "source"]) {
    const candidate = value[key];
    if (
      typeof candidate === "string" &&
      ["CRM", "MEMORY", "KNOWLEDGE"].includes(candidate.toUpperCase())
    ) {
      return candidate.toUpperCase();
    }
  }
  return undefined;
}

function contextSourceFromKey(key: string): string | undefined {
  const normalized = key.replace(/[^a-z]/gi, "").toUpperCase();
  if (normalized.includes("CRM")) return "CRM";
  if (normalized.includes("MEMORY")) return "MEMORY";
  if (normalized.includes("KNOWLEDGE") || normalized.includes("RAG")) {
    return "KNOWLEDGE";
  }
  return undefined;
}

function isRawContextTraceKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (normalized.endsWith("hash")) return false;
  return (
    normalized.includes("query") ||
    normalized.includes("content") ||
    normalized === "text" ||
    normalized === "input" ||
    normalized === "value" ||
    normalized === "factvalue"
  );
}

function redactDeniedContextTraceObject(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const safeKeys = new Set([
    "authority",
    "confidence",
    "count",
    "estimatedtokens",
    "exclusionreason",
    "freshness",
    "priority",
    "rank",
    "rationalecode",
    "rationalecodes",
    "reason",
    "score",
    "selected",
    "sensitivity",
    "source",
    "sourcetype",
    "status",
    "tokenestimate",
    "utilityscore",
  ]);
  const result: Record<string, unknown> = { redacted: true };
  for (const [key, nested] of Object.entries(value)) {
    const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (safeKeys.has(normalized)) result[key] = nested;
  }
  return result;
}

async function contextItemTraceRows(
  scope: TenantScope,
  requestedAgentRunId: AgentRunId,
): Promise<ContextItemTrace[]> {
  const result = await sql<{ record: ContextItemTrace }>`
    SELECT pg_catalog.jsonb_build_object(
      'context_build_id', item.context_build_id,
      'ordinal', item.ordinal,
      'section', item.section,
      'source_type', item.source_type,
      'source_id', item.source_id,
      'authority', item.authority,
      'freshness', item.freshness,
      'confidence', item.confidence,
      'sensitivity', item.sensitivity,
      'token_estimate', item.token_estimate,
      'selected', item.selected,
      'exclusion_reason', item.exclusion_reason,
      'provenance', item.provenance,
      'utility_score', item.utility_score,
      'ranking_signals', item.ranking_signals,
      'dedupe_key', item.dedupe_key,
      'fact_key', item.fact_key,
      'fact_value_hash', item.fact_value_hash,
      'supporting_provenance', item.supporting_provenance,
      'conflict_keys', item.conflict_keys,
      'created_at', item.created_at
    ) AS record
    FROM context_engine.context_items AS item
    JOIN context_engine.context_builds AS build
      ON build.workspace_id = item.workspace_id
     AND build.context_build_id = item.context_build_id
    WHERE item.workspace_id = ${scope.workspaceId}::uuid
      AND build.workspace_id = ${scope.workspaceId}::uuid
      AND build.agent_run_id = ${requestedAgentRunId}::uuid
    ORDER BY build.build_number, item.ordinal
    LIMIT 500
  `.execute(tenantDatabase(scope));
  return result.rows.map((row) => row.record);
}

async function traceRows(
  scope: TenantScope,
  projectionName: TraceProjectionName,
  requestedAgentRunId: AgentRunId,
): Promise<Record<string, unknown>[]> {
  const projection = TRACE_PROJECTIONS[projectionName];
  const result = await sql<JsonRecordRow>`
    SELECT ${sql.raw(projection.recordSql)} AS record
    FROM ${sql.raw(projection.tableName)} AS trace_row
    WHERE trace_row.workspace_id = ${scope.workspaceId}::uuid
      AND ${sql.raw(projection.runColumn)} = ${requestedAgentRunId}::uuid
    ORDER BY ${sql.raw(projection.orderColumn)}
    LIMIT 500
  `.execute(tenantDatabase(scope));
  return result.rows.map((row) => row.record);
}
