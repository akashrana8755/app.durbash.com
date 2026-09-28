import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ConversationMessage,
  LoanData,
  WorkspacePageProps,
} from "./types";
import {
  ConversationHistoryStore,
  EMPTY_CONVERSATION,
  summarizeMessages,
  type HistorySnapshot,
  type MessageSummary,
} from "./conversation-history-store";
import type { WorkspaceRequestError } from "./workspace-store";
import { watchConversationHistory } from "./conversation-history-watcher";
export type { MessageSummary } from "./conversation-history-store";

interface HistoryContextValue {
  mode: "demo" | "server";
  snapshot: HistorySnapshot;
  ensure: (contactId: string) => Promise<void>;
  refresh: (contactId: string) => Promise<void>;
  sync: (contactId: string) => Promise<void>;
  loadOlder: (contactId: string) => Promise<void>;
  append: (message: ConversationMessage, leadId?: string) => Promise<void>;
  discardCancelled: (contactId: string) => void;
}
const HistoryContext = createContext<HistoryContextValue | null>(null);
const noop = async () => undefined;

export function ServerHistoryProvider({
  token,
  summaries,
  onUnauthorized,
  onPendingChange,
  children,
}: {
  token: string;
  summaries: MessageSummary[];
  onUnauthorized: (error: WorkspaceRequestError) => void;
  onPendingChange?: (pending: boolean) => void;
  children: ReactNode;
}) {
  // A workspace load/import remounts this provider. Metadata save responses never seed it again.
  const [store] = useState(
    () =>
      new ConversationHistoryStore(token, summaries, undefined, onUnauthorized),
  );
  const previousToken = useRef(token);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    if (previousToken.current !== token) {
      previousToken.current = token;
      if (token) store.reset(token);
      else store.revokeAccess();
    }
  }, [store, token]);
  const hasPending = [...snapshot.conversations.values()].some(
    (conversation) =>
      Boolean(conversation.pendingMessage) || conversation.sending,
  );
  useEffect(() => {
    onPendingChange?.(hasPending);
  }, [hasPending, onPendingChange]);
  useEffect(() => {
    if (!hasPending) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasPending]);
  const lifetime = useRef(0);
  useEffect(() => {
    const mounted = ++lifetime.current;
    return () => {
      queueMicrotask(() => {
        if (lifetime.current === mounted) store.reset();
      });
    };
  }, [store]);
  const value = useMemo<HistoryContextValue>(
    () => ({
      mode: "server",
      snapshot,
      ensure: store.ensure,
      refresh: store.refresh,
      sync: store.sync,
      loadOlder: store.loadOlder,
      append: store.append,
      discardCancelled: store.discardCancelled,
    }),
    [snapshot, store],
  );
  return (
    <HistoryContext.Provider value={value}>{children}</HistoryContext.Provider>
  );
}

export function DemoHistoryProvider({
  data,
  onChange,
  children,
}: {
  data: LoanData;
  onChange: WorkspacePageProps["onChange"];
  children: ReactNode;
}) {
  const snapshot = useMemo<HistorySnapshot>(() => {
    const conversations = new Map<string, typeof EMPTY_CONVERSATION>();
    for (const message of data.messages) {
      const current = conversations.get(message.contactId) ?? {
        ...EMPTY_CONVERSATION,
        loaded: true,
      };
      conversations.set(message.contactId, {
        ...current,
        messages: [...current.messages, message],
      });
    }
    for (const [contactId, conversation] of conversations)
      conversations.set(contactId, {
        ...conversation,
        messages: [...conversation.messages].sort(
          (a, b) => Date.parse(a.at) - Date.parse(b.at),
        ),
      });
    return { conversations, summaries: summarizeMessages(data.messages) };
  }, [data.messages]);
  const value = useMemo<HistoryContextValue>(
    () => ({
      mode: "demo",
      discardCancelled: () => undefined,
      snapshot,
      ensure: noop,
      refresh: noop,
      sync: noop,
      loadOlder: noop,
      append: async (message) => {
        onChange((current) =>
          current.messages.some((item) => item.id === message.id)
            ? current
            : { ...current, messages: [...current.messages, message] },
        );
      },
    }),
    [snapshot, onChange],
  );
  return (
    <HistoryContext.Provider value={value}>{children}</HistoryContext.Provider>
  );
}
function useHistoryContext() {
  const context = useContext(HistoryContext);
  if (!context)
    throw new Error(
      "Conversation history must be used within a workspace provider.",
    );
  return context;
}
export function useHistoryMode() {
  return useHistoryContext().mode;
}
export function useMessageSummaries() {
  return useHistoryContext().snapshot.summaries;
}
export function useConversationHistory(contactId: string) {
  const context = useHistoryContext();
  useEffect(() => {
    if (!contactId || context.mode !== "server") return;
    return watchConversationHistory({
      refresh: () => context.sync(contactId),
      isVisible: () => document.visibilityState !== "hidden",
      subscribe: (refresh) => {
        window.addEventListener("focus", refresh);
        document.addEventListener("visibilitychange", refresh);
        return () => {
          window.removeEventListener("focus", refresh);
          document.removeEventListener("visibilitychange", refresh);
        };
      },
    });
  }, [contactId, context.mode, context.sync]);
  const conversation =
    context.snapshot.conversations.get(contactId) ?? EMPTY_CONVERSATION;
  const summary = context.snapshot.summaries.get(contactId) ?? {
    contactId,
    humanTakeover: false,
    recentOutboundAt: [],
  };
  return {
    messages: conversation.messages,
    summary,
    loading: conversation.loading,
    loaded: conversation.loaded,
    error: conversation.error,
    hasMore: conversation.nextCursor !== null,
    sending: conversation.sending,
    pendingMessage: conversation.pendingMessage,
    pendingLeadId: conversation.pendingLeadId,
    pendingDeliveryStatus: conversation.pendingDeliveryStatus,
    discardCancelled: () => context.discardCancelled(contactId),
    loadOlder: () => context.loadOlder(contactId),
    refresh: () => context.refresh(contactId),
    append: (message: ConversationMessage, leadId?: string) => {
      if (message.contactId !== contactId)
        return Promise.reject(
          new Error("The message belongs to another customer."),
        );
      return context.append(message, leadId);
    },
  };
}
