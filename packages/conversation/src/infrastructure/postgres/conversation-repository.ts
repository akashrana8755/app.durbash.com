import { sql } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  agentId,
  agentRunId,
  contactId,
  conversationId,
  messageId,
  principalId,
  workspaceId,
  type ConversationId,
  type TenantScope,
} from "@durbash/shared";

import type {
  AppendMessageInput,
  AppendMessageResult,
  ConversationRepository,
  CreateConversationInput,
  CreateConversationResult,
  ListConversationsInput,
  ListMessagesInput,
} from "../../application/ports/conversation-repository.js";
import type {
  Conversation,
  ConversationExecutionState,
  ConversationMessage,
  MessageDirection,
  MessageSenderType,
} from "../../domain/conversation.js";

interface ConversationRow {
  workspace_id: string;
  conversation_id: string;
  channel_code: Conversation["channel"];
  channel_binding_id: string | null;
  contact_channel_address_id: string | null;
  channel_thread_key: string | null;
  contact_id: string;
  agent_id: string;
  status: Conversation["status"];
  ownership: Conversation["ownership"];
  automation_mode: Conversation["automationMode"];
  version: string | number;
  last_message_sequence: string | number;
  created_at: Date;
  updated_at: Date;
}

interface MessageRow {
  workspace_id: string;
  message_id: string;
  conversation_id: string;
  sequence_number: string | number;
  direction: MessageDirection;
  sender_type: MessageSenderType;
  sender_principal_id: string | null;
  sender_agent_id: string | null;
  body_text: string;
  channel_message_key: string | null;
  producer_agent_run_id: string | null;
  status: ConversationMessage["persistenceStatus"];
  delivery_status: ConversationMessage["deliveryStatus"];
  provider_message_id: string | null;
  created_at: Date;
}

interface ConversationSequenceRow {
  version: string | number;
  last_message_sequence: string | number;
}

export class PostgresConversationRepository implements ConversationRepository {
  async create(
    scope: TenantScope,
    input: CreateConversationInput,
  ): Promise<CreateConversationResult> {
    const database = tenantDatabase(scope);
    const related = await sql<{
      contact_exists: boolean;
      agent_exists: boolean;
      binding_exists: boolean;
    }>`
      SELECT EXISTS (
               SELECT 1 FROM crm.contacts
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND contact_id = ${input.contactId}::uuid
             ) AS contact_exists,
             EXISTS (
               SELECT 1 FROM agent.agents
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND agent_id = ${input.agentId}::uuid
             ) AS agent_exists,
             (
               ${input.channel} = 'LOCAL'
               OR EXISTS (
                 SELECT 1
                 FROM conversation.channel_bindings
                 WHERE workspace_id = ${scope.workspaceId}::uuid
                   AND channel_binding_id = ${input.channelBindingId}::uuid
                   AND channel_code = ${input.channel}
                   AND agent_id = ${input.agentId}::uuid
                   AND status = 'ACTIVE'
               )
             ) AS binding_exists
    `.execute(database);
    if (
      related.rows[0]?.contact_exists !== true ||
      related.rows[0]?.agent_exists !== true ||
      related.rows[0]?.binding_exists !== true
    ) {
      return { kind: "RELATED_RESOURCE_NOT_FOUND" };
    }

    const result = await sql<ConversationRow>`
      INSERT INTO conversation.conversations (
        workspace_id,
        conversation_id,
        channel_code,
        channel_binding_id,
        contact_channel_address_id,
        channel_thread_key,
        contact_id,
        agent_id,
        ownership,
        automation_mode,
        created_by_principal_id
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${input.conversationId}::uuid,
        ${input.channel},
        ${input.channelBindingId}::uuid,
        ${input.contactChannelAddressId}::uuid,
        ${input.channelThreadKey},
        ${input.contactId}::uuid,
        ${input.agentId}::uuid,
        ${input.ownership},
        ${input.automationMode},
        ${scope.principalId}::uuid
      )
      ON CONFLICT (workspace_id, conversation_id) DO NOTHING
      RETURNING workspace_id,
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
                version,
                last_message_sequence,
                created_at,
                updated_at
    `.execute(database);
    const created = result.rows[0];
    if (created !== undefined) {
      return { kind: "CREATED", conversation: mapConversation(created) };
    }
    const existing = await this.findById(scope, input.conversationId);
    if (existing === null) return { kind: "RELATED_RESOURCE_NOT_FOUND" };
    return existing.contactId === input.contactId &&
      existing.agentId === input.agentId &&
      existing.channel === input.channel &&
      existing.channelBindingId === input.channelBindingId &&
      existing.contactChannelAddressId === input.contactChannelAddressId &&
      existing.channelThreadKey === input.channelThreadKey &&
      existing.ownership === input.ownership &&
      existing.automationMode === input.automationMode
      ? { kind: "ALREADY_EXISTS", conversation: existing }
      : { kind: "CONFLICT" };
  }

  async list(
    scope: TenantScope,
    input: ListConversationsInput,
  ): Promise<readonly Conversation[]> {
    const result = await sql<ConversationRow>`
      SELECT workspace_id,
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
             version,
             last_message_sequence,
             created_at,
             updated_at
      FROM conversation.conversations
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND (${input.contactId}::uuid IS NULL OR contact_id = ${input.contactId}::uuid)
      ORDER BY updated_at DESC, conversation_id
      LIMIT ${input.limit}
    `.execute(tenantDatabase(scope));
    return result.rows.map(mapConversation);
  }

  async findById(
    scope: TenantScope,
    requestedConversationId: ConversationId,
  ): Promise<Conversation | null> {
    const result = await sql<ConversationRow>`
      SELECT workspace_id,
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
             version,
             last_message_sequence,
             created_at,
             updated_at
      FROM conversation.conversations
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND conversation_id = ${requestedConversationId}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    return row === undefined ? null : mapConversation(row);
  }

  async getExecutionState(
    scope: TenantScope,
    requestedConversationId: ConversationId,
  ): Promise<ConversationExecutionState | null> {
    const conversation = await this.findById(scope, requestedConversationId);
    if (conversation === null) return null;
    return {
      conversationId: conversation.conversationId,
      channel: conversation.channel,
      channelBindingId: conversation.channelBindingId,
      contactChannelAddressId: conversation.contactChannelAddressId,
      channelThreadKey: conversation.channelThreadKey,
      version: conversation.version,
      status: conversation.status,
      ownership: conversation.ownership,
      automationMode: conversation.automationMode,
      agentId: conversation.agentId,
      contactId: conversation.contactId,
    };
  }

  async listMessages(
    scope: TenantScope,
    requestedConversationId: ConversationId,
    input: ListMessagesInput,
  ): Promise<readonly ConversationMessage[]> {
    const result = await sql<MessageRow>`
      SELECT workspace_id,
             message_id,
             conversation_id,
             sequence_number,
             direction,
             sender_type,
             sender_principal_id,
             sender_agent_id,
             body_text,
             channel_message_key,
             producer_agent_run_id,
             status,
             delivery_status,
             provider_message_id,
             created_at
      FROM conversation.messages
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND conversation_id = ${requestedConversationId}::uuid
        AND (
          ${input.beforeSequence}::bigint IS NULL
          OR sequence_number < ${input.beforeSequence}::bigint
        )
      ORDER BY sequence_number DESC
      LIMIT ${input.limit}
    `.execute(tenantDatabase(scope));
    return result.rows.map(mapMessage).reverse();
  }

  async appendMessage(
    scope: TenantScope,
    input: AppendMessageInput,
  ): Promise<AppendMessageResult> {
    const database = tenantDatabase(scope);
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
          ${`${scope.workspaceId}:${input.draft.conversationId}`},
          0
        )
      )
    `.execute(database);
    const duplicate = await sql<MessageRow>`
      SELECT workspace_id,
             message_id,
             conversation_id,
             sequence_number,
             direction,
             sender_type,
             sender_principal_id,
             sender_agent_id,
             body_text,
             channel_message_key,
             producer_agent_run_id,
             status,
             delivery_status,
             provider_message_id,
             created_at
      FROM conversation.messages
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND conversation_id = ${input.draft.conversationId}::uuid
        AND (
          message_id = ${input.draft.messageId}::uuid
          OR (
            ${input.draft.channelMessageKey}::text IS NOT NULL
            AND channel_message_key = ${input.draft.channelMessageKey}
          )
        )
      LIMIT 1
    `.execute(database);
    const duplicateRow = duplicate.rows[0];
    if (duplicateRow !== undefined) {
      if (!isSameLogicalMessage(duplicateRow, input.draft)) {
        return { kind: "IDEMPOTENCY_CONFLICT" };
      }
      const state = await this.getExecutionState(
        scope,
        input.draft.conversationId,
      );
      return state === null
        ? { kind: "NOT_FOUND" }
        : {
            kind: "DUPLICATE",
            message: mapMessage(duplicateRow),
            conversationVersion: state.version,
          };
    }

    const sequence = await sql<ConversationSequenceRow>`
      UPDATE conversation.conversations
      SET version = version + 1,
          last_message_sequence = last_message_sequence + 1
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND conversation_id = ${input.draft.conversationId}::uuid
        AND version = ${input.expectedConversationVersion}
      RETURNING version, last_message_sequence
    `.execute(database);
    const sequenceRow = sequence.rows[0];
    if (sequenceRow === undefined) {
      const state = await this.getExecutionState(
        scope,
        input.draft.conversationId,
      );
      return state === null
        ? { kind: "NOT_FOUND" }
        : {
            kind: "VERSION_CONFLICT",
            actualConversationVersion: state.version,
          };
    }

    const inserted = await sql<MessageRow>`
      INSERT INTO conversation.messages (
        workspace_id,
        message_id,
        conversation_id,
        sequence_number,
        direction,
        sender_type,
        sender_principal_id,
        sender_agent_id,
        body_text,
        content,
        channel_message_key,
        producer_agent_run_id,
        status,
        delivery_status,
        provider_message_id
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${input.draft.messageId}::uuid,
        ${input.draft.conversationId}::uuid,
        ${Number(sequenceRow.last_message_sequence)},
        ${input.draft.direction},
        ${input.draft.senderType},
        ${input.draft.senderPrincipalId}::uuid,
        ${input.draft.senderAgentId}::uuid,
        ${input.draft.bodyText},
        '{}'::jsonb,
        ${input.draft.channelMessageKey},
        ${input.draft.producerAgentRunId}::uuid,
        ${input.draft.persistenceStatus},
        ${input.draft.deliveryStatus},
        ${input.draft.providerMessageId}
      )
      RETURNING workspace_id,
                message_id,
                conversation_id,
                sequence_number,
                direction,
                sender_type,
                sender_principal_id,
                sender_agent_id,
                body_text,
                channel_message_key,
                producer_agent_run_id,
                status,
                delivery_status,
                provider_message_id,
                created_at
    `.execute(database);
    const row = inserted.rows[0];
    if (row === undefined)
      throw new Error("Conversation message insert returned no row");
    return {
      kind: "APPENDED",
      message: mapMessage(row),
      conversationVersion: Number(sequenceRow.version),
    };
  }
}

function isSameLogicalMessage(
  row: MessageRow,
  draft: AppendMessageInput["draft"],
): boolean {
  return (
    row.conversation_id === draft.conversationId &&
    row.direction === draft.direction &&
    row.sender_type === draft.senderType &&
    row.sender_principal_id === draft.senderPrincipalId &&
    row.sender_agent_id === draft.senderAgentId &&
    row.body_text === draft.bodyText &&
    row.channel_message_key === draft.channelMessageKey &&
    row.producer_agent_run_id === draft.producerAgentRunId
  );
}

function mapConversation(row: ConversationRow): Conversation {
  return {
    workspaceId: workspaceId(row.workspace_id),
    conversationId: conversationId(row.conversation_id),
    channel: row.channel_code,
    channelBindingId: row.channel_binding_id,
    contactChannelAddressId: row.contact_channel_address_id,
    channelThreadKey: row.channel_thread_key,
    contactId: contactId(row.contact_id),
    agentId: agentId(row.agent_id),
    status: row.status,
    ownership: row.ownership,
    automationMode: row.automation_mode,
    version: Number(row.version),
    lastMessageSequence: Number(row.last_message_sequence),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): ConversationMessage {
  return {
    workspaceId: workspaceId(row.workspace_id),
    messageId: messageId(row.message_id),
    conversationId: conversationId(row.conversation_id),
    sequence: Number(row.sequence_number),
    direction: row.direction,
    senderType: row.sender_type,
    senderPrincipalId:
      row.sender_principal_id === null
        ? null
        : principalId(row.sender_principal_id),
    senderAgentId:
      row.sender_agent_id === null ? null : agentId(row.sender_agent_id),
    bodyText: row.body_text,
    channelMessageKey: row.channel_message_key,
    producerAgentRunId:
      row.producer_agent_run_id === null
        ? null
        : agentRunId(row.producer_agent_run_id),
    persistenceStatus: row.status,
    deliveryStatus: row.delivery_status,
    providerMessageId: row.provider_message_id,
    createdAt: row.created_at,
  };
}
