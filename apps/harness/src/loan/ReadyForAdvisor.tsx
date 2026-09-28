import { useEffect, useState } from "react";
import { useHistoryMode } from "./ConversationHistory";
import { useWorkspaceActions } from "./WorkspaceActions";
import { Avatar, Badge, EmptyState, Icon } from "./ui";
import type { LoanData } from "./types";
import { waitingTime } from "./human-reply-queue";
import {
  changeAdvisorQueueOptions,
  deriveDemoAdvisorQueue,
  initialAdvisorQueueOptions,
  type AdvisorQueue,
  type AdvisorQueueOptions,
  type AdvisorQueueSort,
  type AdvisorSentimentFilter,
} from "./advisor-queue";
import { useAdvisorQueue } from "./useAdvisorQueue";
import "./ReadyForAdvisor.css";

interface ReadyForAdvisorProps {
  data: LoanData;
  onOpen: (contactId: string, leadId: string) => void;
}
interface QueueControls {
  options: AdvisorQueueOptions;
  onOptions: (
    change: Partial<Pick<AdvisorQueueOptions, "sort" | "sentiment">>,
  ) => void;
  onPage: (offset: number) => void;
}
export function ReadyForAdvisor({ data, onOpen }: ReadyForAdvisorProps) {
  const mode = useHistoryMode();
  const actions = useWorkspaceActions();
  return (
    <AdvisorQueueController
      key={`${mode}:${actions?.token ?? ""}`}
      data={data}
      onOpen={onOpen}
      demo={mode === "demo"}
      token={actions?.token ?? ""}
    />
  );
}
function AdvisorQueueController({
  data,
  onOpen,
  demo,
  token,
}: ReadyForAdvisorProps & { demo: boolean; token: string }) {
  const [options, setOptions] = useState(initialAdvisorQueueOptions);
  const controls: QueueControls = {
    options,
    onOptions: (change) =>
      setOptions((current) => changeAdvisorQueueOptions(current, change)),
    onPage: (offset) => setOptions((current) => ({ ...current, offset })),
  };
  return demo ? (
    <DemoQueue data={data} onOpen={onOpen} {...controls} />
  ) : (
    <ServerQueue
      key={`${options.sort}:${options.sentiment}:${options.offset}`}
      token={token}
      onOpen={onOpen}
      {...controls}
    />
  );
}
function DemoQueue({
  data,
  onOpen,
  ...controls
}: ReadyForAdvisorProps & QueueControls) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <AdvisorQueuePanel
      {...controls}
      queue={deriveDemoAdvisorQueue(data, controls.options, now)}
      loading={false}
      error=""
      onRefresh={() => setNow(Date.now())}
      onOpen={onOpen}
      demo
    />
  );
}
function ServerQueue({
  token,
  onOpen,
  ...controls
}: QueueControls & { token: string; onOpen: ReadyForAdvisorProps["onOpen"] }) {
  const state = useAdvisorQueue(token, controls.options);
  return (
    <AdvisorQueuePanel
      {...controls}
      {...state}
      onRefresh={state.refresh}
      onOpen={onOpen}
    />
  );
}
function label(value: string | null): string {
  if (!value) return "Not assessed";
  const text = value.replaceAll("_", " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
function readyDate(value: string): string {
  return `${new Date(value).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  })} IST`;
}
export function AdvisorQueuePanel({
  queue,
  error,
  loading,
  onRefresh,
  onOpen,
  options,
  onOptions,
  onPage,
  demo = false,
}: QueueControls & {
  queue: AdvisorQueue | null;
  error: string;
  loading: boolean;
  onRefresh: () => void;
  onOpen: ReadyForAdvisorProps["onOpen"];
  demo?: boolean;
}) {
  const items = queue?.items ?? [];
  const now = queue ? Date.parse(queue.asOf) : Date.now();
  return (
    <section
      className="ln-panel aq-panel"
      aria-labelledby="advisor-queue-title"
      aria-busy={loading}
    >
      <header className="aq-heading">
        <div className="aq-heading-main">
          <span className="aq-heading-icon">
            <Icon name="user" size={20} />
          </span>
          <div>
            <h2 id="advisor-queue-title">
              Ready for advisor{" "}
              {queue && <span className="aq-count">{queue.total}</span>}
            </h2>
            <p>
              Leads at their campaign’s marked funnel stage, ready for your
              team’s next step.
            </p>
          </div>
        </div>
        <button
          type="button"
          className="ln-button-secondary"
          disabled={loading}
          onClick={onRefresh}
        >
          {loading && queue ? "Refreshing…" : "Refresh"}
        </button>
      </header>
      <div className="aq-controls">
        <label>
          Sort by
          <select
            aria-label="Sort leads ready for advisor"
            value={options.sort}
            onChange={(event) =>
              onOptions({ sort: event.target.value as AdvisorQueueSort })
            }
          >
            <option value="oldest">Oldest waiting first</option>
            <option value="newest">Newest ready first</option>
            <option value="intent">Strongest intent first</option>
          </select>
        </label>
        <label>
          Sentiment
          <select
            aria-label="Filter advisor queue by sentiment"
            value={options.sentiment}
            onChange={(event) =>
              onOptions({
                sentiment: event.target.value as AdvisorSentimentFilter,
              })
            }
          >
            <option value="all">All sentiments</option>
            <option value="POSITIVE">Positive</option>
            <option value="NEUTRAL">Neutral</option>
            <option value="NEGATIVE">Negative</option>
            <option value="UNCERTAIN">Uncertain</option>
            <option value="UNASSESSED">Not assessed</option>
          </select>
        </label>
        <span className="aq-controls-note">
          Waiting time starts when the lead enters the stage.
        </span>
      </div>
      {demo && (
        <p className="aq-mode-note">
          Demo queue · stage readiness uses this workspace. Intent and sentiment
          are not assessed here.
        </p>
      )}
      {error && (
        <div className="aq-error" role="alert">
          <strong>
            {queue ? "Queue may be out of date" : "Unable to load this queue"}
          </strong>
          <p>{error}</p>
        </div>
      )}
      {!queue && loading && (
        <div className="aq-loading" role="status">
          Loading leads ready for an advisor…
        </div>
      )}
      {queue && items.length > 0 && (
        <div className="aq-list">
          {items.map((item) => (
            <article className="aq-row" key={item.id}>
              <div className="aq-customer">
                <Avatar name={item.contactName} small />
                <div>
                  <strong>{item.contactName}</strong>
                  <span>{item.campaignName}</span>
                </div>
              </div>
              <div className="aq-stage">
                <span className="aq-field-label">Funnel stage</span>
                <span>{item.stage}</span>
              </div>
              <div className="aq-wait">
                <span className="aq-field-label">Ready since</span>
                {item.readySince ? (
                  <>
                    <time dateTime={item.readySince}>
                      {readyDate(item.readySince)}
                    </time>
                    <strong>{waitingTime(item.readySince, now)} waiting</strong>
                  </>
                ) : (
                  <span className="aq-unassessed">Date not recorded</span>
                )}
              </div>
              <div className="aq-signals">
                <span className="aq-field-label">Latest intent</span>
                <span className="aq-intent">{label(item.intent)}</span>
                {item.intent && item.intentPriority === "UNASSESSED" && (
                  <span className="aq-analysis">
                    Intent priority not assessed
                  </span>
                )}
                <div className="aq-sentiment">
                  <span className="aq-field-label">Sentiment</span>
                  <Badge
                    tone={
                      item.sentiment === "NEGATIVE"
                        ? "orange"
                        : item.sentiment === "POSITIVE"
                          ? "green"
                          : "neutral"
                    }
                  >
                    {label(item.sentiment)}
                  </Badge>
                </div>
                {item.analysisAt && (
                  <span
                    className="aq-analysis"
                    title={`Latest analysis: ${readyDate(item.analysisAt)}`}
                  >
                    Assessed {readyDate(item.analysisAt)}
                  </span>
                )}
              </div>
              <div className="aq-advisor">
                <span className="aq-field-label">Advisor</span>
                <span>{item.advisor || "Unassigned"}</span>
              </div>
              <button
                type="button"
                className="ln-button-secondary aq-open"
                onClick={() => onOpen(item.contactId, item.leadId)}
                aria-label={`Open WhatsApp for ${item.contactName}`}
              >
                <Icon name="messages" size={15} /> Open WhatsApp
              </button>
            </article>
          ))}
        </div>
      )}
      {queue && !items.length && !error && (
        <EmptyState
          title={
            queue.offset > 0
              ? "No leads on this page"
              : options.sentiment !== "all"
                ? "No leads match this sentiment"
                : "No leads ready for an advisor"
          }
          description={
            queue.offset > 0
              ? "The queue changed. Return to the previous page or refresh."
              : options.sentiment !== "all"
                ? "Choose All sentiments to see every ready lead."
                : "Mark a stage as Ready for advisor in Funnels. Active campaign leads appear here when they reach that stage."
          }
        />
      )}
      {queue && (
        <footer className="aq-footer">
          <span>
            {queue.total
              ? items.length
                ? `${queue.offset + 1}–${queue.offset + items.length} of ${queue.total}`
                : `0 shown · ${queue.total} ready`
              : "0 leads ready"}{" "}
            · Leads leave this queue when they move out of the marked stage or
            close.
          </span>
          {(queue.offset > 0 || queue.hasMore) && (
            <div className="aq-pagination">
              <button
                type="button"
                className="ln-button-secondary"
                disabled={loading || queue.offset === 0}
                onClick={() => onPage(Math.max(0, queue.offset - queue.limit))}
              >
                Previous
              </button>
              <button
                type="button"
                className="ln-button-secondary"
                disabled={loading || !queue.hasMore}
                onClick={() => onPage(queue.offset + queue.limit)}
              >
                Next
              </button>
            </div>
          )}
        </footer>
      )}
    </section>
  );
}
