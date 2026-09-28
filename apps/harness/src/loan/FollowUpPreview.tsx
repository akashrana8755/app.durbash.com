import {
  useMessageSummaries,
  useHistoryMode,
  type MessageSummary,
} from "./ConversationHistory";
import { useEffect, useRef, useState } from "react";
import { useWorkspaceActions } from "./WorkspaceActions";
import {
  DEFAULT_CONTACT_MESSAGE_LIMIT,
  planFollowUps,
  type FollowUpPreviewContext,
} from "./followups";
import type {
  ApplicationStage,
  Funnel,
  LoanApplication,
  LoanData,
  StageFollowUp,
} from "./types";
import { Badge, Icon } from "./ui";
import { isApplicationClosed } from "./application-lifecycle";
import "./FollowUpPreview.css";

const formatTime = (at: string) =>
  new Date(at).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
const asIndiaInput = (at: string) =>
  new Date(Date.parse(at) + 330 * 60_000).toISOString().slice(0, 16);

function contextForApplication(
  data: LoanData,
  application: LoanApplication,
  startedAt: string,
  humanTakeover?: boolean,
  summary?: MessageSummary,
): FollowUpPreviewContext {
  const messages = data.messages
    .filter((message) => message.contactId === application.contactId)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const handoff = messages
    .filter(
      (message) =>
        message.direction === "note" &&
        message.text.startsWith("Conversation assigned to"),
    )
    .at(-1);
  return {
    startedAt,
    applicationClosed: isApplicationClosed(application),
    contactConsent:
      data.contacts.find((contact) => contact.id === application.contactId)
        ?.consent ?? "Unknown",
    lastInboundAt:
      summary?.lastInboundAt ??
      messages.filter((message) => message.direction === "inbound").at(-1)?.at,
    humanTakeover:
      humanTakeover ??
      summary?.humanTakeover ??
      handoff?.text.includes("advisor") ??
      false,
    actionCompleted:
      application.stage === "Documents pending" &&
      application.documents.length > 0 &&
      application.documents.every((document) => document.received),
    otherOutboundAt:
      summary?.recentOutboundAt ??
      messages
        .filter((message) => message.direction === "outbound")
        .map((message) => message.at),
  };
}

export function FollowUpPreview({
  data,
  funnel,
  stage,
  config,
  onClose,
}: {
  data: LoanData;
  funnel: Funnel;
  stage: ApplicationStage;
  config: StageFollowUp;
  onClose: () => void;
}) {
  const summaries = useMessageSummaries();
  const historyMode = useHistoryMode();
  const [applicationId, setApplicationId] = useState("");
  const [start, setStart] = useState(() =>
    asIndiaInput(new Date().toISOString()),
  );
  const [scenario, setScenario] = useState("current");
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    section.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);
  const application = data.applications.find(
    (item) => item.id === applicationId,
  );
  const contact = data.contacts.find(
    (item) => item.id === application?.contactId,
  );
  const startMs = Date.parse(`${start}:00+05:30`);
  const validStart = Number.isFinite(startMs);
  const startedAt = validStart ? new Date(startMs).toISOString() : "";
  const context: FollowUpPreviewContext =
    application && validStart
      ? contextForApplication(
          data,
          application,
          startedAt,
          undefined,
          historyMode === "server"
            ? summaries.get(application.contactId)
            : undefined,
        )
      : { startedAt, contactConsent: "Opted in" };
  if (stage === "Closed" || stage === "Disbursed")
    context.applicationClosed = true;
  if (application) context.stageChanged = application.stage !== stage;
  if (scenario === "silence" || scenario === "busy") {
    context.lastInboundAt = undefined;
  }
  if (scenario === "reply" && validStart)
    context.lastInboundAt = new Date(startMs + 60_000).toISOString();
  if (scenario === "stage") context.stageChanged = true;
  if (scenario === "completed") context.actionCompleted = true;
  if (scenario === "advisor") context.humanTakeover = true;
  if (scenario === "optout") context.contactConsent = "Opted out";
  if (scenario === "busy" && validStart)
    context.otherOutboundAt = [
      new Date(startMs - 60_000).toISOString(),
      startedAt,
    ];
  let plan = validStart
    ? planFollowUps(config, data.templates, context)
    : undefined;
  if (
    historyMode === "server" &&
    application &&
    scenario !== "busy" &&
    plan?.status === "planned" &&
    needsOlderTiming(context.startedAt, summaries.get(application.contactId))
  ) {
    plan = {
      ...plan,
      status: "blocked",
      reason:
        "Historical timing needs older outgoing activity. Choose a stage entry time after the latest outgoing message, or use the sample customer.",
      items: [],
    };
  }
  const ready = plan?.status === "planned";
  return (
    <section
      ref={section}
      className="ln-panel ln-followup-timing-preview"
      aria-labelledby="followup-preview-heading"
    >
      <div className="ln-title-row">
        <div>
          <span className="ln-manage-kicker">TEST BEFORE YOU SAVE</span>
          <h2 id="followup-preview-heading">Timing preview · {stage}</h2>
          <p className="ln-muted">
            {funnel.name} · Preview of the settings passed from the editor.
          </p>
        </div>
        <button
          className="ln-icon-button"
          onClick={onClose}
          aria-label="Close timing preview"
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="ln-followup-timing-preview-controls">
        <label className="ln-field">
          <span>Preview customer</span>
          <select
            value={applicationId}
            onChange={(event) => {
              setApplicationId(event.target.value);
              const selected = data.applications.find(
                (item) => item.id === event.target.value,
              );
              setStart(
                asIndiaInput(
                  selected?.stageEnteredAt ?? new Date().toISOString(),
                ),
              );
              setScenario("current");
            }}
          >
            <option value="">Sample customer · opted in</option>
            {data.applications
              .filter(
                (item) =>
                  item.product === funnel.product && item.stage === stage,
              )
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {
                    data.contacts.find((person) => person.id === item.contactId)
                      ?.name
                  }{" "}
                  · {item.product}
                </option>
              ))}
          </select>
        </label>
        <label className="ln-field">
          <span>Stage entry time (IST)</span>
          <input
            type="datetime-local"
            value={start}
            onChange={(event) => setStart(event.target.value)}
          />
        </label>
        <label className="ln-field">
          <span>Test condition</span>
          <select
            value={scenario}
            onChange={(event) => setScenario(event.target.value)}
          >
            <option value="current">Use customer’s current state</option>
            <option value="silence">No response</option>
            <option value="reply">Customer replies</option>
            <option value="stage">Lead changes stage</option>
            <option value="completed">Required action completed</option>
            <option value="advisor">Advisor takes over</option>
            <option value="optout">Customer opts out</option>
            <option value="busy">Two other messages just sent</option>
          </select>
        </label>
      </div>
      {application && !application.stageEnteredAt && (
        <p className="ln-muted">
          This older record has no stage entry time. A sample start time is
          used; you can adjust it above.
        </p>
      )}
      <p className="ln-followup-timing-preview-note">
        <Icon name="info" size={16} />
        Simulation only. No messages are queued and no Daily work tasks are
        created. Customer records stay unchanged.
      </p>
      {application && scenario !== "current" && (
        <p className="ln-muted">
          This test keeps lead closure, customer consent, advisor takeover, and
          completed-action checks. Choose the sample customer to test a
          condition in isolation.
        </p>
      )}
      {!validStart && (
        <p role="alert" className="ln-manage-error">
          Enter a valid stage entry time.
        </p>
      )}
      {plan && (
        <>
          <div className="ln-followup-plan-status" role="status">
            <Badge
              tone={
                ready ? "green" : plan.status === "cancelled" ? "red" : "orange"
              }
            >
              {ready ? "Projected schedule" : plan.status}
            </Badge>
            <span>
              {plan.reason ??
                `All times IST · Maximum ${DEFAULT_CONTACT_MESSAGE_LIMIT} messages per customer in any 24 hours.`}
            </span>
          </div>
          <ol className="ln-followup-timeline">
            {plan.items.map((item, index) => {
              const template = data.templates.find(
                (entry) => entry.id === item.templateId,
              );
              const body = template?.body
                .replaceAll(
                  "{{name}}",
                  contact?.name.split(" ")[0] ?? "Customer",
                )
                .replaceAll("{{loan_type}}", funnel.product.toLowerCase());
              return (
                <li key={item.id}>
                  <span className="ln-followup-timeline-marker">
                    {item.kind === "message" ? (
                      index + 1
                    ) : (
                      <Icon
                        name={item.kind === "task" ? "calendar" : "check"}
                        size={15}
                      />
                    )}
                  </span>
                  <div>
                    <div className="ln-title-row">
                      <h3>
                        {item.kind === "message"
                          ? (template?.name ?? "Message")
                          : item.kind === "task"
                            ? "Create an advisor task in Daily work"
                            : "End this follow-up sequence"}
                      </h3>
                      <time dateTime={item.at}>{formatTime(item.at)} IST</time>
                    </div>
                    <p className="ln-muted">
                      {item.delayLabel}
                      {item.language ? ` · ${item.language}` : ""}
                    </p>
                    {body && (
                      <p className="ln-followup-message-preview">{body}</p>
                    )}
                    {item.note && (
                      <p className="ln-followup-timing-note">{item.note}</p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {!plan.items.length && (
            <div className="ln-followup-no-events">
              <Icon name="pause" size={22} />
              <p>
                No messages or final actions would be scheduled for this
                condition.
              </p>
            </div>
          )}
        </>
      )}
      <p className="ln-muted">
        After each successful send, the next delay starts again from its actual
        send time. Sending hours and the shared customer limit can move a
        message later.
      </p>
    </section>
  );
}

export function ApplicationFollowUpSummary({
  data,
  application,
  humanTakeover,
  onManage,
}: {
  data: LoanData;
  application: LoanApplication;
  humanTakeover: boolean;
  onManage: () => void;
}) {
  const workspace = useWorkspaceActions();
  const summaries = useMessageSummaries();
  const historyMode = useHistoryMode();
  const summary = summaries.get(application.contactId);
  const productFunnels = data.funnels.filter(
    (item) => item.product === application.product,
  );
  const linkedIds = new Set(
    data.campaigns
      .filter((campaign) =>
        campaign.leads.some((lead) => lead.applicationId === application.id),
      )
      .map((campaign) => campaign.funnelId),
  );
  const linkedFunnels = productFunnels.filter((item) => linkedIds.has(item.id));
  const funnel = linkedFunnels.length === 1 ? linkedFunnels[0] : undefined;
  const config = funnel?.followUps?.[application.stage];
  let plan =
    config && application.stageEnteredAt
      ? planFollowUps(
          config,
          data.templates,
          contextForApplication(
            data,
            application,
            application.stageEnteredAt,
            humanTakeover,
            historyMode === "server" ? summary : undefined,
          ),
        )
      : undefined;
  const timingUnavailable =
    historyMode === "server" &&
    plan?.status === "planned" &&
    needsOlderTiming(application.stageEnteredAt!, summary);
  if (timingUnavailable && plan) {
    plan = {
      ...plan,
      status: "blocked",
      reason:
        "The preview cannot estimate the next send from the available conversation history. Your configured follow-ups remain enabled.",
      items: [],
    };
  }
  const next = plan?.items.find(
    (item) => item.kind === "message" && item.status === "planned",
  );
  return (
    <div className="ln-context-section ln-application-followups">
      <h3>
        <Icon name="clock" size={15} />
        Stage follow-ups
      </h3>
      {isApplicationClosed(application) ? (
        <p className="ln-muted">This lead is closed. Follow-ups are stopped.</p>
      ) : !funnel ? (
        <p className="ln-muted">
          {linkedFunnels.length > 1
            ? "This lead is linked to multiple campaign funnels. Review its campaign assignments to choose the follow-up sequence."
            : "No campaign funnel is assigned to this lead. Assign a campaign to use its follow-up sequence."}
        </p>
      ) : !config?.enabled ? (
        <p className="ln-muted">Follow-ups are off for {application.stage}.</p>
      ) : (
        <>
          <Badge tone={plan?.status === "planned" ? "orange" : "neutral"}>
            {timingUnavailable
              ? "Preview unavailable"
              : plan?.status === "planned"
                ? "Preview only"
                : (plan?.status ?? "Needs start time")}
          </Badge>
          <p>
            {plan?.reason ??
              (next
                ? `First message would be due ${formatTime(next.at)} IST.`
                : "A stage entry time is needed to estimate the schedule.")}
          </p>
          <p className="ln-muted">
            {config.steps.length} messages configured.{" "}
            {workspace?.capabilities?.followUps
              ? "Whap scheduling is enabled. This estimate does not replace the scheduler’s delivery record."
              : "An enabled sender and scheduler are required for delivery."}
          </p>
        </>
      )}
      <button className="ln-button-ghost" onClick={onManage}>
        Manage follow-ups <Icon name="arrow-right" size={14} />
      </button>
    </div>
  );
}

// Two latest sends suffice for the two-message limit when simulating forward
// from now. Do not present a historical simulation as complete with that summary.
function needsOlderTiming(startedAt: string, summary?: MessageSummary) {
  return (
    (summary?.recentOutboundAt.length ?? 0) >= 2 &&
    Date.parse(startedAt) < Date.parse(summary!.recentOutboundAt.at(-1)!)
  );
}
