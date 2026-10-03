import { templateLanguageLabel } from "./template-language";
import { useStaff, LeadAssignmentPicker } from "./Staff";
import { useEffect, useRef, useState } from "react";
import {
  formatINR,
  makeId,
  type Contact,
  type ConversationMessage,
  type LoanApplication,
  type WorkspacePageProps,
} from "./types";
import { Avatar, Badge, EmptyState, Icon, PageHeader } from "./ui";
import { ApplicationFollowUpSummary } from "./FollowUpPreview";
import { ApplicationLifecycle } from "./ApplicationLifecycle";
import { useWorkspaceActions } from "./WorkspaceActions";
import { templateStatusLabel } from "./template-status";
import {
  renderLoanTemplateText,
  resolveLoanTemplateValues,
  validateLoanTemplateDelivery,
} from "@durbash/contracts";
import {
  ConversationDocumentCard,
  LibraryAttachmentPicker,
} from "./LibraryAttachments";
import {
  useConversationHistory,
  useMessageSummaries,
  useHistoryMode,
} from "./ConversationHistory";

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
  const staff = useStaff();
  const advisor = staff?.session.user.role === "ADVISOR";
  const history = useConversationHistory(contact.id);
  const workspace = useWorkspaceActions();
  const restored = history.pendingMessage;
  const [drafts, setDrafts] = useState({
    reply: restored?.direction === "outbound" ? restored.text : "",
    note: restored?.direction === "note" ? restored.text : "",
  });
  const [mode, setMode] = useState<"reply" | "note">(
    restored?.direction === "note" ? "note" : "reply",
  );
  const draft = drafts[mode];
  const setDraft = (value: string) =>
    setDrafts((current) => ({ ...current, [mode]: value }));
  const [templateId, setTemplateId] = useState(restored?.templateId ?? "");
  const [attachedDocument, setAttachedDocument] = useState<
    ConversationMessage["documentAttachment"]
  >(restored?.documentAttachment);
  const [attachMenu, setAttachMenu] = useState(false);
  const [libraryPicker, setLibraryPicker] = useState(false);
  const [applicationId, setApplicationId] = useState(
    history.pendingLeadId ?? initialApplicationId ?? "",
  );
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(Date.now);
  const bottomRef = useRef<HTMLDivElement>(null);
  const historyMode = useHistoryMode();
  const pendingMessage = useRef<ConversationMessage | null>(restored ?? null);
  const [sendError, setSendError] = useState(
    restored
      ? history.error || "This message has not been confirmed saved."
      : "",
  );
  const [pendingKind, setPendingKind] = useState<"composer" | "handoff" | null>(
    restored
      ? restored.direction === "note" &&
        restored.text.startsWith("Conversation assigned to")
        ? "handoff"
        : "composer"
      : null,
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const olderScroll = useRef<{ height: number; top: number } | null>(null);
  const applications = data.applications.filter(
    (app) => app.contactId === contact.id,
  );
  const application =
    applications.find((app) => app.id === applicationId) ?? applications[0];
  const campaigns = application
    ? data.campaigns.filter((campaign) =>
        campaign.leads.some((lead) => lead.applicationId === application.id),
      )
    : [];
  const campaignNames = campaigns.map((campaign) => campaign.name).join(", ");
  const funnelNames = [
    ...new Set(
      campaigns.map(
        (campaign) =>
          data.funnels.find((funnel) => funnel.id === campaign.funnelId)
            ?.name ?? "Funnel unavailable",
      ),
    ),
  ].join(", ");
  const messages = history.messages;
  const lastInboundAt = history.summary?.lastInboundAt;
  const remaining = lastInboundAt
    ? 24 * 3_600_000 - (now - Date.parse(lastInboundAt))
    : 0;
  const windowOpen = remaining > 0;
  const consentAllowed = contact.consent === "Opted in";
  const humanControlled = history.summary?.humanTakeover ?? false;
  const ownershipReady = historyMode === "demo" || history.loaded;
  const selectedTemplate = data.templates.find(
    (template) => template.id === templateId && template.status === "Approved",
  );
  let templateText = "",
    templateMappingError = "";
  if (pendingMessage.current?.templateId)
    templateText = pendingMessage.current.text;
  else if (selectedTemplate) {
    const assignment = staff?.assignments.find(
      (item) => item.leadId === application?.id,
    );
    const member = staff?.members.find(
      (item) =>
        item.principalId === assignment?.principalId &&
        item.status === "ACTIVE",
    );
    try {
      const deliveryError = validateLoanTemplateDelivery(selectedTemplate);
      if (deliveryError) throw new Error(deliveryError);
      const values = resolveLoanTemplateValues(selectedTemplate, {
        contact,
        application,
        campaign: campaigns[0],
        advisorName: member?.displayName,
      });
      templateText = renderLoanTemplateText(
        selectedTemplate.body,
        "BODY",
        values,
      );
    } catch (error) {
      templateMappingError =
        error instanceof Error
          ? error.message
          : "Complete the template mappings before sending.";
    }
  }
  const needsTemplate =
    mode === "reply" &&
    !attachedDocument &&
    (pendingMessage.current
      ? Boolean(pendingMessage.current.templateId)
      : !windowOpen);

  useEffect(() => {
    if (
      historyMode === "server" &&
      pendingMessage.current &&
      !history.pendingMessage &&
      !history.sending
    ) {
      pendingMessage.current = null;
      setPendingKind(null);
      setSendError("");
      setDrafts({ reply: "", note: "" });
      setTemplateId("");
      setAttachedDocument(undefined);
    }
  }, [history.pendingMessage, history.sending, historyMode]);

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);
  useEffect(() => {
    if (history.loading) return;
    if (olderScroll.current && scrollRef.current) {
      const previous = olderScroll.current;
      scrollRef.current.scrollTop =
        previous.top + scrollRef.current.scrollHeight - previous.height;
      olderScroll.current = null;
    } else if (followLatest.current) {
      bottomRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [messages.length, messages.at(-1)?.id, history.loading]);

  async function loadOlder() {
    if (scrollRef.current)
      olderScroll.current = {
        height: scrollRef.current.scrollHeight,
        top: scrollRef.current.scrollTop,
      };
    await history.loadOlder();
  }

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
  async function append(
    text: string,
    direction: "note" | "outbound",
    kind: "composer" | "handoff",
    usedTemplate?: string,
    documentAttachment?: ConversationMessage["documentAttachment"],
  ) {
    if (history.sending) return false;
    // A timeout may happen after the server committed. Keep this exact ID and
    // body until acknowledged so retry cannot create a duplicate message.
    if (!pendingMessage.current) {
      pendingMessage.current = {
        id: makeId(),
        contactId: contact.id,
        text,
        direction,
        sender:
          staff?.session.user.displayName ??
          (contact.owner || "Agency advisor"),
        at: new Date().toISOString(),
        ...(usedTemplate ? { templateId: usedTemplate } : {}),
        ...(documentAttachment ? { documentAttachment } : {}),
      };
      setPendingKind(kind);
    }
    setSendError("");
    try {
      await history.append(
        pendingMessage.current,
        direction === "outbound"
          ? (history.pendingLeadId ?? application?.id)
          : undefined,
      );
      pendingMessage.current = null;
      setPendingKind(null);
      return true;
    } catch (error) {
      setSendError(
        error instanceof Error
          ? error.message
          : "The message could not be saved. Please retry.",
      );
      return false;
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (history.sending || pendingKind === "handoff") return;
    const currentTime = Date.now();
    const replyAllowedNow =
      lastInboundAt && currentTime - Date.parse(lastInboundAt) < 24 * 3_600_000;
    if (
      !pendingMessage.current &&
      mode === "reply" &&
      !replyAllowedNow &&
      windowOpen
    ) {
      setNow(currentTime);
      setNotice(
        "The reply window has closed. Choose a ready message template to continue.",
      );
      return;
    }
    const text = needsTemplate ? templateText : draft.trim();
    if (
      !pendingMessage.current &&
      mode === "reply" &&
      attachedDocument &&
      text.length > 1024
    ) {
      setSendError("Keep the document caption within 1,024 characters.");
      return;
    }
    if (
      mode === "reply" &&
      attachedDocument &&
      !replyAllowedNow &&
      !pendingMessage.current
    ) {
      setNow(currentTime);
      setSendError(
        "Documents can be shared after the customer replies within the 24-hour reply window.",
      );
      return;
    }
    if (
      !pendingMessage.current &&
      ((!text && !(mode === "reply" && attachedDocument)) ||
        (mode === "reply" && !consentAllowed))
    )
      return;
    const saved = await append(
      text,
      mode === "note" ? "note" : "outbound",
      "composer",
      needsTemplate ? templateId : undefined,
      mode === "reply" ? attachedDocument : undefined,
    );
    if (!saved) return;
    setDraft("");
    setTemplateId("");
    if (mode === "reply") setAttachedDocument(undefined);
    setNotice(
      mode === "note"
        ? "Internal note saved."
        : historyMode === "server"
          ? "Reply sent through the campaign’s messaging connection."
          : "Demo reply saved to this workspace. No WhatsApp message sent.",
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
            <span role="status" aria-label="Conversation handling">
              {ownershipReady
                ? humanControlled
                  ? "Human handling · AI paused"
                  : "AI active"
                : "Checking conversation status…"}
            </span>
            <button
              className="ln-button-ghost"
              disabled={
                !ownershipReady ||
                history.sending ||
                pendingKind !== null ||
                Boolean(history.pendingMessage)
              }
              onClick={() =>
                void append(
                  `Conversation assigned to ${humanControlled ? "AI assistant for follow-ups" : "advisor " + (staff?.session.user.displayName ?? contact.owner)}.`,
                  "note",
                  "handoff",
                )
              }
            >
              {humanControlled ? "Return to AI" : "Take over"}
              <Icon name="arrow-right" size={14} />
            </button>
          </div>
          <div
            className="ln-chat-messages"
            aria-label="Messages"
            ref={scrollRef}
            onScroll={(event) => {
              const element = event.currentTarget;
              followLatest.current =
                element.scrollHeight -
                  element.scrollTop -
                  element.clientHeight <
                96;
            }}
          >
            <div className="ln-history-controls">
              {history.hasMore && (
                <button
                  className="ln-button-secondary"
                  onClick={() => void loadOlder()}
                  disabled={history.loading}
                >
                  Load older messages
                </button>
              )}
              {historyMode === "server" && (
                <button
                  className="ln-button-ghost"
                  onClick={() => void history.refresh()}
                  disabled={history.loading || history.sending}
                >
                  Refresh messages
                </button>
              )}
            </div>
            {history.loading && (
              <p role="status" className="ln-muted">
                Loading messages…
              </p>
            )}
            {history.error && !sendError && (
              <p role="alert" className="ln-inline-alert">
                {history.error}
              </p>
            )}
            <div className="ln-chat-date">
              {historyMode === "demo"
                ? "Sample conversation"
                : "Conversation history"}{" "}
              · All times IST
            </div>
            {messages.length === 0 && !history.loading && !history.error && (
              <EmptyState
                title="Start a conversation"
                description="Choose a ready message template to preview the first message."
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
                  {message.documentAttachment && (
                    <ConversationDocumentCard
                      attachment={message.documentAttachment}
                      token={workspace?.token ?? ""}
                    />
                  )}
                  {(!message.documentAttachment ||
                    (message.text &&
                      message.text !==
                        message.documentAttachment.fileName)) && (
                    <p>{message.text}</p>
                  )}
                  <footer>
                    {message.templateId && <span>Template</span>}
                    <time dateTime={message.at}>{indiaTime(message.at)}</time>
                    <span>
                      {message.direction === "outbound"
                        ? historyMode === "demo"
                          ? "Demo"
                          : message.deliveryStatus
                            ? {
                                sent: "Sent",
                                delivered: "Delivered",
                                read: "Read",
                                failed: "Delivery failed",
                              }[message.deliveryStatus]
                            : message.channel === "whatsapp-cloud"
                              ? "WhatsApp"
                              : workspace?.capabilities?.channel === "whap"
                                ? "Whap"
                                : "Saved"
                        : ""}
                    </span>
                  </footer>
                </article>
              ),
            )}
            <div ref={bottomRef} />
          </div>
          <form
            className="ln-composer"
            onSubmit={(event) => void submit(event)}
          >
            {sendError && (
              <p role="alert" className="ln-inline-alert">
                {sendError} Your draft and request ID are retained.
              </p>
            )}
            {pendingKind === "handoff" && sendError && (
              <button
                type="button"
                className="ln-button-secondary"
                disabled={history.sending}
                onClick={() => void append("", "note", "handoff")}
              >
                Retry handoff
              </button>
            )}
            <div className="ln-composer-tabs">
              <button
                type="button"
                disabled={history.sending || pendingKind !== null}
                className={mode === "reply" ? "is-active" : ""}
                onClick={() => {
                  setMode("reply");
                  setNotice("");
                }}
              >
                Reply
              </button>
              {!advisor && (
                <button
                  type="button"
                  disabled={history.sending || pendingKind !== null}
                  className={mode === "note" ? "is-active" : ""}
                  onClick={() => {
                    setMode("note");
                    setNotice("");
                  }}
                >
                  <Icon name="note" size={14} />
                  Internal note
                </button>
              )}
              <span>
                Visible to {mode === "note" ? "your team" : "customer"}
              </span>
            </div>
            {mode === "reply" && historyMode === "server" && (
              <div className="ln-library-actions">
                <button
                  type="button"
                  className="ln-button-ghost"
                  aria-expanded={attachMenu}
                  disabled={
                    history.sending ||
                    pendingKind !== null ||
                    !workspace?.capabilities?.advisorSend ||
                    !application ||
                    !consentAllowed ||
                    !windowOpen
                  }
                  onClick={() => setAttachMenu(!attachMenu)}
                >
                  <Icon name="paperclip" size={16} />
                  Attach
                </button>
                {attachMenu && (
                  <button
                    type="button"
                    className="ln-button-secondary"
                    onClick={() => {
                      setAttachMenu(false);
                      setLibraryPicker(true);
                    }}
                  >
                    From Library
                  </button>
                )}
              </div>
            )}
            {mode === "reply" && libraryPicker && workspace && (
              <LibraryAttachmentPicker
                token={workspace.token}
                campaignDocumentIds={campaigns.flatMap(
                  (campaign) => campaign.documentIds,
                )}
                onClose={() => setLibraryPicker(false)}
                onSelect={(file) => {
                  setAttachedDocument({
                    libraryDocumentId: file.id,
                    fileName: file.fileName,
                    mimeType: file.mimeType,
                    byteSize: file.byteSize,
                  });
                  setTemplateId("");
                  setLibraryPicker(false);
                }}
              />
            )}
            {mode === "reply" && attachedDocument && (
              <div className="ln-library-selection">
                <Icon name="file" size={23} />
                <div>
                  <strong>{attachedDocument.fileName}</strong>
                  <small>Add an optional caption below.</small>
                </div>
                <button
                  type="button"
                  className="ln-button-ghost"
                  aria-label="Remove attached document"
                  disabled={history.sending || pendingKind !== null}
                  onClick={() => setAttachedDocument(undefined)}
                >
                  <Icon name="x" size={17} />
                </button>
              </div>
            )}
            {mode === "reply" && attachedDocument && !windowOpen && (
              <p className="ln-inline-alert">
                Document sharing is available after the customer replies within
                the 24-hour reply window.
              </p>
            )}
            {mode === "reply" && !consentAllowed && !pendingMessage.current ? (
              <p className="ln-inline-alert">
                {contact.consent === "Opted out"
                  ? "This customer opted out. Outbound messaging is disabled."
                  : "Consent is unknown. Record the customer's permission in CRM before messaging."}
              </p>
            ) : needsTemplate ? (
              <>
                <label className="ln-field">
                  Message template
                  <select
                    disabled={history.sending || pendingKind !== null}
                    value={templateId}
                    onChange={(event) => setTemplateId(event.target.value)}
                  >
                    <option value="">Select a template</option>
                    {data.templates
                      .filter((template) => template.status === "Approved")
                      .map((template) => (
                        <option key={template.id} value={template.id}>
                          {template.name} ·{" "}
                          {templateLanguageLabel(template.language)} ·{" "}
                          {templateStatusLabel(template)}
                        </option>
                      ))}
                  </select>
                </label>
                {templateText && (
                  <p className="ln-template-preview">{templateText}</p>
                )}
                {templateMappingError && (
                  <p className="ln-manage-error" role="alert">
                    {templateMappingError}
                  </p>
                )}
              </>
            ) : (
              <textarea
                aria-label={
                  mode === "note"
                    ? "Internal note"
                    : attachedDocument
                      ? "Document caption (optional)"
                      : "Message"
                }
                placeholder={
                  mode === "note"
                    ? "Add context for your team…"
                    : attachedDocument
                      ? "Add a caption (optional)…"
                      : "Write a reply…"
                }
                disabled={history.sending || pendingKind !== null}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={3}
                maxLength={mode === "reply" && attachedDocument ? 1024 : 4000}
              />
            )}
            <div className="ln-composer-footer">
              <span>
                <Icon name="shield" size={13} />{" "}
                {workspace?.capabilities?.advisorSend
                  ? "Campaign messaging connected"
                  : "Message delivery is not connected"}
              </span>
              {history.pendingDeliveryStatus === "CANCELLED" && (
                <button
                  type="button"
                  className="ln-button-secondary"
                  onClick={() => {
                    pendingMessage.current = null;
                    setPendingKind(null);
                    setSendError("");
                    history.discardCancelled();
                  }}
                >
                  Edit unsent reply
                </button>
              )}
              <button
                className="ln-button"
                disabled={
                  history.sending ||
                  (mode === "reply" &&
                    historyMode === "server" &&
                    (!workspace?.capabilities?.advisorSend || !application)) ||
                  pendingKind === "handoff" ||
                  (!pendingMessage.current &&
                    ((mode === "reply" && !consentAllowed) ||
                      (mode === "reply" &&
                        Boolean(attachedDocument) &&
                        !windowOpen) ||
                      (mode === "reply" &&
                        Boolean(attachedDocument) &&
                        draft.trim().length > 1024) ||
                      (!(needsTemplate ? templateText : draft.trim()) &&
                        !(mode === "reply" && attachedDocument))))
                }
              >
                <Icon name={mode === "note" ? "note" : "send"} size={15} />
                {mode === "note"
                  ? "Save note"
                  : pendingKind === "composer"
                    ? "Check delivery"
                    : workspace?.capabilities?.advisorSend
                      ? attachedDocument
                        ? "Send document"
                        : "Send reply"
                      : "Save demo reply"}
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
              {staff ? (
                <LeadAssignmentPicker leadId={application?.id} />
              ) : (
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
                      ...data.contacts.map((item) => item.owner),
                      ...data.campaigns.map((item) => item.owner),
                    ]),
                  ].map((owner) => (
                    <option key={owner} value={owner}>
                      {owner || "Unassigned"}
                    </option>
                  ))}
                </select>
              )}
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
              Leads <span className="ln-count">{applications.length}</span>
            </h3>
            {application ? (
              <>
                <label className="ln-field">
                  <span className="ln-sr-only">Active lead</span>
                  <select
                    aria-label="Active lead"
                    disabled={pendingKind !== null || history.sending}
                    value={application.id}
                    onChange={(event) => setApplicationId(event.target.value)}
                  >
                    {applications.map((app, index) => (
                      <option key={app.id} value={app.id}>
                        {app.product} ·{" "}
                        {data.campaigns
                          .filter((campaign) =>
                            campaign.leads.some(
                              (lead) => lead.applicationId === app.id,
                            ),
                          )
                          .map((campaign) => campaign.name)
                          .join(", ") || `Unassigned lead ${index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
                <div aria-label="Lead campaign">
                  <h3>Assigned campaign</h3>
                  <p className="ln-muted">
                    {campaignNames || "Unassigned campaign"}
                  </p>
                  <h3>Sales funnel</h3>
                  <p className="ln-muted">
                    {funnelNames || "Unassigned funnel"}
                  </p>
                </div>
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
              <p className="ln-muted">No lead yet.</p>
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
                Receipt checklist. View uploaded files and verification in the
                CRM Documents tab.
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
  const staff = useStaff();
  const summaries = useMessageSummaries();
  const [selectedId, setSelectedId] = useState(
    props.data.contacts[0]?.id ?? "",
  );
  const [search, setSearch] = useState("");
  const [owner, setOwner] = useState("");
  const contact = props.data.contacts.find((item) => item.id === selectedId);
  const contacts = props.data.contacts.filter(
    (item) =>
      (!owner ||
        (staff
          ? staff.assignments.some(
              (assignment) =>
                assignment.principalId === owner &&
                props.data.applications.some(
                  (lead) =>
                    lead.id === assignment.leadId && lead.contactId === item.id,
                ),
            )
          : item.owner === owner)) &&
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
              {staff
                ? staff.members.map((member) => (
                    <option key={member.principalId} value={member.principalId}>
                      {member.displayName}
                    </option>
                  ))
                : [
                    ...new Set(props.data.contacts.map((item) => item.owner)),
                  ].map((name) => <option key={name}>{name}</option>)}
            </select>
          </div>
          <div className="ln-inbox-contacts">
            {contacts.map((item) => {
              const latest = summaries.get(item.id)?.latestMessage;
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
