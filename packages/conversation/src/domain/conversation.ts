import type {
  AgentId,
  AgentRunId,
  ContactId,
  ConversationId,
  MessageId,
  PrincipalId,
  WorkspaceId,
} from "@durbash/shared";

export type ConversationChannel = "LOCAL" | "SMS";
export type ConversationStatus =
  | "OPEN"
  | "WAITING_CUSTOMER"
  | "WAITING_INTERNAL"
  | "RESOLVED"
  | "ARCHIVED"
  | "BLOCKED";
export type ConversationOwnership = "AI" | "HUMAN" | "UNASSIGNED" | "HYBRID";
export type AutomationMode = "AUTOPILOT" | "ASSIST" | "OFF";
export type MessagePersistenceStatus = "PERSISTED" | "SUPPRESSED";
export type MessageDeliveryStatus =
  | "PENDING"
  | "SENDING"
  | "SENT"
  | "DELIVERED"
  | "READ"
  | "FAILED"
  | "SUPPRESSED"
  | "CANCELLED"
  | "RECONCILIATION_REQUIRED";

export interface Conversation {
  readonly workspaceId: WorkspaceId;
  readonly conversationId: ConversationId;
  readonly channel: ConversationChannel;
  readonly channelBindingId: string | null;
  readonly contactChannelAddressId: string | null;
  readonly channelThreadKey: string | null;
  readonly contactId: ContactId;
  readonly agentId: AgentId;
  readonly status: ConversationStatus;
  readonly ownership: ConversationOwnership;
  readonly automationMode: AutomationMode;
  readonly version: number;
  readonly lastMessageSequence: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type MessageDirection = "INBOUND" | "OUTBOUND" | "INTERNAL";
export type MessageSenderType = "CUSTOMER" | "AGENT" | "HUMAN" | "SYSTEM";

export interface ConversationMessage {
  readonly workspaceId: WorkspaceId;
  readonly messageId: MessageId;
  readonly conversationId: ConversationId;
  readonly sequence: number;
  readonly direction: MessageDirection;
  readonly senderType: MessageSenderType;
  readonly senderPrincipalId: PrincipalId | null;
  readonly senderAgentId: AgentId | null;
  readonly bodyText: string;
  readonly channelMessageKey: string | null;
  readonly producerAgentRunId: AgentRunId | null;
  readonly persistenceStatus: MessagePersistenceStatus;
  readonly deliveryStatus: MessageDeliveryStatus | null;
  readonly providerMessageId: string | null;
  readonly createdAt: Date;
}

export interface ConversationExecutionState {
  readonly conversationId: ConversationId;
  readonly channel: ConversationChannel;
  readonly channelBindingId: string | null;
  readonly contactChannelAddressId: string | null;
  readonly channelThreadKey: string | null;
  readonly version: number;
  readonly status: ConversationStatus;
  readonly ownership: ConversationOwnership;
  readonly automationMode: AutomationMode;
  readonly agentId: AgentId;
  readonly contactId: ContactId;
}

export type AgentExecutionDenialReason =
  | "AUTOMATION_DISABLED"
  | "ASSIST_MODE_REQUIRES_HUMAN"
  | "HUMAN_OWNED"
  | "UNASSIGNED"
  | "CONVERSATION_INACTIVE";

export type AgentExecutionDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: AgentExecutionDenialReason };

export interface MessageDraft {
  readonly messageId: MessageId;
  readonly conversationId: ConversationId;
  readonly direction: MessageDirection;
  readonly senderType: MessageSenderType;
  readonly senderPrincipalId: PrincipalId | null;
  readonly senderAgentId: AgentId | null;
  readonly bodyText: string;
  readonly channelMessageKey: string | null;
  readonly producerAgentRunId: AgentRunId | null;
  readonly persistenceStatus: MessagePersistenceStatus;
  readonly deliveryStatus: MessageDeliveryStatus | null;
  readonly providerMessageId: string | null;
}
