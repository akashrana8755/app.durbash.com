import type {
  AgentId,
  AgentRunId,
  ContactId,
  ConversationId,
  MessageId,
  TenantScope,
} from "@durbash/shared";

import type {
  AutomationMode,
  Conversation,
  ConversationChannel,
  ConversationExecutionState,
  ConversationMessage,
  ConversationOwnership,
  MessageDraft,
} from "../../domain/conversation.js";

export interface CreateConversationInput {
  readonly conversationId: ConversationId;
  readonly channel: ConversationChannel;
  readonly channelBindingId: string | null;
  readonly contactChannelAddressId: string | null;
  readonly channelThreadKey: string | null;
  readonly contactId: ContactId;
  readonly agentId: AgentId;
  readonly ownership: ConversationOwnership;
  readonly automationMode: AutomationMode;
}

export type CreateConversationResult =
  | { readonly kind: "CREATED"; readonly conversation: Conversation }
  | { readonly kind: "ALREADY_EXISTS"; readonly conversation: Conversation }
  | { readonly kind: "CONFLICT" }
  | { readonly kind: "RELATED_RESOURCE_NOT_FOUND" };

export interface ListConversationsInput {
  readonly contactId: ContactId | null;
  readonly limit: number;
}

export interface ListMessagesInput {
  readonly beforeSequence: number | null;
  readonly limit: number;
}

export interface AppendMessageInput {
  readonly expectedConversationVersion: number;
  readonly draft: MessageDraft;
}

export type AppendMessageResult =
  | {
      readonly kind: "APPENDED";
      readonly message: ConversationMessage;
      readonly conversationVersion: number;
    }
  | {
      readonly kind: "DUPLICATE";
      readonly message: ConversationMessage;
      readonly conversationVersion: number;
    }
  | {
      readonly kind: "VERSION_CONFLICT";
      readonly actualConversationVersion: number;
    }
  | { readonly kind: "IDEMPOTENCY_CONFLICT" }
  | { readonly kind: "NOT_FOUND" };

export interface ConversationRepository {
  create(
    scope: TenantScope,
    input: CreateConversationInput,
  ): Promise<CreateConversationResult>;
  list(
    scope: TenantScope,
    input: ListConversationsInput,
  ): Promise<readonly Conversation[]>;
  findById(
    scope: TenantScope,
    conversationId: ConversationId,
  ): Promise<Conversation | null>;
  getExecutionState(
    scope: TenantScope,
    conversationId: ConversationId,
  ): Promise<ConversationExecutionState | null>;
  listMessages(
    scope: TenantScope,
    conversationId: ConversationId,
    input: ListMessagesInput,
  ): Promise<readonly ConversationMessage[]>;
  appendMessage(
    scope: TenantScope,
    input: AppendMessageInput,
  ): Promise<AppendMessageResult>;
}

export interface AcceptInboundTurnInput {
  readonly conversationId: ConversationId;
  readonly messageId: MessageId;
  readonly agentRunId: AgentRunId;
  readonly bodyText: string;
  readonly channelMessageKey: string;
  readonly idempotencyKey: string;
}

export type AcceptInboundTurnResult =
  | {
      readonly kind: "ACCEPTED" | "REPLAYED";
      readonly message: ConversationMessage;
      readonly agentRunId: AgentRunId;
    }
  | { readonly kind: "NOT_FOUND" }
  | { readonly kind: "AGENT_EXECUTION_DENIED"; readonly reason: string }
  | { readonly kind: "CONFLICT" };

/**
 * This port is implemented at the composition boundary because admission must
 * atomically write Conversation, Agent Runtime, jobs, audit, and outbox data.
 */
export interface ConversationTurnAdmission {
  accept(
    scope: TenantScope,
    input: AcceptInboundTurnInput,
  ): Promise<AcceptInboundTurnResult>;
}
