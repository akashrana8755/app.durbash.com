import { applicationFailure } from "@durbash/shared";

import type {
  AgentExecutionDecision,
  Conversation,
  ConversationChannel,
  ConversationStatus,
  MessageDraft,
} from "./conversation.js";

export const MAX_MESSAGE_TEXT_LENGTH = 8_192;
export const MAX_CHANNEL_THREAD_KEY_LENGTH = 256;

export interface ConversationChannelIdentity {
  readonly channel: ConversationChannel;
  readonly channelBindingId: string | null;
  readonly contactChannelAddressId: string | null;
  readonly channelThreadKey: string | null;
}

const ALLOWED_STATUS_TRANSITIONS: Readonly<
  Record<ConversationStatus, readonly ConversationStatus[]>
> = {
  OPEN: ["WAITING_CUSTOMER", "WAITING_INTERNAL", "RESOLVED", "BLOCKED"],
  WAITING_CUSTOMER: ["OPEN", "WAITING_INTERNAL", "RESOLVED", "BLOCKED"],
  WAITING_INTERNAL: ["OPEN", "WAITING_CUSTOMER", "RESOLVED", "BLOCKED"],
  RESOLVED: ["OPEN", "ARCHIVED"],
  ARCHIVED: [],
  BLOCKED: ["OPEN", "WAITING_INTERNAL", "RESOLVED", "ARCHIVED"],
};

export function decideAgentExecution(
  conversation: Pick<Conversation, "automationMode" | "ownership" | "status">,
): AgentExecutionDecision {
  if (
    conversation.status === "ARCHIVED" ||
    conversation.status === "RESOLVED" ||
    conversation.status === "BLOCKED"
  ) {
    return { allowed: false, reason: "CONVERSATION_INACTIVE" };
  }
  if (conversation.automationMode === "OFF") {
    return { allowed: false, reason: "AUTOMATION_DISABLED" };
  }
  if (conversation.automationMode === "ASSIST") {
    return { allowed: false, reason: "ASSIST_MODE_REQUIRES_HUMAN" };
  }
  if (conversation.ownership === "HUMAN") {
    return { allowed: false, reason: "HUMAN_OWNED" };
  }
  if (conversation.ownership === "UNASSIGNED") {
    return { allowed: false, reason: "UNASSIGNED" };
  }
  return { allowed: true };
}

export function normalizeMessageText(value: string): string {
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0 || normalized.length > MAX_MESSAGE_TEXT_LENGTH) {
    throw applicationFailure({
      code: "CONVERSATION_INVALID_MESSAGE_TEXT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Message text must contain between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters`,
    });
  }
  return normalized;
}

export function validateConversationChannelIdentity<
  T extends ConversationChannelIdentity,
>(identity: T): T {
  if (identity.channel === "LOCAL") {
    if (
      identity.channelBindingId !== null ||
      identity.contactChannelAddressId !== null ||
      identity.channelThreadKey !== null
    ) {
      invalidConversationChannel(
        "Local conversations cannot carry channel bindings",
      );
    }
    return identity;
  }

  if (
    !boundedChannelValue(identity.channelBindingId, 128) ||
    !boundedChannelValue(identity.contactChannelAddressId, 128) ||
    !boundedChannelValue(
      identity.channelThreadKey,
      MAX_CHANNEL_THREAD_KEY_LENGTH,
    )
  ) {
    invalidConversationChannel(
      "SMS conversations require a binding, contact address, and thread key",
    );
  }
  return identity;
}

export function validateMessageDraft(draft: MessageDraft): MessageDraft {
  if (
    draft.direction === "INBOUND" &&
    draft.senderType !== "CUSTOMER" &&
    draft.senderType !== "HUMAN"
  ) {
    invalidMessage("Inbound local messages must be sent by a contact");
  }
  if (
    draft.direction === "OUTBOUND" &&
    draft.senderType !== "AGENT" &&
    draft.senderType !== "HUMAN" &&
    draft.senderType !== "SYSTEM"
  ) {
    invalidMessage("Outbound messages have an invalid sender type");
  }
  if (draft.senderType === "HUMAN" && draft.senderPrincipalId === null) {
    invalidMessage("Human-authored messages require an actor reference");
  }
  if (draft.senderType === "AGENT" && draft.producerAgentRunId === null) {
    invalidMessage("Agent-authored messages require an agent run reference");
  }
  if (draft.senderType === "AGENT" && draft.senderAgentId === null) {
    invalidMessage("Agent-authored messages require an agent reference");
  }
  if (draft.senderType !== "AGENT" && draft.senderAgentId !== null) {
    invalidMessage("Only agent-authored messages may carry an agent reference");
  }
  if (draft.senderType !== "HUMAN" && draft.senderPrincipalId !== null) {
    invalidMessage("Only human-authored messages may carry an actor reference");
  }
  if (
    draft.channelMessageKey !== null &&
    (draft.channelMessageKey.trim().length === 0 ||
      draft.channelMessageKey.length > 200)
  ) {
    invalidMessage("The channel message key is invalid");
  }
  if (
    draft.providerMessageId !== null &&
    (draft.providerMessageId.trim().length === 0 ||
      draft.providerMessageId.length > 128 ||
      !/^[A-Za-z0-9]+$/.test(draft.providerMessageId))
  ) {
    invalidMessage("The provider message identifier is invalid");
  }
  if (draft.deliveryStatus !== null && draft.direction !== "OUTBOUND") {
    invalidMessage("Only outbound messages may carry delivery state");
  }
  if (
    draft.deliveryStatus !== null &&
    ["SENT", "DELIVERED", "READ"].includes(draft.deliveryStatus) &&
    draft.providerMessageId === null
  ) {
    invalidMessage("Accepted deliveries require a provider message identifier");
  }
  return { ...draft, bodyText: normalizeMessageText(draft.bodyText) };
}

export function assertConversationStatusTransition(
  current: ConversationStatus,
  next: ConversationStatus,
): void {
  if (current === next) return;
  if (!ALLOWED_STATUS_TRANSITIONS[current].includes(next)) {
    throw applicationFailure({
      code: "CONVERSATION_INVALID_STATUS_TRANSITION",
      category: "CONFLICT",
      retryable: false,
      safeMessage: "The conversation status transition is not allowed",
      details: { current, next },
    });
  }
}

function invalidMessage(message: string): never {
  throw applicationFailure({
    code: "CONVERSATION_INVALID_MESSAGE",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message,
  });
}

function boundedChannelValue(value: string | null, maximum: number): boolean {
  return (
    value !== null &&
    value.trim().length > 0 &&
    value.length <= maximum &&
    ![...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || codePoint === 127;
    })
  );
}

function invalidConversationChannel(message: string): never {
  throw applicationFailure({
    code: "CONVERSATION_INVALID_CHANNEL_BINDING",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message,
  });
}
