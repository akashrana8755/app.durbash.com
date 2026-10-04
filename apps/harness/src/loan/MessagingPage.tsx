import { useEffect, useRef, useState } from "react";
import { useStaff } from "./Staff";
import { Badge, Icon, PageHeader } from "./ui";
import {
  readMessagingHealth,
  readMessagingFailures,
  retryMessagingFailure,
  type MessagingHealth,
  type MessagingFailure,
  type MessagingFailuresPage,
} from "./messaging-api";
import "./MessagingPage.css";
import {
  MessagingDiagnostics,
  type DiagnosticCampaign,
  type DiagnosticContact,
} from "./MessagingDiagnostics";

const number = (value: number) => value.toLocaleString("en-IN");
const age = (seconds: number) =>
  seconds < 60
    ? `${Math.floor(seconds)} sec`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)} min`
      : `${Math.floor(seconds / 3600)} hr ${Math.floor((seconds % 3600) / 60)} min`;
const received = (value: string) =>
  new Date(value).toLocaleString("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  });

export function MessagingPage({
  campaigns = [],
  contacts = [],
}: {
  campaigns?: DiagnosticCampaign[];
  contacts?: DiagnosticContact[];
}) {
  const staff = useStaff();
  return staff?.session.user.role === "OWNER" ? (
    <OwnerMessagingPage campaigns={campaigns} contacts={contacts} />
  ) : null;
}

function OwnerMessagingPage({
  campaigns,
  contacts,
}: {
  campaigns: DiagnosticCampaign[];
  contacts: DiagnosticContact[];
}) {
  const [health, setHealth] = useState<MessagingHealth | null>(null);
  const [failures, setFailures] = useState<MessagingFailuresPage | null>(null);
  const [after, setAfter] = useState<string | null>(null);
  const [history, setHistory] = useState<(string | null)[]>([]);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<MessagingFailure | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let active = false;
    const refresh = async () => {
      if (active || document.visibilityState === "hidden") return;
      active = true;
      try {
        const [current, page] = await Promise.all([
          readMessagingHealth(controller.signal),
          readMessagingFailures(after, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setHealth(current);
        setFailures(page);
        setError("");
      } catch (caught) {
        if (!controller.signal.aborted)
          setError(
            caught instanceof Error
              ? caught.message
              : "Messaging status is unavailable.",
          );
      } finally {
        active = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    setLoading(true);
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 15_000);
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [after, reload]);
  const retry = async () => {
    if (!selected || !reason.trim() || saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await retryMessagingFailure(selected, reason);
      if (!mounted.current) return;
      setNotice(
        selected.state === "UNKNOWN"
          ? "Reconciled delivery released. Later messages can continue processing."
          : "Message queued for another processing attempt.",
      );
      setSelected(null);
      setReason("");
      setReload((value) => value + 1);
    } catch (caught) {
      if (mounted.current)
        setError(
          caught instanceof Error
            ? caught.message
            : "This message could not be released.",
        );
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  const attention = Boolean(
    health &&
    (health.queue.deadLetter ||
      health.queue.unknown ||
      health.queue.oldestPendingAgeSeconds >= 120),
  );
  return (
    <div className="ln-staff-page ln-messaging-page">
      <PageHeader
        eyebrow="SETTINGS"
        title="Messaging"
        description="Trace message processing, review AI usage, and resolve conversations that need attention."
        action={
          <button
            className="ln-button-secondary"
            type="button"
            disabled={loading || saving}
            onClick={() => setReload((value) => value + 1)}
          >
            <Icon name="refresh" size={16} />
            Refresh
          </button>
        }
      />
      <MessagingDiagnostics
        campaigns={campaigns}
        contacts={contacts}
        refreshVersion={reload}
      />
      {loading && !health && (
        <p role="status" className="ln-muted">
          Loading messaging status…
        </p>
      )}
      {error && (
        <p className="ln-ai-provider-alert" role="alert">
          {error}
          {health ? " The figures below may be out of date." : ""}
        </p>
      )}
      {notice && (
        <p className="ln-manage-notice" role="status">
          {notice}
        </p>
      )}
      {health && (
        <>
          <section
            className="ln-panel ln-staff-card ln-messaging-overview"
            aria-labelledby="messaging-queue-title"
          >
            <div className="ln-messaging-heading">
              <div>
                <h2 id="messaging-queue-title">Message queue</h2>
                <p>Updates every 15 seconds while this page is visible.</p>
              </div>
              <Badge tone={error ? "neutral" : attention ? "orange" : "green"}>
                {error
                  ? "Status unavailable"
                  : attention
                    ? "Needs attention"
                    : "Queue healthy"}
              </Badge>
            </div>
            <dl className="ln-messaging-metrics">
              <div>
                <dt>Waiting</dt>
                <dd>{number(health.queue.pending)}</dd>
                <small>
                  Oldest waiting: {age(health.queue.oldestPendingAgeSeconds)}
                </small>
              </div>
              <div>
                <dt>Processing</dt>
                <dd>{number(health.queue.processing)}</dd>
                <small>
                  {number(health.queue.activePartitions)} active conversations
                </small>
              </div>
              <div>
                <dt>Failed processing</dt>
                <dd>{number(health.queue.deadLetter)}</dd>
                <small>Review before retrying</small>
              </div>
              <div>
                <dt>Uncertain delivery</dt>
                <dd>{number(health.queue.unknown)}</dd>
                <small>Reconcile delivery first</small>
              </div>
            </dl>
          </section>
          <section
            className="ln-panel ln-staff-card"
            aria-labelledby="messaging-capacity-title"
          >
            <div className="ln-messaging-heading">
              <div>
                <h2 id="messaging-capacity-title">Configured capacity</h2>
                <p>
                  Provider quotas can further limit how quickly messages are
                  processed.
                </p>
              </div>
            </div>
            <dl className="ln-messaging-limits">
              <div>
                <dt>Simultaneous AI replies</dt>
                <dd>{number(health.limits.responseConcurrency)}</dd>
              </div>
              <div>
                <dt>AI requests / minute</dt>
                <dd>{number(health.limits.aiRequestsPerMinute)}</dd>
              </div>
              <div>
                <dt>AI tokens / minute</dt>
                <dd>{number(health.limits.aiTokensPerMinute)}</dd>
              </div>
              <div>
                <dt>Message sends / second</dt>
                <dd>{number(health.limits.sendsPerSecond)}</dd>
              </div>
            </dl>
          </section>
        </>
      )}
      {failures && (
        <section
          className="ln-panel ln-staff-card"
          aria-labelledby="messaging-failures-title"
        >
          <div className="ln-messaging-heading">
            <div>
              <h2 id="messaging-failures-title">Messages needing attention</h2>
              <p>
                A blocked conversation waits here until its failed processing or
                uncertain delivery is resolved.
              </p>
            </div>
          </div>
          {!failures.items.length ? (
            <p className="ln-messaging-empty">
              No messages need attention on this page.
            </p>
          ) : (
            <div className="ln-messaging-table-wrap">
              <table className="ln-messaging-table">
                <thead>
                  <tr>
                    <th>Message</th>
                    <th>State</th>
                    <th>Attempts</th>
                    <th>Received · IST</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {failures.items.map((job) => (
                    <tr key={`${job.accountId}:${job.providerMessageId}`}>
                      <td>
                        <span
                          className="ln-messaging-message-id"
                          title={job.providerMessageId}
                        >
                          {job.providerMessageId}
                        </span>
                        <small>
                          {job.lastErrorCode ?? "No error code recorded"}
                        </small>
                      </td>
                      <td>
                        <Badge
                          tone={job.state === "UNKNOWN" ? "orange" : "red"}
                        >
                          {job.state === "UNKNOWN"
                            ? "Uncertain delivery"
                            : "Processing failed"}
                        </Badge>
                      </td>
                      <td>{number(job.attempts)}</td>
                      <td>{received(job.receivedAt)}</td>
                      <td>
                        <button
                          className="ln-button-secondary"
                          type="button"
                          disabled={saving}
                          onClick={() => {
                            setSelected(job);
                            setReason("");
                            setNotice("");
                          }}
                        >
                          {job.state === "UNKNOWN"
                            ? "Review delivery"
                            : "Retry processing"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(history.length > 0 || failures.nextCursor) && (
            <div className="ln-messaging-pagination">
              <span>Page {history.length + 1}</span>
              <button
                className="ln-button-secondary"
                type="button"
                disabled={loading || !history.length}
                onClick={() => {
                  setAfter(history[history.length - 1] ?? null);
                  setHistory((value) => value.slice(0, -1));
                }}
              >
                Previous
              </button>
              <button
                className="ln-button-secondary"
                type="button"
                disabled={loading || !failures.nextCursor}
                onClick={() => {
                  setHistory((value) => [...value, after]);
                  setAfter(failures.nextCursor);
                }}
              >
                Next
              </button>
            </div>
          )}
          {selected && (
            <form
              className="ln-messaging-retry"
              onSubmit={(event) => {
                event.preventDefault();
                void retry();
              }}
            >
              <h3>
                {selected.state === "UNKNOWN"
                  ? "Reconcile delivery before releasing"
                  : "Retry failed processing"}
              </h3>
              <p>
                {selected.state === "UNKNOWN"
                  ? "Verify the provider’s delivery record and complete owner reconciliation first. This action releases a reconciled message so later messages can continue; it does not send the uncertain message again."
                  : "Check the recorded error and resolve its cause, then queue this message for another processing attempt."}
              </p>
              <label className="ln-field" htmlFor="messaging-retry-reason">
                Reason
                <input
                  id="messaging-retry-reason"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  maxLength={1000}
                  required
                  disabled={saving}
                  placeholder={
                    selected.state === "UNKNOWN"
                      ? "Explain how delivery was reconciled"
                      : "Explain what was resolved"
                  }
                />
              </label>
              <div className="ln-messaging-retry-actions">
                <button
                  className="ln-button-secondary"
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setSelected(null);
                    setReason("");
                  }}
                >
                  Cancel
                </button>
                <button
                  className="ln-button-primary"
                  type="submit"
                  disabled={saving || !reason.trim()}
                >
                  {saving
                    ? "Updating…"
                    : selected.state === "UNKNOWN"
                      ? "Release after reconciliation"
                      : "Queue retry"}
                </button>
              </div>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
