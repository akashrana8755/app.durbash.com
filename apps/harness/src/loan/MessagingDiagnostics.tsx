import { useEffect, useState } from "react";
import type {
  LoanActivityCall,
  LoanActivityDetail,
  LoanActivityEvent,
  LoanActivityItem,
  LoanActivityPage,
  LoanActivityQuery,
  LoanActivityStatus,
  LoanObservabilityPeriod,
  LoanObservabilitySummary,
} from "@durbash/contracts";
import { useStaff } from "./Staff";
import { Badge, Icon } from "./ui";
import {
  readDiagnosticsActivity,
  readDiagnosticsDetail,
  readDiagnosticsSummary,
} from "./diagnostics-api";
import "./MessagingDiagnostics.css";

export interface DiagnosticCampaign {
  id: string;
  name: string;
}
export interface DiagnosticContact {
  id: string;
  name: string;
}
type Channel = "all" | "whap" | "whatsapp-cloud";
interface Filters {
  period: LoanObservabilityPeriod;
  campaignId: string;
  contactId: string;
  status: LoanActivityStatus | "";
  channel: Channel;
}
type DataState<T> = {
  key: string;
  data: T | null;
  loading: boolean;
  error: string;
};
const count = (value: number) => value.toLocaleString("en-IN");
export function formatDiagnosticCount(value: number | null): string {
  return value === null ? "Not recorded" : count(value);
}
export function formatDiagnosticDuration(value: number | null): string {
  if (value === null) return "Not recorded";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000)
    return `${(value / 1000).toLocaleString("en-IN", { maximumFractionDigits: 1 })} s`;
  const minutes = Math.floor(value / 60_000),
    seconds = Math.round((value % 60_000) / 1000);
  return seconds === 60
    ? `${minutes + 1} min`
    : `${minutes} min${seconds ? ` ${seconds} s` : ""}`;
}
export function formatDiagnosticCost(value: number | null): string {
  return value === null
    ? "Unavailable"
    : `US$${value.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 6 })}`;
}
const received = (value: string, seconds = false) =>
  new Date(value).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
  });
const statuses: Record<
  LoanActivityStatus,
  { label: string; tone: "neutral" | "green" | "orange" | "red" }
> = {
  queued: { label: "Waiting", tone: "neutral" },
  processing: { label: "Processing", tone: "orange" },
  sent: { label: "Reply sent", tone: "green" },
  completed: { label: "Completed", tone: "green" },
  paused: { label: "AI paused", tone: "neutral" },
  suppressed: { label: "Skipped", tone: "neutral" },
  failed: { label: "Failed", tone: "red" },
  unknown: { label: "Uncertain delivery", tone: "orange" },
};
export const diagnosticOutcome = (status: LoanActivityStatus) =>
  statuses[status];
const stageNames: Record<LoanActivityEvent["stage"], string> = {
  receipt: "Receipt",
  queue: "Queue",
  context: "Context preparation",
  rag: "Knowledge retrieval",
  llm: "AI response",
  tools: "Tool execution",
  send: "Send",
  delivery: "Delivery",
  document: "Document analysis",
};
const eventNames: Record<LoanActivityEvent["outcome"], string> = {
  started: "Started",
  succeeded: "Completed",
  failed: "Failed",
  paused: "AI paused",
  suppressed: "Skipped",
  unknown: "Uncertain",
  retry: "Retry scheduled",
};
export function diagnosticCallLabel(
  call: Pick<LoanActivityCall, "purpose" | "businessRound" | "repairAttempt">,
): string {
  switch (call.purpose) {
    case "reply":
      return call.businessRound === null
        ? "Reply"
        : `Round ${call.businessRound}`;
    case "continuation":
      return "Continuation";
    case "repair":
      return call.repairAttempt === null
        ? "Repair"
        : `Repair ${call.repairAttempt}`;
    case "document-classification":
      return "Document · classification";
    case "document-extraction":
      return "Document · extraction";
    case "document-structure":
      return "Document · structure";
  }
}
const errorMessage = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Messaging diagnostics could not be loaded. Refresh to try again.";

/** One visible polling request per resource; aborted scopes never replace the next filter. */
function useDiagnostics<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
  refreshVersion: number,
): DataState<T> {
  const [state, setState] = useState<DataState<T>>({
    key,
    data: null,
    loading: true,
    error: "",
  });
  useEffect(() => {
    let active = true,
      inFlight = false;
    let request: AbortController | null = null;
    setState({ key, data: null, loading: true, error: "" });
    const refresh = async () => {
      if (!active || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      request = new AbortController();
      const controller = request;
      setState((previous) => ({
        key,
        data: previous.key === key ? previous.data : null,
        loading: true,
        error: "",
      }));
      try {
        const data = await load(controller.signal);
        if (active && !controller.signal.aborted)
          setState({ key, data, loading: false, error: "" });
      } catch (error) {
        if (active && !controller.signal.aborted)
          setState({
            key,
            data: null,
            loading: false,
            error: errorMessage(error),
          });
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      request?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
    // The key contains every request parameter. The closure intentionally stays
    // stable between polls instead of restarting on every render.
  }, [key, refreshVersion]);
  return state.key === key
    ? state
    : { key, data: null, loading: true, error: "" };
}

export function MessagingDiagnostics({
  campaigns = [],
  contacts = [],
  refreshVersion = 0,
}: {
  campaigns?: DiagnosticCampaign[];
  contacts?: DiagnosticContact[];
  refreshVersion?: number;
}) {
  const staff = useStaff();
  return staff?.session.user.role === "OWNER" ? (
    <OwnerDiagnostics
      campaigns={campaigns}
      contacts={contacts}
      refreshVersion={refreshVersion}
      principalId={staff.session.user.principalId}
    />
  ) : null;
}
function OwnerDiagnostics({
  campaigns,
  contacts,
  refreshVersion,
  principalId,
}: {
  campaigns: DiagnosticCampaign[];
  contacts: DiagnosticContact[];
  refreshVersion: number;
  principalId: string;
}) {
  const [filters, setFilters] = useState<Filters>({
    period: "today",
    campaignId: "",
    contactId: "",
    status: "",
    channel: "all",
  });
  const [after, setAfter] = useState<string | null>(null);
  const [history, setHistory] = useState<(string | null)[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const query: LoanActivityQuery = {
    period: filters.period,
    channel: filters.channel,
    limit: 25,
    ...(filters.campaignId ? { campaignId: filters.campaignId } : {}),
    ...(filters.contactId ? { contactId: filters.contactId } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(after ? { after } : {}),
  };
  const activityKey = JSON.stringify([principalId, query]);
  const summaryKey = JSON.stringify([principalId, filters.period]);
  const activity = useDiagnostics(
    activityKey,
    (signal) => readDiagnosticsActivity(query, signal),
    refreshVersion + reload,
  );
  const summary = useDiagnostics(
    summaryKey,
    (signal) => readDiagnosticsSummary(filters.period, signal),
    refreshVersion + reload,
  );
  const change = (next: Partial<Filters>) => {
    setFilters((previous) => ({ ...previous, ...next }));
    setAfter(null);
    setHistory([]);
    setSelected(null);
  };
  return (
    <div className="md-diagnostics">
      <section
        className="ln-panel ln-staff-card md-activity"
        aria-labelledby="md-activity-title"
      >
        <div className="ln-messaging-heading md-section-heading">
          <div>
            <h2 id="md-activity-title">Message processing</h2>
            <p>
              Follow a received message through its queue, AI tools, and
              delivery.
            </p>
          </div>
          <span className="md-live">
            <span aria-hidden="true" />
            Updates every 15 seconds
          </span>
        </div>
        <div className="md-filters">
          <label>
            Period
            <select
              value={filters.period}
              onChange={(event) =>
                change({
                  period: event.target.value as LoanObservabilityPeriod,
                })
              }
            >
              <option value="today">Today · IST</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
            </select>
          </label>
          <label>
            Campaign
            <select
              value={filters.campaignId}
              onChange={(event) => change({ campaignId: event.target.value })}
            >
              <option value="">All campaigns</option>
              {campaigns.map((campaign) => (
                <option key={campaign.id} value={campaign.id}>
                  {campaign.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Outcome
            <select
              value={filters.status}
              onChange={(event) =>
                change({ status: event.target.value as Filters["status"] })
              }
            >
              <option value="">All outcomes</option>
              {Object.entries(statuses).map(([value, option]) => (
                <option key={value} value={value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Customer
            <select
              value={filters.contactId}
              onChange={(event) => change({ contactId: event.target.value })}
            >
              <option value="">All customers</option>
              {contacts.map((contact) => (
                <option key={contact.id} value={contact.id}>
                  {contact.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Channel
            <select
              value={filters.channel}
              onChange={(event) =>
                change({ channel: event.target.value as Channel })
              }
            >
              <option value="all">All channels</option>
              <option value="whatsapp-cloud">WhatsApp</option>
              <option value="whap">Whap · simulated</option>
            </select>
          </label>
        </div>
        <DiagnosticsSummary
          summary={summary.data}
          loading={summary.loading}
          error={summary.error}
        />
        <div className="md-list-heading">
          <h3>Received messages</h3>
          <span>
            {history.length
              ? `Older activity · page ${history.length + 1}`
              : "Latest activity"}
            {activity.loading && activity.data ? " · Updating…" : ""}
          </span>
        </div>
        {activity.error ? (
          <DiagnosticsError
            message={activity.error}
            onRetry={() => setReload((value) => value + 1)}
          />
        ) : activity.data ? (
          <>
            <DiagnosticsActivityList
              page={activity.data}
              campaigns={campaigns}
              contacts={contacts}
              selectedId={selected}
              onSelect={(id) =>
                setSelected((previous) => (previous === id ? null : id))
              }
              renderDetail={(id) => (
                <SelectedDiagnostic
                  inboxId={id}
                  contacts={contacts}
                  refreshVersion={refreshVersion + reload}
                />
              )}
            />
            {(after || activity.data.nextCursor) && (
              <div className="md-pagination">
                <span>25 messages per page</span>
                {after && (
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={activity.loading}
                    onClick={() => {
                      setAfter(null);
                      setHistory([]);
                      setSelected(null);
                    }}
                  >
                    Latest messages
                  </button>
                )}
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={activity.loading || !history.length}
                  onClick={() => {
                    setAfter(history.at(-1) ?? null);
                    setHistory((value) => value.slice(0, -1));
                    setSelected(null);
                  }}
                >
                  Newer
                </button>
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={activity.loading || !activity.data.nextCursor}
                  onClick={() => {
                    setHistory((value) => [...value, after]);
                    setAfter(activity.data!.nextCursor);
                    setSelected(null);
                  }}
                >
                  Load older
                  <Icon name="chevron-right" size={14} />
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="md-empty" role="status">
            Loading message processing activity…
          </p>
        )}
      </section>
    </div>
  );
}
function DiagnosticsError({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="md-error" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button className="ln-button-secondary" type="button" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function DiagnosticsSummary({
  summary,
  loading = false,
  error = "",
}: {
  summary: LoanObservabilitySummary | null;
  loading?: boolean;
  error?: string;
}) {
  if (error) return <DiagnosticsError message={error} />;
  if (!summary)
    return (
      <p className="md-empty md-summary-loading" role="status">
        {loading
          ? "Loading performance and AI usage…"
          : "Performance and AI usage are unavailable."}
      </p>
    );
  const knownUsage = summary.tokens.knownCalls > 0;
  return (
    <div className="md-summary">
      <div className="md-summary-caption">
        <span>Workspace performance · selected period</span>
        <span>
          {loading
            ? "Updating…"
            : `${received(summary.from)} – ${received(summary.to)} · IST`}
        </span>
      </div>
      <dl className="md-kpis">
        <div>
          <dt>Received messages</dt>
          <dd>{count(summary.messages)}</dd>
          <small>
            {count(summary.measuredMessages)} with detailed instrumentation
          </small>
        </div>
        <div>
          <dt>Reply success</dt>
          <dd>
            {summary.replySuccessRate === null
              ? "Not recorded"
              : `${summary.replySuccessRate.toLocaleString("en-IN", { maximumFractionDigits: 1 })}%`}
          </dd>
          <small>
            {count(summary.outcomes.sent)} sent ·{" "}
            {count(summary.outcomes.failed)} failed ·{" "}
            {count(summary.outcomes.unknown)} uncertain
          </small>
        </div>
        <div>
          <dt>Median reply time</dt>
          <dd>{formatDiagnosticDuration(summary.replyLatency.medianMs)}</dd>
          <small>
            95th percentile:{" "}
            {formatDiagnosticDuration(summary.replyLatency.p95Ms)} ·{" "}
            {count(summary.replyLatency.measuredReplies)} measured replies
          </small>
        </div>
        <div>
          <dt>
            Estimated AI cost{summary.costUnknownCalls ? " · partial" : ""}
          </dt>
          <dd
            className={
              summary.estimatedCostUsd === null ? "md-unavailable" : ""
            }
          >
            {formatDiagnosticCost(summary.estimatedCostUsd)}
          </dd>
          <small>
            {count(summary.costKnownCalls)} priced calls
            {summary.costUnknownCalls
              ? ` · ${count(summary.costUnknownCalls)} unpriced`
              : " · USD estimate"}
          </small>
        </div>
      </dl>
      <dl className="md-ai-performance">
        <div>
          <dt>Recorded AI requests</dt>
          <dd>
            {count(summary.calls.attempted)} attempted ·{" "}
            {count(summary.calls.notAttempted)} deferred ·{" "}
            {count(summary.calls.documents)} document calls
          </dd>
        </div>
        <div>
          <dt>AI request latency</dt>
          <dd>
            Median {formatDiagnosticDuration(summary.latency.medianMs)} · P95{" "}
            {formatDiagnosticDuration(summary.latency.p95Ms)}
          </dd>
        </div>
        <div>
          <dt>Expected outcomes</dt>
          <dd>
            {count(summary.outcomes.paused)} paused ·{" "}
            {count(summary.outcomes.suppressed)} skipped
          </dd>
        </div>
      </dl>
      <div className="md-usage-summary">
        <span>
          <b>
            {formatDiagnosticCount(
              knownUsage ? summary.tokens.inputTokens : null,
            )}
          </b>{" "}
          input tokens
        </span>
        <span>
          <b>
            {formatDiagnosticCount(
              knownUsage ? summary.tokens.outputTokens : null,
            )}
          </b>{" "}
          output tokens
        </span>
        <span>
          <b>
            {formatDiagnosticCount(
              knownUsage ? summary.tokens.cachedInputTokens : null,
            )}
          </b>{" "}
          cached input
        </span>
        <span>
          {count(summary.calls.continuations)} continuations ·{" "}
          {count(summary.calls.repairs)} repairs · {count(summary.retryEvents)}{" "}
          retries
        </span>
      </div>
      <p className="md-coverage">
        Performance covers the whole workspace for this period. Reply success
        uses sent, failed and uncertain outcomes; pauses, skipped messages and
        in-flight work are excluded. Usage{" "}
        {summary.tokens.unknownCalls
          ? `is partial: ${count(summary.tokens.unknownCalls)} attempted calls have no recorded token usage.`
          : knownUsage
            ? `is recorded for ${count(summary.tokens.knownCalls)} calls.`
            : "has not been recorded for any calls."}
        {summary.calls.failed ||
        summary.calls.unknown ||
        summary.calls.throttled
          ? ` ${count(summary.calls.failed)} failed · ${count(summary.calls.unknown)} uncertain · ${count(summary.calls.throttled)} throttled.`
          : ""}
      </p>
    </div>
  );
}

export function DiagnosticsActivityList({
  page,
  campaigns = [],
  contacts = [],
  selectedId = null,
  onSelect,
  renderDetail,
}: {
  page: LoanActivityPage;
  campaigns?: DiagnosticCampaign[];
  contacts?: DiagnosticContact[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  renderDetail?: (id: string) => React.ReactNode;
}) {
  if (!page.items.length)
    return (
      <p className="md-empty">No received messages match these filters.</p>
    );
  const campaignName = (id: string | null) =>
    id === null
      ? "No campaign attached"
      : (campaigns.find((campaign) => campaign.id === id)?.name ?? id);
  return (
    <div className="md-table-wrap">
      <table className="md-table md-activity-table">
        <thead>
          <tr>
            <th scope="col">Customer / campaign</th>
            <th scope="col">Channel</th>
            <th scope="col">Outcome</th>
            <th scope="col">Received · IST</th>
            <th scope="col">Processing</th>
            <th scope="col">
              <span className="md-sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {page.items.map((item) => {
            const outcome = diagnosticOutcome(item.status),
              expanded = selectedId === item.inboxId;
            const duration =
              item.measured && item.completedAt
                ? Math.max(
                    0,
                    Date.parse(item.completedAt) - Date.parse(item.receivedAt),
                  )
                : null;
            return (
              <ActivityRows
                key={item.inboxId}
                item={item}
                expanded={expanded}
                outcome={outcome}
                duration={duration}
                campaignName={campaignName(item.campaignId)}
                contactName={
                  item.contactId === null
                    ? "Unresolved customer"
                    : (contacts.find((contact) => contact.id === item.contactId)
                        ?.name ?? item.contactId)
                }
                onSelect={onSelect}
                renderDetail={renderDetail}
              />
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
function ActivityRows({
  item,
  expanded,
  outcome,
  duration,
  campaignName,
  contactName,
  onSelect,
  renderDetail,
}: {
  item: LoanActivityItem;
  expanded: boolean;
  outcome: ReturnType<typeof diagnosticOutcome>;
  duration: number | null;
  campaignName: string;
  contactName: string;
  onSelect?: (id: string) => void;
  renderDetail?: (id: string) => React.ReactNode;
}) {
  return (
    <>
      <tr className={expanded ? "md-selected-row" : ""}>
        <th scope="row">
          <button
            className="md-message-open"
            type="button"
            aria-expanded={expanded}
            aria-controls={`md-trace-${item.inboxId}`}
            onClick={() => onSelect?.(item.inboxId)}
          >
            <span className="md-message-label">{contactName}</span>
            <small>Message #{item.inboxId}</small>
            <span className="md-campaign-name" title={campaignName}>
              {campaignName}
            </span>
          </button>
        </th>
        <td>
          {item.accountId.startsWith("meta:") ? (
            "WhatsApp"
          ) : (
            <span className="md-simulated">Whap · simulated</span>
          )}
        </td>
        <td>
          <Badge tone={outcome.tone}>{outcome.label}</Badge>
          {item.reason && (
            <small className="md-safe-code" title={item.reason}>
              {item.reason}
            </small>
          )}
        </td>
        <td>
          <time dateTime={item.receivedAt}>{received(item.receivedAt)}</time>
        </td>
        <td>
          <span>
            {item.measured
              ? formatDiagnosticDuration(duration)
              : "Historical record"}
          </span>
          <small>
            {count(item.attempts)}{" "}
            {item.attempts === 1 ? "attempt" : "attempts"}
          </small>
        </td>
        <td>
          <button
            className="md-expand"
            type="button"
            aria-label={`${expanded ? "Hide" : "View"} processing details for message ${item.inboxId}`}
            aria-expanded={expanded}
            aria-controls={`md-trace-${item.inboxId}`}
            onClick={() => onSelect?.(item.inboxId)}
          >
            <Icon
              name={expanded ? "chevron-down" : "chevron-right"}
              size={18}
            />
          </button>
        </td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={6} className="md-trace-cell">
            <div id={`md-trace-${item.inboxId}`}>
              {renderDetail?.(item.inboxId)}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
function SelectedDiagnostic({
  inboxId,
  contacts,
  refreshVersion,
}: {
  inboxId: string;
  contacts: DiagnosticContact[];
  refreshVersion: number;
}) {
  const [reload, setReload] = useState(0);
  const state = useDiagnostics(
    inboxId,
    (signal) => readDiagnosticsDetail(inboxId, signal),
    refreshVersion + reload,
  );
  return state.error ? (
    <DiagnosticsError
      message={state.error}
      onRetry={() => setReload((value) => value + 1)}
    />
  ) : state.data ? (
    <DiagnosticTrace detail={state.data} contacts={contacts} />
  ) : (
    <p className="md-empty" role="status">
      Loading message timeline…
    </p>
  );
}
export function DiagnosticTrace({
  detail,
  contacts = [],
}: {
  detail: LoanActivityDetail;
  contacts?: DiagnosticContact[];
}) {
  const sorted = [...detail.events].sort(
    (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
  );
  const recorded = new Set(sorted.map((event) => event.stage));
  const missing = (
    Object.keys(stageNames) as LoanActivityEvent["stage"][]
  ).filter((stage) => stage !== "document" && !recorded.has(stage));
  return (
    <article
      className="md-trace"
      aria-label={`Processing details for message ${detail.activity.inboxId}`}
    >
      <div className="md-trace-heading">
        <h3>Processing timeline</h3>
        <Badge tone={detail.activity.measured ? "orange" : "neutral"}>
          {detail.activity.measured ? "Recorded events" : "Historical record"}
        </Badge>
      </div>
      <dl className="md-identities">
        <div>
          <dt>Contact</dt>
          <dd>
            {detail.activity.contactId === null ? (
              "Unresolved"
            ) : (
              <>
                <span>
                  {contacts.find(
                    (contact) => contact.id === detail.activity.contactId,
                  )?.name ?? "Contact"}
                </span>
                <code>{detail.activity.contactId}</code>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Lead</dt>
          <dd>{detail.activity.leadId ?? "Not attached"}</dd>
        </div>
        <div>
          <dt>Trace</dt>
          <dd>{detail.activity.traceId}</dd>
        </div>
      </dl>
      {sorted.length ? (
        <ol className="md-timeline">
          {sorted.map((event) => (
            <li key={event.id} className={`md-event md-event-${event.outcome}`}>
              <span className="md-event-dot" aria-hidden="true">
                <Icon
                  name={
                    event.outcome === "failed"
                      ? "x"
                      : event.outcome === "paused"
                        ? "pause"
                        : event.outcome === "retry"
                          ? "refresh"
                          : event.outcome === "succeeded"
                            ? "check"
                            : "clock"
                  }
                  size={13}
                />
              </span>
              <div>
                <strong>{stageNames[event.stage]}</strong>
                <span className="md-event-outcome">
                  {eventNames[event.outcome]}
                  {event.attempt !== null ? ` · attempt ${event.attempt}` : ""}
                </span>
                {event.errorCode && (
                  <code className="md-event-code">{event.errorCode}</code>
                )}
              </div>
              <div className="md-event-time">
                <time dateTime={event.occurredAt}>
                  {received(event.occurredAt, true)}
                </time>
                <span>
                  {event.stage === "queue" && event.outcome === "started"
                    ? "Wait time: "
                    : ""}
                  {formatDiagnosticDuration(event.durationMs)}
                </span>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <HistoricalTimeline detail={detail} />
      )}
      {sorted.length > 0 && missing.length > 0 && (
        <p className="md-coverage">
          Not recorded: {missing.map((stage) => stageNames[stage]).join(", ")}.
          Missing events do not confirm that a step ran.
        </p>
      )}
      {detail.truncated && (
        <p className="md-coverage">
          This trace reached the event limit. Some older events or calls are
          omitted.
        </p>
      )}
      <DiagnosticCalls
        calls={detail.calls}
        historical={!detail.activity.measured}
      />
    </article>
  );
}
function HistoricalTimeline({ detail }: { detail: LoanActivityDetail }) {
  const points = [
    ["Received", detail.activity.receivedAt],
    ["Admission saved", detail.historical.admittedAt],
    ["Context saved", detail.historical.contextBuiltAt],
    ["Tools completed", detail.historical.toolsCompletedAt],
    ["Send started", detail.historical.sendStartedAt],
    ["Reply sent", detail.historical.sentAt],
    [
      detail.historical.deliveryStatus
        ? `Delivery · ${detail.historical.deliveryStatus}`
        : "Delivery",
      detail.historical.deliveryAt,
    ],
  ].filter(
    (entry): entry is [string, string] =>
      entry[1] !== null && entry[1] !== undefined,
  );
  return (
    <>
      <p className="md-coverage">
        Detailed events were not captured. These are saved milestones; stage
        durations and token usage cannot be reconstructed.
      </p>
      <ol className="md-timeline md-historical-timeline">
        {points.map(([label, at]) => (
          <li key={`${label}:${at}`} className="md-event">
            <span className="md-event-dot" aria-hidden="true">
              <Icon name="clock" size={13} />
            </span>
            <div>
              <strong>{label}</strong>
              <span className="md-event-outcome">Saved milestone</span>
            </div>
            <div className="md-event-time">
              <time dateTime={at}>{received(at, true)}</time>
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}
export function DiagnosticCalls({
  calls,
  historical = false,
}: {
  calls: LoanActivityCall[];
  historical?: boolean;
}) {
  const attempted = calls.filter((call) => call.attempted).length;
  return (
    <section className="md-calls" aria-label="Physical AI requests">
      <div className="md-trace-heading">
        <div>
          <h3>Physical AI requests</h3>
          <p>
            {calls.length
              ? `${count(attempted)} attempted · ${count(calls.length - attempted)} deferred before a provider request`
              : "No AI requests recorded for this message."}
          </p>
        </div>
      </div>
      {calls.length ? (
        <div className="md-table-wrap">
          <table className="md-table md-call-table">
            <thead>
              <tr>
                <th scope="col">Call / model</th>
                <th scope="col">Outcome</th>
                <th scope="col">Started · IST</th>
                <th scope="col">Duration</th>
                <th scope="col">Input</th>
                <th scope="col">Output</th>
                <th scope="col">Cached input</th>
                <th scope="col">Est. cost · USD</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((call) => (
                <tr key={call.physicalCallId}>
                  <th scope="row">
                    <Badge
                      tone={
                        call.purpose.startsWith("document-")
                          ? "blue"
                          : call.purpose === "repair"
                            ? "orange"
                            : "neutral"
                      }
                    >
                      {diagnosticCallLabel(call)}
                    </Badge>
                    <small>
                      {call.provider} · {call.model}
                      {call.purpose === "continuation" &&
                      call.businessRound !== null
                        ? ` · round ${call.businessRound}`
                        : ""}
                    </small>
                  </th>
                  <td>
                    <Badge
                      tone={
                        call.status === "failed"
                          ? "red"
                          : call.status === "succeeded"
                            ? "green"
                            : call.status === "unknown"
                              ? "orange"
                              : "neutral"
                      }
                    >
                      {!call.attempted
                        ? "Deferred"
                        : call.status === "succeeded"
                          ? "Succeeded"
                          : call.status === "failed"
                            ? "Failed"
                            : call.status === "unknown"
                              ? "Uncertain"
                              : "Throttled"}
                    </Badge>
                    {call.errorCode && (
                      <small className="md-safe-code">
                        {call.errorCode}
                        {call.httpStatus !== null
                          ? ` · HTTP ${call.httpStatus}`
                          : ""}
                      </small>
                    )}
                  </td>
                  <td>
                    <time dateTime={call.startedAt}>
                      {received(call.startedAt, true)}
                    </time>
                  </td>
                  <td>{formatDiagnosticDuration(call.durationMs)}</td>
                  <td className={!call.usage ? "md-unavailable" : ""}>
                    {formatDiagnosticCount(call.usage?.inputTokens ?? null)}
                  </td>
                  <td className={!call.usage ? "md-unavailable" : ""}>
                    {formatDiagnosticCount(call.usage?.outputTokens ?? null)}
                  </td>
                  <td className={!call.usage ? "md-unavailable" : ""}>
                    {formatDiagnosticCount(
                      call.usage?.cachedInputTokens ?? null,
                    )}
                  </td>
                  <td
                    className={
                      call.estimatedCostUsd === null ? "md-unavailable" : ""
                    }
                  >
                    {formatDiagnosticCost(call.estimatedCostUsd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        historical && (
          <p className="md-coverage">
            Historical requests have no physical-call measurements.
          </p>
        )
      )}
      <p className="md-coverage">
        Tokens come from the provider response. Missing usage stays unrecorded;
        costs are estimates when model pricing is available.
      </p>
    </section>
  );
}
