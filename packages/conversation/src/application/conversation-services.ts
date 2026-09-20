import {
  applicationFailure,
  type AgentRunId,
  type ConversationId,
  type MessageId,
  type TenantScope,
} from "@durbash/shared";

import {
  decideAgentExecution,
  normalizeMessageText,
  validateConversationChannelIdentity,
  validateMessageDraft,
} from "../domain/conversation-rules.js";
import type {
  Conversation,
  ConversationExecutionState,
  ConversationMessage,
  MessageDraft,
} from "../domain/conversation.js";
import type {
  AcceptInboundTurnResult,
  AppendMessageResult,
  ConversationRepository,
  ConversationTurnAdmission,
  CreateConversationInput,
  ListConversationsInput,
  ListMessagesInput,
} from "./ports/conversation-repository.js";

export class CreateConversation {
  constructor(private readonly repository: ConversationRepository) {}

  async execute(
    scope: TenantScope,
    input: CreateConversationInput,
  ): Promise<Conversation> {
    const result = await this.repository.create(
      scope,
      validateConversationChannelIdentity(input),
    );
    switch (result.kind) {
      case "CREATED":
      case "ALREADY_EXISTS":
        return result.conversation;
      case "RELATED_RESOURCE_NOT_FOUND":
        throw applicationFailure({
          code: "CONVERSATION_RELATED_RESOURCE_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage: "The contact or agent was not found",
        });
      case "CONFLICT":
        throw applicationFailure({
          code: "CONVERSATION_CREATE_CONFLICT",
          category: "CONFLICT",
          retryable: false,
          safeMessage: "The conversation identifier is already in use",
        });
    }
  }
}

export class ListConversations {
  constructor(private readonly repository: ConversationRepository) {}

  execute(
    scope: TenantScope,
    input: ListConversationsInput,
  ): Promise<readonly Conversation[]> {
    validateLimit(input.limit, 100);
    return this.repository.list(scope, input);
  }
}

export class GetConversation {
  constructor(private readonly repository: ConversationRepository) {}

  async execute(
    scope: TenantScope,
    conversationId: ConversationId,
  ): Promise<Conversation> {
    const conversation = await this.repository.findById(scope, conversationId);
    if (conversation === null) notFound();
    return conversation;
  }
}

export class ListRecentMessages {
  constructor(private readonly repository: ConversationRepository) {}

  execute(
    scope: TenantScope,
    conversationId: ConversationId,
    input: ListMessagesInput,
  ): Promise<readonly ConversationMessage[]> {
    validateLimit(input.limit, 100);
    if (
      input.beforeSequence !== null &&
      (!Number.isSafeInteger(input.beforeSequence) || input.beforeSequence < 1)
    ) {
      throw applicationFailure({
        code: "CONVERSATION_INVALID_CURSOR",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The message cursor is invalid",
      });
    }
    return this.repository.listMessages(scope, conversationId, input);
  }
}

export class GetConversationExecutionState {
  constructor(private readonly repository: ConversationRepository) {}

  async execute(
    scope: TenantScope,
    conversationId: ConversationId,
  ): Promise<ConversationExecutionState> {
    const state = await this.repository.getExecutionState(
      scope,
      conversationId,
    );
    if (state === null) notFound();
    return state;
  }
}

export interface AppendAssistantMessageCommand {
  readonly conversationId: ConversationId;
  readonly messageId: MessageId;
  readonly agentRunId: AgentRunId;
  readonly expectedConversationVersion: number;
  readonly bodyText: string;
}

export class AppendAssistantMessage {
  constructor(private readonly repository: ConversationRepository) {}

  async execute(
    scope: TenantScope,
    command: AppendAssistantMessageCommand,
  ): Promise<AppendMessageResult> {
    const executionState = await this.repository.getExecutionState(
      scope,
      command.conversationId,
    );
    if (executionState === null) notFound();
    const decision = decideAgentExecution(executionState);
    if (!decision.allowed) {
      throw applicationFailure({
        code: "CONVERSATION_AGENT_OUTPUT_SUPPRESSED",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "The autonomous response was suppressed",
        details: { reason: decision.reason },
      });
    }
    const draft: MessageDraft = validateMessageDraft({
      conversationId: command.conversationId,
      messageId: command.messageId,
      direction: "OUTBOUND",
      senderType: "AGENT",
      senderPrincipalId: null,
      senderAgentId: executionState.agentId,
      bodyText: command.bodyText,
      channelMessageKey: null,
      producerAgentRunId: command.agentRunId,
      persistenceStatus: "PERSISTED",
      deliveryStatus: null,
      providerMessageId: null,
    });
    return this.repository.appendMessage(scope, {
      expectedConversationVersion: command.expectedConversationVersion,
      draft,
    });
  }
}

export interface AcceptInboundTurnCommand {
  readonly conversationId: ConversationId;
  readonly messageId: MessageId;
  readonly agentRunId: AgentRunId;
  readonly bodyText: string;
  readonly channelMessageKey: string;
  readonly idempotencyKey: string;
}

export class AcceptInboundTurn {
  constructor(private readonly admission: ConversationTurnAdmission) {}

  async execute(
    scope: TenantScope,
    command: AcceptInboundTurnCommand,
  ): Promise<AcceptInboundTurnResult> {
    const bodyText = normalizeMessageText(command.bodyText);
    validateBoundedKey(command.channelMessageKey, "channel message key");
    validateBoundedKey(command.idempotencyKey, "idempotency key");
    const result = await this.admission.accept(scope, { ...command, bodyText });
    switch (result.kind) {
      case "ACCEPTED":
      case "REPLAYED":
        return result;
      case "NOT_FOUND":
        return notFound();
      case "AGENT_EXECUTION_DENIED":
        throw applicationFailure({
          code: "CONVERSATION_AGENT_EXECUTION_DENIED",
          category: "CONFLICT",
          retryable: false,
          safeMessage:
            "The conversation is not eligible for autonomous execution",
          details: { reason: result.reason },
        });
      case "CONFLICT":
        throw applicationFailure({
          code: "CONVERSATION_ADMISSION_CONFLICT",
          category: "CONFLICT",
          retryable: false,
          safeMessage: "The inbound turn conflicts with an existing request",
        });
    }
  }
}

function validateLimit(limit: number, maximum: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw applicationFailure({
      code: "CONVERSATION_INVALID_LIMIT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `The requested limit must be between 1 and ${maximum}`,
    });
  }
}

function validateBoundedKey(value: string, name: string): void {
  if (value.trim().length === 0 || value.length > 200) {
    throw applicationFailure({
      code: "CONVERSATION_INVALID_KEY",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `The ${name} is invalid`,
    });
  }
}

function notFound(): never {
  throw applicationFailure({
    code: "CONVERSATION_NOT_FOUND",
    category: "NOT_FOUND",
    retryable: false,
    safeMessage: "The requested conversation was not found",
  });
}
