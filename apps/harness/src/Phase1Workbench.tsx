import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ApiError,
  acceptConversationMessage,
  getAgentRun,
  getAgentRunTrace,
  listContacts,
  listConversationMessages,
  listConversations,
  type AcceptMessageResponse,
  type AgentRunResponse,
  type AgentRunStatus,
  type AgentRunTraceResponse,
  type ContactSummary,
  type ConversationMessage,
  type ConversationSummary,
} from "./api";

type ResourceKind = "idle" | "loading" | "ok" | "error";

interface AcceptedRun {
  admission: AcceptMessageResponse;
  clientMessageId: string;
  conversationId: string;
  idempotencyKey: string;
}

const terminalStatuses = new Set<AgentRunStatus>([
  "COMPLETED",
  "FAILED",
  "LIMIT_REACHED",
  "ESCALATED",
  "CANCELLED",
]);

const unsuccessfulStatuses = new Set<AgentRunStatus>([
  "FAILED",
  "LIMIT_REACHED",
  "ESCALATED",
  "CANCELLED",
]);

function errorDetail(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.payload === null || error.payload === undefined) {
      return error.message;
    }
    const payload =
      typeof error.payload === "string"
        ? error.payload
        : JSON.stringify(error.payload, null, 2);
    return `${error.message}\n${payload}`;
  }
  if (error instanceof Error) return error.message;
  return "Unexpected request failure";
}

function displayValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (value === undefined) return "—";
  return JSON.stringify(value);
}

function shortId(value: string): string {
  return value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

function displayTime(value: string): string {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.valueOf())
    ? value
    : timestamp.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
}

function newNonce(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function ContactDetail({ contact }: { contact: ContactSummary | undefined }) {
  if (!contact) {
    return (
      <div className="phase1-empty">
        Select a contact to inspect CRM context.
      </div>
    );
  }

  return (
    <div className="contact-detail">
      <div className="contact-detail__heading">
        <div>
          <p className="eyebrow">CRM context</p>
          <h3>{contact.displayName}</h3>
        </div>
        <span
          className={`record-state record-state--${contact.status.toLowerCase()}`}
        >
          {contact.status}
        </span>
      </div>
      <dl className="contact-fields">
        {contact.fields.map((field) => (
          <div key={field.key}>
            <dt>{field.key}</dt>
            <dd>{displayValue(field.value)}</dd>
            <span>
              {field.classification.toLowerCase()} ·{" "}
              {Math.round(field.confidence * 100)}%
            </span>
          </div>
        ))}
        {contact.fields.length === 0 ? (
          <div>
            <dt>Fields</dt>
            <dd>No CRM fields recorded.</dd>
          </div>
        ) : null}
      </dl>
      {contact.opportunity ? (
        <p className="opportunity-note">
          Opportunity stage <strong>{contact.opportunity.stageCode}</strong> · v
          {contact.opportunity.version}
        </p>
      ) : (
        <p className="opportunity-note">No linked opportunity.</p>
      )}
    </div>
  );
}

function MessageBubble({ message }: { message: ConversationMessage }) {
  const side = message.direction === "INBOUND" ? "inbound" : "outbound";
  return (
    <li className={`message message--${side}`}>
      <div className="message__meta">
        <span>#{message.sequence}</span>
        <span>{message.authorType}</span>
        <time dateTime={message.createdAt}>
          {displayTime(message.createdAt)}
        </time>
      </div>
      <p>{message.text}</p>
      {message.agentRunId ? (
        <code title={message.agentRunId}>
          run {shortId(message.agentRunId)}
        </code>
      ) : null}
    </li>
  );
}

function TraceSummary({ trace }: { trace: AgentRunTraceResponse }) {
  const attempts = trace.toolExecutionEvents.filter(
    (event) => event["event_type"] === "ATTEMPT",
  ).length;
  const replays = trace.toolExecutions.reduce((total, execution) => {
    const replayCount = execution["replay_count"];
    return (
      total +
      (typeof replayCount === "number" && Number.isSafeInteger(replayCount)
        ? replayCount
        : 0)
    );
  }, 0);
  const counts = [
    ["Events", trace.events.length],
    ["Context builds", trace.contextBuilds.length],
    ["Context items", trace.contextItems.length],
    ["Models", trace.modelInvocations.length],
    ["Tools", trace.toolExecutions.length],
    ["Tool events", trace.toolExecutionEvents.length],
    ["Attempts", attempts],
    ["Replays", replays],
    ["CRM changes", trace.crmChanges.length],
    ["CRM candidates", trace.crmFieldCandidates.length],
    ["Retrieval", trace.retrievalRuns.length],
    ["Memory candidates", trace.memoryCandidates.length],
    ["State runs", trace.stateProcessingRuns.length],
  ] as const;

  return (
    <div className="trace-summary">
      {counts.map(([label, count]) => (
        <div key={label}>
          <strong>{count}</strong>
          <span>{label}</span>
        </div>
      ))}
    </div>
  );
}

export function Phase1Workbench({
  refreshKey,
  token,
}: {
  refreshKey: number;
  token: string;
}) {
  const [catalogKind, setCatalogKind] = useState<ResourceKind>("idle");
  const [catalogError, setCatalogError] = useState<string>();
  const [contacts, setContacts] = useState<ContactSummary[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedContactId, setSelectedContactId] = useState("");
  const [selectedConversationId, setSelectedConversationId] = useState("");
  const [messagesKind, setMessagesKind] = useState<ResourceKind>("idle");
  const [messagesError, setMessagesError] = useState<string>();
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [submissionKind, setSubmissionKind] = useState<ResourceKind>("idle");
  const [submissionError, setSubmissionError] = useState<string>();
  const [acceptedRun, setAcceptedRun] = useState<AcceptedRun>();
  const [runKind, setRunKind] = useState<ResourceKind>("idle");
  const [run, setRun] = useState<AgentRunResponse>();
  const [runError, setRunError] = useState<string>();
  const [trace, setTrace] = useState<AgentRunTraceResponse>();
  const [traceError, setTraceError] = useState<string>();
  const [polling, setPolling] = useState(false);

  const contactsById = useMemo(
    () => new Map(contacts.map((contact) => [contact.contactId, contact])),
    [contacts],
  );
  const selectedContact = contactsById.get(selectedContactId);
  const selectedConversation = conversations.find(
    (conversation) => conversation.conversationId === selectedConversationId,
  );

  useEffect(() => {
    setAcceptedRun(undefined);
    setRun(undefined);
    setTrace(undefined);
    setSubmissionKind("idle");
    setSubmissionError(undefined);
    setRunError(undefined);
    setTraceError(undefined);
    setPolling(false);
  }, [token]);

  useEffect(() => {
    if (!token) {
      setCatalogKind("idle");
      setCatalogError(undefined);
      setContacts([]);
      setConversations([]);
      setSelectedContactId("");
      setSelectedConversationId("");
      setAcceptedRun(undefined);
      setRun(undefined);
      setTrace(undefined);
      return;
    }

    const controller = new AbortController();
    setCatalogKind("loading");
    setCatalogError(undefined);

    void Promise.all([
      listContacts(token, controller.signal),
      listConversations(token, controller.signal),
    ])
      .then(([contactResponse, conversationResponse]) => {
        if (controller.signal.aborted) return;
        const nextContacts = contactResponse.data.contacts;
        const nextConversations = conversationResponse.data.conversations;
        setContacts(nextContacts);
        setConversations(nextConversations);
        setSelectedConversationId((current) =>
          nextConversations.some(
            (conversation) => conversation.conversationId === current,
          )
            ? current
            : (nextConversations[0]?.conversationId ?? ""),
        );
        setSelectedContactId((current) =>
          nextContacts.some((contact) => contact.contactId === current)
            ? current
            : (nextConversations[0]?.contactId ??
              nextContacts[0]?.contactId ??
              ""),
        );
        setCatalogKind("ok");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setCatalogKind("error");
        setCatalogError(errorDetail(error));
      });

    return () => controller.abort();
  }, [refreshKey, token]);

  useEffect(() => {
    if (!token || !selectedConversationId) {
      setMessages([]);
      setMessagesKind("idle");
      setMessagesError(undefined);
      return;
    }

    const controller = new AbortController();
    setMessagesKind("loading");
    setMessagesError(undefined);
    void listConversationMessages(
      token,
      selectedConversationId,
      controller.signal,
    )
      .then((response) => {
        if (controller.signal.aborted) return;
        setMessages(response.data.messages);
        setMessagesKind("ok");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setMessagesKind("error");
        setMessagesError(errorDetail(error));
      });

    return () => controller.abort();
  }, [refreshKey, selectedConversationId, token]);

  useEffect(() => {
    if (!token || !acceptedRun) return;

    const activeRun = acceptedRun;
    const controller = new AbortController();
    let timer: number | undefined;
    let attempts = 0;
    let traceUnavailable = false;
    setRunKind("loading");
    setRunError(undefined);
    setTraceError(undefined);
    setPolling(true);

    async function poll() {
      attempts += 1;
      try {
        const response = await getAgentRun(
          token,
          activeRun.admission.agentRunId,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setRun(response.data);
        setRunKind("ok");

        if (!traceUnavailable) {
          try {
            const traceResponse = await getAgentRunTrace(
              token,
              activeRun.admission.agentRunId,
              controller.signal,
            );
            if (!controller.signal.aborted) setTrace(traceResponse.data);
          } catch (error) {
            if (controller.signal.aborted) return;
            traceUnavailable = true;
            setTraceError(errorDetail(error));
          }
        }

        if (terminalStatuses.has(response.data.status)) {
          setPolling(false);
          if (unsuccessfulStatuses.has(response.data.status)) {
            const suffix = response.data.failureCode
              ? ` (${response.data.failureCode})`
              : "";
            setRunError(`Run ended in ${response.data.status}${suffix}.`);
          }
          if (activeRun.conversationId === selectedConversationId) {
            try {
              const messageResponse = await listConversationMessages(
                token,
                selectedConversationId,
                controller.signal,
              );
              if (!controller.signal.aborted) {
                setMessages(messageResponse.data.messages);
                setMessagesKind("ok");
              }
            } catch (error) {
              if (!controller.signal.aborted) {
                setMessagesKind("error");
                setMessagesError(errorDetail(error));
              }
            }
          }
          return;
        }

        if (attempts >= 75) {
          setPolling(false);
          setRunKind("error");
          setRunError(
            "Polling stopped after 60 seconds. Refresh to inspect the run again.",
          );
          return;
        }
        timer = window.setTimeout(() => void poll(), 800);
      } catch (error) {
        if (controller.signal.aborted) return;
        setPolling(false);
        setRunKind("error");
        setRunError(errorDetail(error));
      }
    }

    void poll();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [acceptedRun, refreshKey, selectedConversationId, token]);

  function selectContact(contactId: string) {
    setSelectedContactId(contactId);
    const contactConversation = conversations.find(
      (conversation) => conversation.contactId === contactId,
    );
    setSelectedConversationId(contactConversation?.conversationId ?? "");
  }

  function selectConversation(conversation: ConversationSummary) {
    setSelectedConversationId(conversation.conversationId);
    setSelectedContactId(conversation.contactId);
  }

  async function submitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!token || !selectedConversationId || !text) return;

    const nonce = newNonce();
    const clientMessageId = `harness-${nonce}`;
    const idempotencyKey = `harness-message-${nonce}`;
    setSubmissionKind("loading");
    setSubmissionError(undefined);
    setAcceptedRun(undefined);
    setRun(undefined);
    setTrace(undefined);
    setRunError(undefined);
    setTraceError(undefined);

    try {
      const response = await acceptConversationMessage(
        token,
        selectedConversationId,
        { clientMessageId, text },
        idempotencyKey,
      );
      setAcceptedRun({
        admission: response.data,
        clientMessageId,
        conversationId: selectedConversationId,
        idempotencyKey,
      });
      setDraft("");
      setSubmissionKind("ok");
      try {
        const messageResponse = await listConversationMessages(
          token,
          selectedConversationId,
        );
        setMessages(messageResponse.data.messages);
        setMessagesKind("ok");
      } catch (error) {
        setMessagesKind("error");
        setMessagesError(errorDetail(error));
      }
    } catch (error) {
      setSubmissionKind("error");
      setSubmissionError(errorDetail(error));
    }
  }

  const statusKind = !token ? "skipped" : catalogKind;
  const statusLabel = !token
    ? "Token required"
    : catalogKind === "loading"
      ? "Loading"
      : catalogKind === "ok"
        ? "Available"
        : catalogKind === "error"
          ? "Unavailable"
          : "Waiting";

  return (
    <section className="section-block" aria-labelledby="phase1-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Phase 1 canonical slice</p>
          <h2 id="phase1-heading">Contact conversation loop</h2>
        </div>
        <div
          className={`status status--${statusKind}`}
          data-testid="phase1-state"
        >
          <span className="status__dot" aria-hidden="true" />
          {statusLabel}
        </div>
      </div>

      {!token ? (
        <div className="phase1-placeholder">
          Choose a developer bearer token above to load tenant-scoped contacts
          and conversations.
        </div>
      ) : null}

      {catalogError ? (
        <pre className="failure-panel" role="alert">
          {catalogError}
        </pre>
      ) : null}

      {token && catalogKind === "ok" ? (
        <div className="phase1-workbench">
          <aside className="record-browser" aria-label="CRM records">
            <div className="record-browser__section">
              <div className="record-browser__heading">
                <h3>Contacts</h3>
                <span>{contacts.length}</span>
              </div>
              <div className="record-list">
                {contacts.map((contact) => (
                  <button
                    className={
                      contact.contactId === selectedContactId
                        ? "record-button record-button--selected"
                        : "record-button"
                    }
                    key={contact.contactId}
                    onClick={() => selectContact(contact.contactId)}
                    type="button"
                  >
                    <strong>{contact.displayName}</strong>
                    <span>
                      {contact.opportunity?.stageCode ?? "No opportunity"} · v
                      {contact.version}
                    </span>
                  </button>
                ))}
                {contacts.length === 0 ? (
                  <p className="record-list__empty">No contacts found.</p>
                ) : null}
              </div>
            </div>

            <div className="record-browser__section">
              <div className="record-browser__heading">
                <h3>Conversations</h3>
                <span>{conversations.length}</span>
              </div>
              <div className="record-list">
                {conversations.map((conversation) => (
                  <button
                    className={
                      conversation.conversationId === selectedConversationId
                        ? "record-button record-button--selected"
                        : "record-button"
                    }
                    key={conversation.conversationId}
                    onClick={() => selectConversation(conversation)}
                    type="button"
                  >
                    <strong>
                      {contactsById.get(conversation.contactId)?.displayName ??
                        shortId(conversation.contactId)}
                    </strong>
                    <span>
                      {conversation.status} · {conversation.owner}
                    </span>
                  </button>
                ))}
                {conversations.length === 0 ? (
                  <p className="record-list__empty">No conversations found.</p>
                ) : null}
              </div>
            </div>
          </aside>

          <div className="conversation-workspace">
            <ContactDetail contact={selectedContact} />

            <div className="conversation-panel">
              <div className="conversation-panel__heading">
                <div>
                  <p className="eyebrow">Local channel</p>
                  <h3>
                    {selectedConversation
                      ? `Conversation with ${
                          contactsById.get(selectedConversation.contactId)
                            ?.displayName ?? "contact"
                        }`
                      : "No conversation selected"}
                  </h3>
                </div>
                {selectedConversation ? (
                  <code title={selectedConversation.conversationId}>
                    {shortId(selectedConversation.conversationId)}
                  </code>
                ) : null}
              </div>

              <div
                className="message-stream"
                aria-busy={messagesKind === "loading"}
                aria-live="polite"
              >
                {messagesKind === "loading" ? (
                  <p className="phase1-empty">Loading messages…</p>
                ) : null}
                {messagesKind === "error" ? (
                  <pre className="failure-panel" role="alert">
                    {messagesError}
                  </pre>
                ) : null}
                {messagesKind === "ok" && messages.length === 0 ? (
                  <p className="phase1-empty">
                    No messages yet. Submit the first local message below.
                  </p>
                ) : null}
                {messages.length > 0 ? (
                  <ol className="message-list">
                    {messages.map((message) => (
                      <MessageBubble
                        key={message.messageId}
                        message={message}
                      />
                    ))}
                  </ol>
                ) : null}
              </div>

              <form
                className="message-composer"
                onSubmit={(event) => void submitMessage(event)}
              >
                <label htmlFor="phase1-message">Message to the agent</label>
                <textarea
                  id="phase1-message"
                  maxLength={8192}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="Ask about a property, update a CRM field, or check viewing availability…"
                  rows={3}
                  value={draft}
                />
                <div className="message-composer__actions">
                  <p>
                    Admission is replay-safe: one client ID and idempotency key
                    are generated per submission.
                  </p>
                  <button
                    className="button"
                    disabled={
                      submissionKind === "loading" ||
                      !selectedConversationId ||
                      draft.trim().length === 0
                    }
                    type="submit"
                  >
                    {submissionKind === "loading"
                      ? "Submitting…"
                      : "Send message"}
                  </button>
                </div>
              </form>

              {submissionError ? (
                <pre className="failure-panel" role="alert">
                  {submissionError}
                </pre>
              ) : null}
            </div>

            {acceptedRun ? (
              <div className="run-panel" aria-live="polite">
                <div className="run-panel__heading">
                  <div>
                    <p className="eyebrow">Accepted agent run</p>
                    <h3 title={acceptedRun.admission.agentRunId}>
                      {shortId(acceptedRun.admission.agentRunId)}
                    </h3>
                  </div>
                  <span
                    className={`run-status run-status--${(
                      run?.status ?? acceptedRun.admission.status
                    ).toLowerCase()}`}
                    data-testid="run-status"
                  >
                    {run?.status ?? acceptedRun.admission.status}
                    {polling ? " · polling" : ""}
                  </span>
                </div>

                <div className="run-identifiers" data-testid="accepted-run">
                  <div>
                    <span>Message</span>
                    <code title={acceptedRun.admission.messageId}>
                      {shortId(acceptedRun.admission.messageId)}
                    </code>
                  </div>
                  <div>
                    <span>Idempotency key</span>
                    <code title={acceptedRun.idempotencyKey}>
                      {shortId(acceptedRun.idempotencyKey)}
                    </code>
                  </div>
                  <div>
                    <span>Admission</span>
                    <strong>
                      {acceptedRun.admission.replayed ? "Replay" : "New"}
                    </strong>
                  </div>
                </div>

                {run ? (
                  <div className="run-metrics">
                    <div>
                      <strong>{run.totalSteps}</strong>
                      <span>Steps</span>
                    </div>
                    <div>
                      <strong>{run.modelCalls}</strong>
                      <span>Model calls</span>
                    </div>
                    <div>
                      <strong>{run.toolCalls}</strong>
                      <span>Tool calls</span>
                    </div>
                    <div>
                      <strong>v{run.version}</strong>
                      <span>Run version</span>
                    </div>
                    <div>
                      <strong>{run.stateProcessingStatus}</strong>
                      <span>State · policy {run.statePolicyVersion}</span>
                    </div>
                  </div>
                ) : runKind === "loading" ? (
                  <p className="phase1-empty">
                    Reading the first run snapshot…
                  </p>
                ) : null}

                {runError ? (
                  <pre className="failure-panel" role="alert">
                    {runError}
                  </pre>
                ) : null}

                {trace ? (
                  <>
                    <TraceSummary trace={trace} />
                    <details className="trace-detail">
                      <summary>Inspect complete trace JSON</summary>
                      <pre className="payload" tabIndex={0}>
                        {JSON.stringify(trace, null, 2)}
                      </pre>
                    </details>
                  </>
                ) : null}

                {traceError ? (
                  <pre className="failure-panel" role="alert">
                    Trace unavailable: {traceError}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
