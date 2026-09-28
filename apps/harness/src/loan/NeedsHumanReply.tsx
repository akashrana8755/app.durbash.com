import { useEffect, useState } from "react";
import { useHistoryMode } from "./ConversationHistory";
import { useWorkspaceActions } from "./WorkspaceActions";
import { Avatar, Badge, EmptyState, Icon } from "./ui";
import type { LoanData } from "./types";
import {
  deriveDemoHumanReplyQueue,
  waitingTime,
  type HumanReplyQueue,
} from "./human-reply-queue";
import { useHumanReplyQueue } from "./useHumanReplyQueue";
import "./NeedsHumanReply.css";

interface NeedsHumanReplyProps {
  data: LoanData;
  onOpen: (contactId: string, leadId: string) => void;
}
export function NeedsHumanReply({ data, onOpen }: NeedsHumanReplyProps) {
  const mode = useHistoryMode();
  const actions = useWorkspaceActions();
  return mode === "demo" ? (
    <DemoQueue data={data} onOpen={onOpen} />
  ) : (
    <ServerQueue
      key={actions?.token ?? ""}
      token={actions?.token ?? ""}
      onOpen={onOpen}
    />
  );
}
function DemoQueue({ data, onOpen }: NeedsHumanReplyProps) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <HumanReplyQueuePanel
      queue={deriveDemoHumanReplyQueue(data, now)}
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
}: {
  token: string;
  onOpen: NeedsHumanReplyProps["onOpen"];
}) {
  const [offset, setOffset] = useState(0);
  return (
    <ServerQueuePage
      key={offset}
      token={token}
      offset={offset}
      onPage={setOffset}
      onOpen={onOpen}
    />
  );
}
function ServerQueuePage({
  token,
  offset,
  onPage,
  onOpen,
}: {
  token: string;
  offset: number;
  onPage: (offset: number) => void;
  onOpen: NeedsHumanReplyProps["onOpen"];
}) {
  const state = useHumanReplyQueue(token, offset);
  return (
    <HumanReplyQueuePanel
      {...state}
      onRefresh={state.refresh}
      onOpen={onOpen}
      onPage={onPage}
    />
  );
}
export function HumanReplyQueuePanel({
  queue,
  error,
  loading,
  onRefresh,
  onOpen,
  onPage,
  demo = false,
}: {
  queue: HumanReplyQueue | null;
  error: string;
  loading: boolean;
  onRefresh: () => void;
  onOpen: NeedsHumanReplyProps["onOpen"];
  onPage?: (offset: number) => void;
  demo?: boolean;
}) {
  const now = queue ? Date.parse(queue.asOf) : Date.now();
  // Preserve server ordering across pagination. Demo data is ordered when derived.
  const items = queue?.items ?? [];
  return (
    <section
      className="ln-panel hr-panel"
      aria-labelledby="human-reply-title"
      aria-busy={loading}
    >
      <header className="hr-heading">
        <div className="hr-heading-main">
          <span className="hr-heading-icon">
            <Icon name="messages" size={20} />
          </span>
          <div>
            <h2 id="human-reply-title">
              Needs a human reply{" "}
              {queue && <span className="hr-count">{queue.total}</span>}
            </h2>
            <p>
              Uncertain deliveries first, then overdue replies and longest
              waits.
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
      {demo && (
        <p className="hr-mode-note">
          Demo queue · derived from this workspace’s open reply tasks.
        </p>
      )}
      {error && (
        <div className="hr-error" role="alert">
          <strong>
            {queue ? "Queue may be out of date" : "Unable to load this queue"}
          </strong>
          <p>{error}</p>
        </div>
      )}
      {!queue && loading && (
        <div className="hr-loading" role="status">
          <span className="hr-loading-dot" /> Loading customers who need a
          reply…
        </div>
      )}
      {queue && items.length > 0 && (
        <div className="hr-list">
          {items.map((item) => (
            <article
              className={`hr-row${item.overdue ? " hr-row-overdue" : ""}`}
              key={item.id}
            >
              <div className="hr-customer">
                <Avatar name={item.contactName} small />
                <div>
                  <strong>{item.contactName}</strong>
                  <span>{item.campaignName}</span>
                </div>
              </div>
              <div className="hr-reason">
                <span className="hr-field-label">Reason</span>
                <p>{item.reason}</p>
                <div className="hr-row-badges">
                  <Badge
                    tone={item.category === "REPLY_FAILED" ? "red" : "orange"}
                  >
                    {item.category === "CUSTOMER_REQUEST"
                      ? "Customer requested"
                      : item.category === "AI_HANDOFF"
                        ? "AI handoff"
                        : "Reply failed"}
                  </Badge>
                  {item.reconciliationRequired && (
                    <Badge tone="red">Delivery needs reconciliation</Badge>
                  )}
                  {item.processingBlocked && (
                    <Badge tone="orange">Processing needs recovery</Badge>
                  )}
                </div>
                {item.reconciliationRequired ? (
                  <p className="hr-recovery-note">
                    Check delivery status before sending again; an owner must
                    reconcile it.
                  </p>
                ) : item.category === "REPLY_FAILED" ? (
                  <p className="hr-recovery-note">
                    {item.processingBlocked
                      ? "Review the failed run and recover processing before retrying. It stays here until recovery succeeds."
                      : "Check the failure before retrying the reply. It stays here until delivery is resolved."}
                  </p>
                ) : null}
              </div>
              <div className="hr-wait">
                <span className="hr-field-label">Waiting</span>
                <strong
                  title={`Since ${new Date(item.waitingSince).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`}
                >
                  {waitingTime(item.waitingSince, now)}
                </strong>
                {item.overdue && <Badge tone="red">Overdue</Badge>}
              </div>
              <div className="hr-advisor">
                <span className="hr-field-label">Advisor</span>
                <span>{item.advisor || "Unassigned"}</span>
              </div>
              <button
                type="button"
                className="ln-button-secondary hr-open"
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
              ? "No customers on this page"
              : "No human replies waiting"
          }
          description={
            queue.offset > 0
              ? "The queue changed. Return to the previous page or refresh."
              : "Customers who request an advisor, need an AI handoff, or have a failed reply will appear here."
          }
        />
      )}
      {queue && (
        <footer className="hr-footer">
          <span>
            {queue.total
              ? items.length
                ? `${queue.offset + 1}–${queue.offset + items.length} of ${queue.total}`
                : `0 shown · ${queue.total} waiting`
              : "0 customers waiting"}{" "}
            · Opening or taking over keeps the item here. Confirmed replies
            resolve pending customer requests.
          </span>
          {onPage && (queue.offset > 0 || queue.hasMore) && (
            <div className="hr-pagination">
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
