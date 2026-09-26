import type { ConversationMessage } from "./types";
import { WorkspaceRequestError } from "./workspace-store";
import {
  assertDelivered,
  OutboundDeliveryError,
  outboundRequest,
  type OutboundResult,
} from "./outbound-api";

export interface MessageSummary {
  contactId: string;
  latestMessage?: ConversationMessage;
  lastInboundAt?: string;
  humanTakeover: boolean;
  recentOutboundAt: string[];
}
export interface MessagePage {
  messages: ConversationMessage[];
  nextCursor: string | null;
  summary: MessageSummary;
}
export interface AppendMessageResult {
  message: ConversationMessage;
  summary: MessageSummary;
}
export interface ConversationTransport {
  page(token: string, contactId: string, before?: string): Promise<MessagePage>;
  append(
    token: string,
    message: ConversationMessage,
    leadId?: string,
  ): Promise<AppendMessageResult>;
}
export interface ConversationState {
  messages: ConversationMessage[];
  loading: boolean;
  sending: boolean;
  error: string;
  loaded: boolean;
  nextCursor: string | null;
  pendingMessage?: ConversationMessage;
  pendingLeadId?: string;
  pendingDeliveryStatus?: OutboundResult["status"];
}
export interface HistorySnapshot {
  conversations: ReadonlyMap<string, ConversationState>;
  summaries: ReadonlyMap<string, MessageSummary>;
}
export const EMPTY_CONVERSATION: ConversationState = {
  messages: [],
  loading: false,
  sending: false,
  error: "",
  loaded: false,
  nextCursor: null,
};
const emptySnapshot = (): HistorySnapshot => ({
  conversations: new Map(),
  summaries: new Map(),
});

export function isConversationMessage(
  value: unknown,
): value is ConversationMessage {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    ["id", "contactId", "text", "sender", "at"].every(
      (key) => typeof item[key] === "string",
    ) &&
    ["inbound", "outbound", "note"].includes(String(item.direction)) &&
    !Number.isNaN(Date.parse(item.at as string)) &&
    (item.templateId === undefined || typeof item.templateId === "string") &&
    (item.documentAttachment === undefined ||
      isDocumentAttachment(item.documentAttachment))
  );
}
function isDocumentAttachment(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const file = value as Record<string, unknown>;
  return (
    ["libraryDocumentId", "fileName", "mimeType"].every(
      (key) => typeof file[key] === "string" && Boolean(file[key]),
    ) &&
    typeof file.byteSize === "number" &&
    Number.isSafeInteger(file.byteSize) &&
    file.byteSize > 0
  );
}
export function isMessageSummary(value: unknown): value is MessageSummary {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.contactId === "string" &&
    typeof item.humanTakeover === "boolean" &&
    (item.latestMessage === undefined ||
      (isConversationMessage(item.latestMessage) &&
        item.latestMessage.contactId === item.contactId &&
        item.latestMessage.direction !== "note" &&
        Array.from(item.latestMessage.text).length <= 512)) &&
    (item.lastInboundAt === undefined ||
      (typeof item.lastInboundAt === "string" &&
        !Number.isNaN(Date.parse(item.lastInboundAt)))) &&
    Array.isArray(item.recentOutboundAt) &&
    item.recentOutboundAt.length <= 2 &&
    item.recentOutboundAt.every(
      (at) => typeof at === "string" && !Number.isNaN(Date.parse(at)),
    )
  );
}

async function messageRequest(
  token: string,
  path: string,
  message?: ConversationMessage,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: message ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(message ? { "Content-Type": "application/json" } : {}),
      },
      body: message ? JSON.stringify(message) : undefined,
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new WorkspaceRequestError(
      0,
      "Cannot reach the conversation server. Your message has not been confirmed saved. Please retry.",
    );
  }
  if (!response.ok) {
    throw new WorkspaceRequestError(
      response.status,
      response.status === 401
        ? "Your access token has expired. Reconnect to load or save messages."
        : response.status === 403
          ? "This access token cannot access this conversation."
          : response.status === 409
            ? "This message ID was already used for different content. Your draft is still available."
            : response.status === 404
              ? "This customer is not available in the workspace."
              : "The conversation request failed. Please retry. Your draft is still available.",
    );
  }
  try {
    return await response.json();
  } catch {
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid conversation response. Please retry.",
    );
  }
}
export const conversationTransport: ConversationTransport = {
  async page(token, contactId, before) {
    const query = new URLSearchParams({ contactId, limit: "50" });
    if (before) query.set("before", before);
    const result = (await messageRequest(
      token,
      `/api/v1/loan-workspace/messages?${query}`,
    )) as Partial<MessagePage> | null;
    if (
      !result ||
      !Array.isArray(result.messages) ||
      result.messages.length > 50 ||
      !result.messages.every(
        (message) =>
          isConversationMessage(message) && message.contactId === contactId,
      ) ||
      !(result.nextCursor === null || typeof result.nextCursor === "string") ||
      !isMessageSummary(result.summary) ||
      result.summary.contactId !== contactId
    ) {
      throw new WorkspaceRequestError(
        502,
        "The server returned an invalid conversation response. Please retry.",
      );
    }
    return result as MessagePage;
  },
  async append(token, message, leadId) {
    if (message.direction === "outbound") {
      if (!leadId)
        throw new WorkspaceRequestError(
          400,
          "Select the active campaign lead before sending a reply.",
        );
      const result = await outboundRequest<OutboundResult>(token, "/advisor", {
        commandId: message.id,
        contactId: message.contactId,
        leadId,
        text: message.text,
        ...(message.documentAttachment
          ? { libraryDocumentId: message.documentAttachment.libraryDocumentId }
          : {}),
        ...(message.templateId ? { templateId: message.templateId } : {}),
      });
      assertDelivered(result);
      const page = await conversationTransport.page(token, message.contactId);
      const confirmed = page.messages.find(
        (item) => item.id === result.messageId,
      );
      if (!confirmed)
        throw new WorkspaceRequestError(
          502,
          "Delivery is confirmed but the saved message is not in the latest page yet. Check delivery again using this same request.",
        );
      return { message: confirmed, summary: page.summary };
    }
    const result = (await messageRequest(
      token,
      "/api/v1/loan-workspace/messages",
      message,
    )) as Partial<AppendMessageResult> | null;
    if (
      !result ||
      !isConversationMessage(result.message) ||
      result.message.id !== message.id ||
      result.message.contactId !== message.contactId ||
      !isMessageSummary(result.summary) ||
      result.summary.contactId !== message.contactId
    ) {
      throw new WorkspaceRequestError(
        502,
        "The server returned an invalid conversation response. Please retry with the same message ID.",
      );
    }
    return result as AppendMessageResult;
  },
};

/** Summaries use all demo history, while server summaries come from dedicated queries. */
export function summarizeMessages(
  messages: ConversationMessage[],
): ReadonlyMap<string, MessageSummary> {
  const byContact = new Map<string, ConversationMessage[]>();
  for (const message of messages)
    byContact.set(message.contactId, [
      ...(byContact.get(message.contactId) ?? []),
      message,
    ]);
  const summaries = new Map<string, MessageSummary>();
  for (const [contactId, history] of byContact) {
    const ordered = [...history].sort(
      (a, b) => Date.parse(a.at) - Date.parse(b.at),
    );
    const latest = ordered
      .filter((message) => message.direction !== "note")
      .at(-1);
    const lastInboundAt = ordered
      .filter((message) => message.direction === "inbound")
      .at(-1)?.at;
    const handoff = ordered
      .filter(
        (message) =>
          message.direction === "note" &&
          message.text.startsWith("Conversation assigned to"),
      )
      .at(-1);
    summaries.set(contactId, {
      contactId,
      ...(latest
        ? { latestMessage: { ...latest, text: latest.text.slice(0, 512) } }
        : {}),
      ...(lastInboundAt ? { lastInboundAt } : {}),
      humanTakeover: handoff?.text.includes("advisor") ?? false,
      recentOutboundAt: ordered
        .filter((message) => message.direction === "outbound")
        .slice(-2)
        .map((message) => message.at),
    });
  }
  return summaries;
}

function unique(messages: ConversationMessage[]): ConversationMessage[] {
  const seen = new Set<string>();
  return messages.filter(
    (message) => !seen.has(message.id) && Boolean(seen.add(message.id)),
  );
}
/** Separate from metadata so edits cannot rewrite or discard conversation history. */
export class ConversationHistoryStore {
  private state: HistorySnapshot;
  private listeners = new Set<() => void>();
  private generation = 0;
  private requestSequence = 0;
  private summarySequence = new Map<string, number>();
  private mutationSequence = new Map<string, number>();
  private appendSequences = new Map<string, number>();
  private activePages = new Map<string, Promise<void>>();
  private pageMessageIds = new Map<string, Set<string>>();
  private activeAppends = new Map<string, Promise<void>>();
  private contactAppendTails = new Map<string, Promise<void>>();
  private pendingAppendCounts = new Map<string, number>();
  private pendingDrafts = new Map<string, ConversationMessage[]>();
  constructor(
    private token: string,
    summaries: MessageSummary[] = [],
    private readonly transport: ConversationTransport = conversationTransport,
    private readonly onUnauthorized?: (error: WorkspaceRequestError) => void,
  ) {
    this.state = {
      conversations: new Map(),
      summaries: new Map(
        summaries.map((summary) => [summary.contactId, summary]),
      ),
    };
  }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private emit() {
    this.listeners.forEach((listener) => listener());
  }
  private conversation(contactId: string) {
    return this.state.conversations.get(contactId) ?? EMPTY_CONVERSATION;
  }
  private publish(
    contactId: string,
    patch: Partial<ConversationState>,
    summary?: MessageSummary,
  ) {
    this.state = {
      conversations: new Map(this.state.conversations).set(contactId, {
        ...this.conversation(contactId),
        ...patch,
      }),
      summaries: summary
        ? new Map(this.state.summaries).set(contactId, summary)
        : this.state.summaries,
    };
    this.emit();
  }
  reset = (token = "", summaries: MessageSummary[] = []) => {
    this.generation += 1;
    this.token = token;
    this.state = {
      ...emptySnapshot(),
      summaries: new Map(
        summaries.map((summary) => [summary.contactId, summary]),
      ),
    };
    this.activePages.clear();
    this.pageMessageIds.clear();
    this.activeAppends.clear();
    this.contactAppendTails.clear();
    this.pendingAppendCounts.clear();
    this.pendingDrafts.clear();
    this.summarySequence.clear();
    this.mutationSequence.clear();
    this.appendSequences.clear();
    this.emit();
  };
  revokeAccess = (
    error = "Your access token has expired. Reconnect before retrying this draft.",
  ) => {
    const pending = new Map(this.pendingDrafts);
    const pendingContexts = new Map(
      [...this.state.conversations].map(([contactId, conversation]) => [
        contactId,
        {
          pendingLeadId: conversation.pendingLeadId,
          pendingDeliveryStatus: conversation.pendingDeliveryStatus,
        },
      ]),
    );
    this.reset();
    this.pendingDrafts = pending;
    for (const [contactId, messages] of pending) {
      this.publish(contactId, {
        pendingMessage: messages[0],
        ...pendingContexts.get(contactId),
        error,
      });
    }
  };
  private fail(
    contactId: string,
    error: unknown,
    patch: Partial<ConversationState>,
  ) {
    const message =
      error instanceof Error
        ? error.message
        : "The conversation request failed. Please retry.";
    if (error instanceof WorkspaceRequestError && error.status === 401) {
      this.revokeAccess(error.message);
      this.onUnauthorized?.(error);
      return;
    }
    this.publish(contactId, { ...patch, error: message });
    if (error instanceof OutboundDeliveryError)
      this.publish(contactId, { pendingDeliveryStatus: error.deliveryStatus });
  }
  ensure = async (contactId: string) => {
    if (contactId && !this.conversation(contactId).loaded)
      await this.fetchPage(contactId, false);
  };
  refresh = async (contactId: string) => this.fetchPage(contactId, false);
  /** Update an open conversation without discarding its older contiguous pages. */
  sync = async (contactId: string) => this.fetchPage(contactId, false, true);
  loadOlder = async (contactId: string) => {
    if (this.conversation(contactId).nextCursor)
      await this.fetchPage(contactId, true);
  };
  discardCancelled = (contactId: string) => {
    const conversation = this.conversation(contactId);
    if (
      conversation.sending ||
      conversation.pendingDeliveryStatus !== "CANCELLED"
    )
      return;
    this.pendingDrafts.delete(contactId);
    this.publish(contactId, {
      pendingMessage: undefined,
      pendingLeadId: undefined,
      pendingDeliveryStatus: undefined,
      error: "",
    });
  };
  private async fetchPage(
    contactId: string,
    older: boolean,
    background = false,
  ) {
    if (!this.token || !contactId) return;
    const active = this.activePages.get(contactId);
    if (active) {
      if (background) return;
      // A periodic sync must not swallow an explicit refresh/older-page click.
      const generation = this.generation;
      await active;
      if (generation === this.generation)
        await this.fetchPage(contactId, older, background);
      return;
    }
    const request = this.fetchPageRequest(contactId, older, background);
    this.activePages.set(contactId, request);
    try {
      await request;
    } finally {
      if (this.activePages.get(contactId) === request)
        this.activePages.delete(contactId);
    }
  }
  private async fetchPageRequest(
    contactId: string,
    older: boolean,
    background: boolean,
  ) {
    const generation = this.generation;
    const request = ++this.requestSequence;
    const mutation = this.mutationSequence.get(contactId) ?? 0;
    const previous = this.conversation(contactId);
    if (older && !previous.nextCursor) return;
    const silent = background && previous.loaded;
    const cursor = older ? (previous.nextCursor ?? undefined) : undefined;
    if (!silent) this.publish(contactId, { loading: true, error: "" });
    try {
      const page = await this.transport.page(this.token, contactId, cursor);
      if (generation !== this.generation) return;
      const current = this.conversation(contactId);
      const protectedIds = new Set(
        current.messages
          .filter(
            (message) => (this.appendSequences.get(message.id) ?? 0) > mutation,
          )
          .map((message) => message.id),
      );
      // Only overlap with a previously fetched page proves continuity. A local
      // append might sit beyond a gap of unseen incoming messages.
      const knownPageIds = this.pageMessageIds.get(contactId) ?? new Set();
      const overlap = background
        ? page.messages.find((message) => knownPageIds.has(message.id))
        : undefined;
      const prefix = overlap
        ? current.messages.slice(
            0,
            current.messages.findIndex((message) => message.id === overlap.id),
          )
        : [];
      const messages = older
        ? unique([...page.messages, ...current.messages])
        : unique([
            ...prefix,
            ...page.messages,
            ...current.messages.filter((message) =>
              protectedIds.has(message.id),
            ),
          ]);
      this.pageMessageIds.set(
        contactId,
        new Set([
          ...(older || prefix.length > 0 ? knownPageIds : []),
          ...page.messages.map((message) => message.id),
        ]),
      );
      const freshSummary =
        mutation === (this.mutationSequence.get(contactId) ?? 0) &&
        request >= (this.summarySequence.get(contactId) ?? 0);
      if (freshSummary) this.summarySequence.set(contactId, request);
      this.publish(
        contactId,
        {
          messages,
          loading: false,
          loaded: true,
          nextCursor: prefix.length > 0 ? current.nextCursor : page.nextCursor,
          ...(!current.pendingMessage ? { error: "" } : {}),
        },
        freshSummary ? page.summary : undefined,
      );
    } catch (error) {
      if (generation === this.generation)
        this.fail(contactId, error, { loading: false });
    }
  }
  append = (message: ConversationMessage, leadId?: string): Promise<void> => {
    const existing = this.activeAppends.get(message.id);
    if (existing) return existing;
    if (!this.token)
      return Promise.reject(
        new WorkspaceRequestError(
          401,
          "Connect the workspace before saving a message.",
        ),
      );
    const generation = this.generation;
    const preceding =
      this.contactAppendTails.get(message.contactId) ?? Promise.resolve();
    this.pendingAppendCounts.set(
      message.contactId,
      (this.pendingAppendCounts.get(message.contactId) ?? 0) + 1,
    );
    const drafts = this.pendingDrafts.get(message.contactId) ?? [];
    if (!drafts.some((draft) => draft.id === message.id)) {
      this.pendingDrafts.set(message.contactId, [...drafts, message]);
    }
    this.publish(message.contactId, {
      sending: true,
      error: "",
      pendingMessage: this.pendingDrafts.get(message.contactId)?.[0],
      ...(leadId ? { pendingLeadId: leadId } : {}),
    });
    const operation = preceding
      .catch(() => undefined)
      .then(() => {
        if (generation !== this.generation)
          throw new WorkspaceRequestError(
            401,
            "The workspace connection changed before this message was confirmed. Your draft is still available.",
          );
        return this.appendMessage(message, leadId);
      });
    this.activeAppends.set(message.id, operation);
    this.contactAppendTails.set(message.contactId, operation);
    void operation
      .finally(() => {
        if (this.activeAppends.get(message.id) === operation)
          this.activeAppends.delete(message.id);
        if (this.contactAppendTails.get(message.contactId) === operation)
          this.contactAppendTails.delete(message.contactId);
        if (generation !== this.generation) return;
        const remaining = Math.max(
          0,
          (this.pendingAppendCounts.get(message.contactId) ?? 1) - 1,
        );
        this.pendingAppendCounts.set(message.contactId, remaining);
        this.publish(message.contactId, { sending: remaining > 0 });
      })
      .catch(() => undefined);
    return operation;
  };
  private async appendMessage(message: ConversationMessage, leadId?: string) {
    if (!this.token)
      throw new WorkspaceRequestError(
        401,
        "Connect the workspace before saving a message.",
      );
    const generation = this.generation;
    try {
      const result = await this.transport.append(this.token, message, leadId);
      if (generation !== this.generation)
        throw new WorkspaceRequestError(
          401,
          "The workspace connection changed before this message was confirmed. Your draft is still available.",
        );
      const mutation = (this.mutationSequence.get(message.contactId) ?? 0) + 1;
      this.mutationSequence.set(message.contactId, mutation);
      this.appendSequences.set(result.message.id, mutation);
      const pending = (this.pendingDrafts.get(message.contactId) ?? []).filter(
        (draft) => draft.id !== message.id,
      );
      if (pending.length) this.pendingDrafts.set(message.contactId, pending);
      else this.pendingDrafts.delete(message.contactId);
      this.publish(
        message.contactId,
        {
          messages: unique([
            ...this.conversation(message.contactId).messages,
            result.message,
          ]),
          pendingMessage: pending[0],
          pendingLeadId: pending.length
            ? this.conversation(message.contactId).pendingLeadId
            : undefined,
          pendingDeliveryStatus: undefined,
        },
        result.summary,
      );
    } catch (error) {
      if (generation === this.generation)
        this.fail(message.contactId, error, {});
      throw error;
    }
  }
}
