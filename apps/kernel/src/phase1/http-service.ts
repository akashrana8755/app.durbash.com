import type {
  AcceptMessageRequest,
  AcceptMessageResponse,
  AgentRunResponse,
  AgentRunTraceResponse,
  ContactListResponse,
  ContactSummary,
  ConversationListResponse,
  ConversationMessagesResponse,
  ConversationSummary,
  CreateConversationRequest,
  CreateConversationResponse,
} from "@durbash/contracts";
import type {
  ActorContext,
  AgentRunId,
  ContactId,
  ConversationId,
} from "@durbash/shared";

export interface ProductListPageRequest {
  readonly limit: number;
  readonly cursor?: string;
}

/**
 * HTTP-facing Phase 1 application boundary. Implementations coordinate module
 * application services inside a tenant-scoped unit of work; routes never see
 * repositories or a database connection.
 */
export interface Phase1HttpService {
  listContacts(
    actor: ActorContext,
    page?: ProductListPageRequest,
  ): Promise<ContactListResponse>;
  getContact(
    actor: ActorContext,
    contactId: ContactId,
  ): Promise<ContactSummary>;
  listConversations(
    actor: ActorContext,
    page?: ProductListPageRequest,
  ): Promise<ConversationListResponse>;
  getConversation(
    actor: ActorContext,
    conversationId: ConversationId,
  ): Promise<ConversationSummary>;
  createConversation(
    actor: ActorContext,
    idempotencyKey: string,
    request: CreateConversationRequest,
  ): Promise<CreateConversationResponse>;
  acceptMessage(
    actor: ActorContext,
    conversationId: ConversationId,
    idempotencyKey: string,
    request: AcceptMessageRequest,
  ): Promise<AcceptMessageResponse>;
  listMessages(
    actor: ActorContext,
    conversationId: ConversationId,
    page?: ProductListPageRequest,
  ): Promise<ConversationMessagesResponse>;
  getAgentRun(
    actor: ActorContext,
    agentRunId: AgentRunId,
  ): Promise<AgentRunResponse>;
  getAgentRunTrace(
    actor: ActorContext,
    agentRunId: AgentRunId,
  ): Promise<AgentRunTraceResponse>;
}
