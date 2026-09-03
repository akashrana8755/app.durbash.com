import { applicationFailure } from "@durbash/shared";

import type {
  AgentExecutionDecision,
  Conversation,
  ConversationStatus,
  MessageDraft,
} from "./conversation.js";

export const MAX_MESSAGE_TEXT_LENGTH = 8_192;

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
