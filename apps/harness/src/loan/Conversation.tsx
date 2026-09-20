import { useEffect, useRef, useState } from "react";
import {
  formatINR,
  makeId,
  type Contact,
  type LoanApplication,
  type WorkspacePageProps,
} from "./types";
import { Avatar, Badge, EmptyState, Icon, PageHeader } from "./ui";
import { ApplicationFollowUpSummary } from "./FollowUpPreview";
import { ApplicationLifecycle } from "./ApplicationLifecycle";

const indiaTime = (date: string) =>
  new Date(date).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
  });

function ConversationPanel({
  data,
  onChange,
  contact,
  onClose,
  initialApplicationId,
  onNavigate,
}: WorkspacePageProps & {
  contact: Contact;
  onClose?: () => void;
  initialApplicationId?: string;
}) {
  const [drafts, setDrafts] = useState({ reply: "", note: "" });
  const [mode, setMode] = useState<"reply" | "note">("reply");
  const draft = drafts[mode];
  const setDraft = (value: string) =>
    setDrafts((current) => ({ ...current, [mode]: value }));
  const [templateId, setTemplateId] = useState("");
  const [applicationId, setApplicationId] = useState(
    initialApplicationId ?? "",
  );
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(Date.now);
  const bottomRef = useRef<HTMLDivElement>(null);
  const applications = data.applications.filter(
    (app) => app.contactId === contact.id,
  );
  const application =
    applications.find((app) => app.id === applicationId) ?? applications[0];
  const messages = data.messages
    .filter((message) => message.contactId === contact.id)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lastInbound = messages
    .filter((message) => message.direction === "inbound")
    .at(-1);
  const remaining = lastInbound
    ? 24 * 3_600_000 - (now - Date.parse(lastInbound.at))
    : 0;
  const windowOpen = remaining > 0;
  const consentAllowed = contact.consent === "Opted in";
  const handoffNote = messages
    .filter(
      (message) =>
        message.direction === "note" &&
        message.text.startsWith("Conversation assigned to"),
    )
    .at(-1);
  const humanControlled = handoffNote?.text.includes("advisor") ?? false;
  const selectedTemplate = data.templates.find(
    (template) => template.id === templateId && template.status === "Approved",
  );
  const templateText =
    selectedTemplate?.body
      .replaceAll("{{name}}", contact.name.split(" ")[0] ?? contact.name)
      .replaceAll(
        "{{loan_type}}",
        application?.product.toLowerCase() ?? "loan",
      ) ?? "";
  const needsTemplate = mode === "reply" && !windowOpen;

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "nearest" });
  }, [messages.length]);

  function updateApplication(patch: Partial<LoanApplication>) {
    if (!application) return;
    onChange((current) => ({
      ...current,
      applications: current.applications.map((app) =>
        app.id === application.id
          ? {
              ...app,
              ...patch,
              ...(patch.stage && patch.stage !== app.stage
                ? { stageEnteredAt: new Date().toISOString() }
                : {}),
            }
          : app,
      ),
    }));
  }
  function append(
    text: string,
    direction: "note" | "outbound",
    usedTemplate?: string,
  ) {
    onChange((current) => ({
      ...current,
      messages: [
        ...current.messages,
        {
          id: makeId(),
          contactId: contact.id,
          text,
          direction,
          sender: contact.owner || "Agency advisor",
          at: new Date().toISOString(),
          ...(usedTemplate ? { templateId: usedTemplate } : {}),
        },
      ],
    }));
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    const currentTime = Date.now();
    const replyAllowedNow =
      lastInbound && currentTime - Date.parse(lastInbound.at) < 24 * 3_600_000;
    if (mode === "reply" && !replyAllowedNow && windowOpen) {
      setNow(currentTime);
      setNotice(
        "The reply window has closed. Choose an approved template to continue.",
      );
      return;
    }
    const text = needsTemplate ? templateText : draft.trim();
    if (!text || (mode === "reply" && !consentAllowed)) return;
    append(
      text,
      mode === "note" ? "note" : "outbound",
      needsTemplate ? templateId : undefined,
    );
    setDraft("");
    setTemplateId("");
    setNotice(
      mode === "note"
        ? "Internal note saved."
        : "Demo reply saved in this browser. No WhatsApp message sent.",
    );
  }
  return (
    <div className="ln-conversation">
      <header className="ln-conversation-header">
        <div className="ln-person">
          <Avatar name={contact.name} />
          <div>
            <h2>{contact.name}</h2>
            <p>
              {contact.phone} <span>·</span> {contact.city}
            </p>
          </div>
        </div>
        <div className="ln-conversation-actions">
          <Badge tone="green">
            <Icon name="messages" size={13} /> WhatsApp
          </Badge>
          {onClose && (
            <button
              className="ln-icon-button"
              onClick={onClose}
              aria-label="Close conversation"
            >
              <Icon name="x" size={20} />
            </button>
          )}
        </div>
      </header>
      <div className="ln-conversation-layout">
        <section className="ln-chat-column" aria-label="Conversation">
          <div className="ln-chat-status">
            <span className={windowOpen ? "ln-text-green" : "ln-muted"}>
              <Icon name="clock" size={14} />{" "}
              {windowOpen
                ? `Reply window · ${Math.ceil(remaining / 3_600_000)}h remaining`
                : "Reply window closed · template required"}
            </span>
            <button
              className="ln-button-ghost"
              onClick={() =>
                append(
                  `Conversation assigned to ${humanControlled ? "AI assistant for follow-ups" : "advisor " + contact.owner}.`,
                  "note",
                )
              }
            >
              {humanControlled ? "Return to AI" : "Take over"}
              <Icon name="arrow-right" size={14} />
            </button>
          </div>
          <div className="ln-chat-messages" aria-label="Messages">
            <div className="ln-chat-date">
              Sample conversation · All times IST
            </div>
            {messages.length === 0 && (
              <EmptyState
                title="Start a conversation"
                description="Choose an approved template to preview the first message."
              />
            )}
            {messages.map((message) =>
              message.direction === "note" ? (
                <div className="ln-chat-note" key={message.id}>
                  <Icon name="note" size={13} />
                  <span>
                    <strong>{message.sender}</strong> · {message.text}
                    <small>{indiaTime(message.at)}</small>
                  </span>
                </div>
              ) : (
                <article
                  key={message.id}
                  className={`ln-message ln-message-${message.direction}`}
                >
                  <span className="ln-message-sender">
                    {message.direction === "inbound"
                      ? contact.name.split(" ")[0]
                      : message.sender}
                  </span>
                  <p>{message.text}</p>
                  <footer>
                    {message.templateId && <span>Template</span>}
                    <time dateTime={message.at}>{indiaTime(message.at)}</time>
                    <span>
                      {message.direction === "outbound" ? "Demo" : ""}
                    </span>
                  </footer>
                </article>
              ),
            )}
            <div ref={bottomRef} />
          </div>
          <form className="ln-composer" onSubmit={submit}>
            <div className="ln-composer-tabs">
              <button
                type="button"
                className={mode === "reply" ? "is-active" : ""}
                onClick={() => {
                  setMode("reply");
                  setNotice("");
                }}
              >
                Reply
              </button>
              <button
                type="button"
                className={mode === "note" ? "is-active" : ""}
                onClick={() => {
                  setMode("note");
                  setNotice("");
                }}
              >
                <Icon name="note" size={14} />
                Internal note
              </button>
              <span>
                Visible to {mode === "note" ? "your team" : "customer"}
              </span>
            </div>
            {mode === "reply" && !consentAllowed ? (
              <p className="ln-inline-alert">
                {contact.consent === "Opted out"
                  ? "This customer opted out. Outbound messaging is disabled."
                  : "Consent is unknown. Record the customer's permission in CRM before messaging."}
              </p>
            ) : needsTemplate ? (
              <>
                <label className="ln-field">
                  Approved template
                  <select
                    value={templateId}
                    onChange={(event) => setTemplateId(event.target.value)}
                  >
                    <option value="">Select a template</option>
                    {data.templates
                      .filter((template) => template.status === "Approved")
                      .map((template) => (
                        <option key={template.id} value={template.id}>
                          {template.name} · {template.language}
                        </option>
                      ))}
                  </select>
                </label>
                {templateText && (
                  <p className="ln-template-preview">{templateText}</p>
                )}
              </>
            ) : (
              <textarea
                aria-label={mode === "note" ? "Internal note" : "Message"}
                placeholder={
                  mode === "note"
                    ? "Add context for your team…"
                    : "Write a reply…"
                }
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={3}
                maxLength={4000}
              />
            )}
            <div className="ln-composer-footer">
              <span>
                <Icon name="shield" size={13} /> Demo · messages stay in this
                browser
              </span>
              <button
                className="ln-button"
                disabled={
                  (mode === "reply" && !consentAllowed) ||
                  !(needsTemplate ? templateText : draft.trim())
                }
              >
                <Icon name={mode === "note" ? "note" : "send"} size={15} />
                {mode === "note" ? "Save note" : "Save demo reply"}
              </button>
            </div>
            <p className="ln-sr-only" role="status">
              {notice}
            </p>
          </form>
        </section>
        <aside className="ln-customer-context">
          <h3>Customer details</h3>
          <div className="ln-context-section">
            <label className="ln-field">
              Assigned advisor
              <select
                aria-label="Assigned advisor"
                value={contact.owner}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    contacts: current.contacts.map((item) =>
                      item.id === contact.id
                        ? { ...item, owner: event.target.value }
                        : item,
                    ),
                  }))
                }
              >
                {[
                  ...new Set([
                    contact.owner,
                    "Neha Sharma",
                    "Arjun Mehta",
                    "Kavya Patel",
                  ]),
                ].map((owner) => (
                  <option key={owner}>{owner}</option>
                ))}
              </select>
            </label>
            <div className="ln-context-line">
              <span>Consent</span>
              <Badge tone={consentAllowed ? "green" : "neutral"}>
                {contact.consent}
              </Badge>
            </div>
            <div className="ln-context-line">
              <span>Language</span>
              <strong>{contact.language}</strong>
            </div>
          </div>
          <div className="ln-context-section">
            <h3>
              Loan applications{" "}
              <span className="ln-count">{applications.length}</span>
            </h3>
            {application ? (
              <>
                <label className="ln-field">
                  <span className="ln-sr-only">Active application</span>
                  <select
                    aria-label="Active application"
                    value={application.id}
                    onChange={(event) => setApplicationId(event.target.value)}
                  >
                    {applications.map((app) => (
                      <option key={app.id} value={app.id}>
                        {app.product} · {app.id.replace("application-", "#")}
                      </option>
                    ))}
                  </select>
                </label>
                <strong className="ln-loan-amount">
                  {application.amount > 0
                    ? formatINR(application.amount)
                    : "Not provided"}
                </strong>
                <p className="ln-muted">Requested amount</p>
                <ApplicationLifecycle
                  key={application.id}
                  data={data}
                  application={application}
                  onChange={onChange}
                />
              </>
            ) : (
              <p className="ln-muted">No loan application yet.</p>
            )}
          </div>
          {application && (
            <div className="ln-context-section">
              <h3>Document checklist</h3>
              <p className="ln-muted">Private applicant files · status only</p>
              {application.documents.map((document, i) => (
                <label className="ln-checklist-item" key={document.name}>
                  <input
                    type="checkbox"
                    checked={document.received}
                    onChange={() =>
                      updateApplication({
                        documents: application.documents.map((item, index) =>
                          index === i
                            ? {
                                ...item,
                                received: !item.received,
                                ...(!item.received ? {} : { verified: false }),
                              }
                            : item,
                        ),
                      })
                    }
                  />
                  <span>{document.name}</span>
                </label>
              ))}
              <p className="ln-help-text">
                Demo checklist. Use a secure applicant portal for actual files.
              </p>
            </div>
          )}
          {application && (
            <ApplicationFollowUpSummary
              data={data}
              application={application}
              humanTakeover={humanControlled}
              onManage={() => onNavigate("Funnels")}
            />
          )}
          <div className="ln-context-section">
            <h3>Next actions</h3>
            {data.tasks
              .filter(
                (task) => task.contactId === contact.id && !task.completed,
              )
              .map((task) => (
                <div className="ln-context-task" key={task.id}>
                  <Icon name="clock" size={15} />
                  <span>
                    {task.title}
                    <small>
                      {new Date(task.due).toLocaleString("en-IN", {
                        timeZone: "Asia/Kolkata",
                        day: "numeric",
                        month: "short",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}{" "}
                      IST
                    </small>
                  </span>
                </div>
              ))}
            {!data.tasks.some(
              (task) => task.contactId === contact.id && !task.completed,
            ) && <p className="ln-muted">No open tasks.</p>}
          </div>
        </aside>
      </div>
    </div>
  );
}

export function ContactDrawer(
  props: WorkspacePageProps & {
    contactId: string;
    initialApplicationId?: string;
    onClose: () => void;
  },
) {
  const ref = useRef<HTMLDialogElement>(null);
  const contact = props.data.contacts.find(
    (item) => item.id === props.contactId,
  );
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  if (!contact) return null;
  return (
    <dialog
      ref={ref}
      className="ln-contact-dialog"
      aria-label={`${contact.name} conversation`}
      onCancel={props.onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <ConversationPanel key={contact.id} {...props} contact={contact} />
    </dialog>
  );
}

export function InboxPage(props: WorkspacePageProps) {
  const [selectedId, setSelectedId] = useState(
    props.data.contacts[0]?.id ?? "",
  );
  const [search, setSearch] = useState("");
  const [owner, setOwner] = useState("");
  const contact = props.data.contacts.find((item) => item.id === selectedId);
  const contacts = props.data.contacts.filter(
    (item) =>
      (!owner || item.owner === owner) &&
      `${item.name} ${item.phone}`.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <>
      <PageHeader
        eyebrow="WORKSPACE"
        title="Inbox"
        description="Every customer conversation. One place to keep things moving."
      />
      <div className="ln-inbox">
        <aside className="ln-inbox-list">
          <div className="ln-inbox-tools">
            <div className="ln-search">
              <Icon name="search" size={16} />
              <input
                aria-label="Search conversations"
                placeholder="Search conversations"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <select
              aria-label="Filter conversations by advisor"
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
            >
              <option value="">All advisors</option>
              {[...new Set(props.data.contacts.map((item) => item.owner))].map(
                (name) => (
                  <option key={name}>{name}</option>
                ),
              )}
            </select>
          </div>
          <div className="ln-inbox-contacts">
            {contacts.map((item) => {
              const latest = props.data.messages
                .filter(
                  (message) =>
                    message.contactId === item.id &&
                    message.direction !== "note",
                )
                .at(-1);
              return (
                <button
                  className={`ln-inbox-contact ${selectedId === item.id ? "is-active" : ""}`}
                  onClick={() => setSelectedId(item.id)}
                  key={item.id}
                >
                  <Avatar name={item.name} small />
                  <span>
                    <strong>{item.name}</strong>
                    <span>{latest?.text ?? "No messages yet"}</span>
                  </span>
                  <small>{latest ? indiaTime(latest.at) : ""}</small>
                </button>
              );
            })}
            {contacts.length === 0 && (
              <EmptyState
                title="No conversations"
                description="Try a different search or advisor."
              />
            )}
          </div>
        </aside>
        <div className="ln-inbox-detail">
          {contact ? (
            <ConversationPanel key={contact.id} {...props} contact={contact} />
          ) : (
            <EmptyState
              title="Your inbox is ready"
              description="Add a customer in CRM to begin."
            />
          )}
        </div>
      </div>
    </>
  );
}
