import { useEffect, useId, useRef, useState } from "react";
import type {
  LoanMessagingMetrics,
  LoanMessagingMetricsChannel,
  LoanMessagingMetricsPeriod,
} from "@durbash/contracts";
import { useStaff } from "./Staff";
import { useWorkspaceActions } from "./WorkspaceActions";
import { loanPageHref, useLoanLocation } from "./navigation";
import { readMessagingMetrics } from "./messaging-metrics-api";
import {
  dashboardFilterHref,
  messagingChannel,
} from "./messaging-metrics-filters";
import { Badge, Icon } from "./ui";
import "./MessagingActivity.css";

const number = (value: number) => value.toLocaleString("en-IN");
const percentage = (value: number | null) =>
  value === null
    ? null
    : `${value.toLocaleString("en-IN", { maximumFractionDigits: 1 })}%`;
const periodLabel = (period: LoanMessagingMetricsPeriod) =>
  period === "today"
    ? "Today"
    : period === "7d"
      ? "Last 7 days"
      : "Last 30 days";
const dateLabel = (value: string, full = false) =>
  new Date(value).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    ...(full ? { year: "numeric" } : {}),
  });
const dayLabel = (value: string, full = false) =>
  dateLabel(`${value}T00:00:00+05:30`, full);

interface MetricsState {
  queryKey: string;
  metrics: LoanMessagingMetrics | null;
  error: string;
  loading: boolean;
}
export function MessagingActivity({
  campaignId,
  period,
  refreshVersion,
}: {
  campaignId: string;
  period: LoanMessagingMetricsPeriod;
  refreshVersion: number;
}) {
  const workspace = useWorkspaceActions();
  const staff = useStaff();
  const { params } = useLoanLocation();
  const channel =
    messagingChannel(params.get("messagingChannel")) ??
    workspace?.capabilities?.channel ??
    null;
  const token = workspace?.token ?? "";
  const ready = !!workspace?.ready && !!token && !!channel;
  const queryKey = JSON.stringify([token, campaignId, period, channel, ready]);
  const [retryVersion, setRetryVersion] = useState(0);
  const [state, setState] = useState<MetricsState>({
    queryKey,
    metrics: null,
    error: "",
    loading: ready,
  });
  useEffect(() => {
    if (!ready || !channel) return;
    let active = true;
    let controller: AbortController | null = null;
    let inFlight = false;
    setState({ queryKey, metrics: null, error: "", loading: true });
    const load = async () => {
      if (inFlight || !active || document.visibilityState === "hidden") return;
      inFlight = true;
      controller = new AbortController();
      const request = controller;
      setState((current) => ({
        queryKey,
        metrics: current.queryKey === queryKey ? current.metrics : null,
        error: "",
        loading: true,
      }));
      try {
        const metrics = await readMessagingMetrics(
          token,
          { campaignId, period, channel },
          request.signal,
        );
        if (active && !request.signal.aborted)
          setState({ queryKey, metrics, error: "", loading: false });
      } catch (error) {
        if (active && !request.signal.aborted)
          setState({
            queryKey,
            metrics: null,
            error:
              error instanceof Error
                ? error.message
                : "Message activity could not be loaded. Refresh to try again.",
            loading: false,
          });
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    const visible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [
    campaignId,
    channel,
    period,
    queryKey,
    ready,
    refreshVersion,
    retryVersion,
    token,
  ]);
  // Never show numbers belonging to the previous campaign, period or session.
  const visible =
    state.queryKey === queryKey && ready
      ? state
      : { metrics: null, error: "", loading: ready };
  const unavailableMessage = !workspace
    ? "Message activity is available in a connected workspace. This demo has no recorded messaging history."
    : !workspace.ready || !token
      ? "Waiting for the workspace connection to load message activity…"
      : !channel
        ? workspace.capabilityStatus === "loading"
          ? "Loading workspace messaging settings…"
          : "Select a channel to view its recorded message activity."
        : "";
  return (
    <MessagingActivityPanel
      metrics={visible.metrics}
      loading={visible.loading}
      error={visible.error}
      unavailableMessage={unavailableMessage}
      channel={channel}
      period={period}
      owner={staff?.session.user.role === "OWNER"}
      onRetry={ready ? () => setRetryVersion((value) => value + 1) : undefined}
      onChannelChange={
        workspace
          ? (value) => {
              window.location.hash = dashboardFilterHref(
                params,
                "messagingChannel",
                value,
              );
            }
          : undefined
      }
    />
  );
}

export function MessagingActivityPanel({
  metrics,
  loading,
  error,
  unavailableMessage = "",
  channel,
  period,
  owner = false,
  onRetry,
  onChannelChange,
}: {
  metrics: LoanMessagingMetrics | null;
  loading: boolean;
  error: string;
  unavailableMessage?: string;
  channel: LoanMessagingMetricsChannel | null;
  period: LoanMessagingMetricsPeriod;
  owner?: boolean;
  onRetry?: () => void;
  onChannelChange?: (value: LoanMessagingMetricsChannel) => void;
}) {
  const receiptCoverage =
    metrics && metrics.totals.sent > 0
      ? percentage(
          (metrics.totals.receiptsObserved / metrics.totals.sent) * 100,
        )
      : null;
  const noActivity =
    metrics?.totals.sent === 0 && metrics.totals.received === 0;
  return (
    <section
      className="ln-panel ma-panel"
      aria-labelledby="dashboard-messaging-title"
      aria-busy={loading}
    >
      <header className="ma-heading">
        <div className="ma-heading-main">
          <span className="ma-heading-icon">
            <Icon name="messages" size={20} />
          </span>
          <div>
            <div className="ma-title-row">
              <h2 id="dashboard-messaging-title">WhatsApp activity</h2>
              {channel === "whap" && <Badge tone="orange">Simulated</Badge>}
            </div>
            <p>
              {periodLabel(period)}
              {metrics &&
                ` · ${dateLabel(metrics.from)}${period === "today" ? "" : ` – ${dateLabel(metrics.to)}`}`}
              {" · IST"}
              {loading && metrics ? " · Refreshing…" : ""}
            </p>
          </div>
        </div>
        {onChannelChange && (
          <label className="ma-channel">
            Channel
            <select
              aria-label="Message activity channel"
              value={channel ?? ""}
              onChange={(event) =>
                onChannelChange(
                  event.target.value as LoanMessagingMetricsChannel,
                )
              }
            >
              {!channel && (
                <option value="" disabled>
                  Select channel
                </option>
              )}
              <option value="whatsapp-cloud">WhatsApp</option>
              <option value="whap">Whap test</option>
            </select>
          </label>
        )}
      </header>
      {!metrics && (
        <div
          className={`ma-state${error ? " ma-error" : ""}`}
          role={error ? "alert" : "status"}
        >
          <Icon name={error ? "info" : "messages"} size={23} />
          <div>
            <strong>
              {error
                ? "Message activity unavailable"
                : loading
                  ? "Loading message activity…"
                  : "Connect to see message activity"}
            </strong>
            {error || unavailableMessage ? (
              <p>{error || unavailableMessage}</p>
            ) : null}
          </div>
          {error && onRetry && (
            <button
              type="button"
              className="ln-button-secondary"
              onClick={onRetry}
            >
              Try again
            </button>
          )}
        </div>
      )}
      {metrics && (
        <>
          <div className="ma-kpis" aria-label="Message activity KPIs">
            <div className="ma-kpi">
              <span>
                Sent <Icon name="send" size={16} />
              </span>
              <strong>{number(metrics.totals.sent)}</strong>
              <p>
                {number(metrics.totals.leadsReached)}{" "}
                {metrics.totals.leadsReached === 1 ? "lead" : "leads"} reached
              </p>
            </div>
            <div className="ma-kpi">
              <span>
                Delivered <Icon name="check-check" size={16} />
              </span>
              <strong
                className={
                  metrics.totals.delivered === null
                    ? "ma-unavailable"
                    : undefined
                }
              >
                {metrics.totals.delivered === null
                  ? "Unavailable"
                  : number(metrics.totals.delivered)}
              </strong>
              <p>
                {metrics.totals.delivered === null
                  ? "Provider receipts unavailable"
                  : metrics.totals.deliveryRate === null
                    ? "No sends in this period"
                    : `${percentage(metrics.totals.deliveryRate)} delivery rate`}
              </p>
            </div>
            <div className="ma-kpi">
              <span>
                Leads who replied <Icon name="users" size={16} />
              </span>
              <strong>{number(metrics.totals.leadsReplied)}</strong>
              <p>
                {metrics.totals.replyRate === null
                  ? "No reached leads in this period"
                  : `${percentage(metrics.totals.replyRate)} of reached leads`}
              </p>
            </div>
            <div className="ma-kpi">
              <span>
                Failed messages <Icon name="info" size={16} />
              </span>
              <strong
                className={
                  metrics.totals.failed === null ? "ma-unavailable" : undefined
                }
              >
                {metrics.totals.failed === null
                  ? "Unavailable"
                  : number(metrics.totals.failed)}
              </strong>
              <p>
                {metrics.totals.failed === null
                  ? "Provider receipts unavailable"
                  : receiptCoverage === null
                    ? "No sends in this period"
                    : `${receiptCoverage} receipt coverage`}
              </p>
            </div>
          </div>
          <div className="ma-chart-area">
            <div className="ma-chart-heading">
              <h3>Daily message volume</h3>
              <div className="ma-legend">
                <span>
                  <i className="ma-sent" />
                  Sent
                </span>
                <span>
                  <i className="ma-received" />
                  Received <strong>{number(metrics.totals.received)}</strong>
                </span>
              </div>
            </div>
            {noActivity && (
              <p className="ma-no-activity">
                No recorded messages in this period.
              </p>
            )}
            <MessagingTrend trend={metrics.trend} />
          </div>
          <div className="ma-breakdown" aria-label="Sent message breakdown">
            <span>Sent by type</span>
            <dl>
              <div>
                <dt>Opening</dt>
                <dd>{number(metrics.breakdown.opening)}</dd>
              </div>
              <div>
                <dt>Follow-ups</dt>
                <dd>{number(metrics.breakdown.followUp)}</dd>
              </div>
              <div>
                <dt>AI replies</dt>
                <dd>{number(metrics.breakdown.aiReply)}</dd>
              </div>
              <div>
                <dt>Advisor replies</dt>
                <dd>{number(metrics.breakdown.advisorReply)}</dd>
              </div>
            </dl>
          </div>
          <p className="ma-footnote">
            {metrics.simulated
              ? "Whap test activity is simulated; delivery and failure confirmations are unavailable."
              : "Recorded sends and provider confirmations. Sends without a confirmation may still be pending."}{" "}
            Reply rate counts reached leads who responded after a send in this
            period.
          </p>
          <footer className="ma-queue">
            <div className="ma-queue-heading">
              <strong>
                <Icon name="clock" size={14} />
                Current queue
              </strong>
              <span>Independent of the date filter</span>
            </div>
            <dl>
              <div>
                <dt>Waiting</dt>
                <dd>{number(metrics.queue.waiting)}</dd>
              </div>
              <div>
                <dt>Processing</dt>
                <dd>{number(metrics.queue.processing)}</dd>
              </div>
              <div>
                <dt>Processing failures</dt>
                <dd
                  className={
                    metrics.queue.failed > 0 ? "ma-warning" : undefined
                  }
                >
                  {number(metrics.queue.failed)}
                </dd>
              </div>
              <div>
                <dt>Uncertain delivery</dt>
                <dd
                  className={
                    metrics.queue.uncertain > 0 ? "ma-warning" : undefined
                  }
                >
                  {number(metrics.queue.uncertain)}
                </dd>
              </div>
            </dl>
            <a
              href={
                owner
                  ? loanPageHref("Settings", { tab: "messaging" })
                  : loanPageHref("Inbox")
              }
            >
              {owner ? "Review messaging" : "Open inbox"}
              <Icon name="arrow-right" size={13} />
            </a>
          </footer>
        </>
      )}
    </section>
  );
}

export function MessagingTrend({
  trend,
}: {
  trend: LoanMessagingMetrics["trend"];
}) {
  const id = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      const measuredWidth = container.getBoundingClientRect().width;
      if (measuredWidth > 0) setWidth(Math.max(220, Math.round(measuredWidth)));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  const left = 33;
  const right = 10;
  const top = 12;
  const bottom = 121;
  const maximum = Math.max(
    1,
    ...trend.flatMap((item) => [item.sent, item.received]),
  );
  const x = (index: number) =>
    trend.length > 1
      ? left + (index / (trend.length - 1)) * (width - left - right)
      : (left + width - right) / 2;
  const y = (value: number) => bottom - (value / maximum) * (bottom - top);
  const line = (key: "sent" | "received") =>
    trend
      .map(
        (item, index) =>
          `${index === 0 ? "M" : "L"}${x(index)},${y(item[key])}`,
      )
      .join(" ");
  const ticks = [...new Set([0, Math.ceil(maximum / 2), maximum])];
  const dateIndices = [
    ...new Set([0, Math.floor((trend.length - 1) / 2), trend.length - 1]),
  ];
  return (
    <div className="ma-trend" ref={containerRef}>
      <svg
        viewBox={`0 0 ${width} 150`}
        role="img"
        aria-labelledby={`${id}-title ${id}-description`}
      >
        <title id={`${id}-title`}>Sent and received messages by day</title>
        <desc id={`${id}-description`}>
          Daily counts in Indian Standard Time. Exact counts are available in
          the data table below.
        </desc>
        {ticks.map((tick, index) => (
          <g key={index} className="ma-grid-line">
            <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} />
            <text x={left - 8} y={y(tick) + 3} textAnchor="end">
              {number(tick)}
            </text>
          </g>
        ))}
        <path d={line("sent")} className="ma-line ma-line-sent" />
        <path d={line("received")} className="ma-line ma-line-received" />
        {trend.map((item, index) => (
          <g key={item.date}>
            <title>
              {`${dayLabel(item.date, true)}: ${number(item.sent)} sent, ${number(item.received)} received`}
            </title>
            <circle
              cx={x(index)}
              cy={y(item.sent)}
              r={trend.length === 1 ? 4 : 2.5}
              className="ma-dot-sent"
            />
            <circle
              cx={x(index)}
              cy={y(item.received)}
              r={trend.length === 1 ? 6 : 4.5}
              className="ma-dot-received"
            />
            <circle
              cx={x(index)}
              cy={y(Math.max(item.sent, item.received))}
              r="8"
              fill="transparent"
            />
          </g>
        ))}
        {dateIndices.map((index) =>
          trend[index] ? (
            <text
              className="ma-date-tick"
              key={index}
              x={x(index)}
              y="143"
              textAnchor={
                trend.length === 1
                  ? "middle"
                  : index === 0
                    ? "start"
                    : index === trend.length - 1
                      ? "end"
                      : "middle"
              }
            >
              {dayLabel(trend[index].date)}
            </text>
          ) : null,
        )}
      </svg>
      <details className="ma-trend-data">
        <summary>View daily counts</summary>
        <div className="ma-trend-table-wrap">
          <table>
            <caption>Daily message volume · IST</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Sent</th>
                <th scope="col">Received</th>
              </tr>
            </thead>
            <tbody>
              {trend.map((item) => (
                <tr key={item.date}>
                  <th scope="row">{dayLabel(item.date, true)}</th>
                  <td>{number(item.sent)}</td>
                  <td>{number(item.received)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
