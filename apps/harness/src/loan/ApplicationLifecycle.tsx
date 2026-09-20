import { useState } from "react";
import {
  applicationStages,
  type ApplicationStage,
  type ClosureOutcome,
  type LoanApplication,
  type LoanData,
  type WorkspacePageProps,
} from "./types";
import {
  activeApplicationStages,
  applicationOutcome,
  changeApplicationStage,
  closeApplication,
  closureOutcomes,
  isApplicationClosed,
  reopenApplication,
} from "./application-lifecycle";
import { Badge, Icon } from "./ui";
import "./ApplicationLifecycle.css";

const formatDate = (at: string) =>
  new Date(at).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function ApplicationLifecycle({
  data,
  application,
  onChange,
}: {
  data: LoanData;
  application: LoanApplication;
  onChange: WorkspacePageProps["onChange"];
}) {
  const [mode, setMode] = useState<"close" | "reopen" | null>(null);
  const [outcome, setOutcome] = useState<ClosureOutcome | "">("");
  const [reason, setReason] = useState("");
  const [stage, setStage] = useState<ApplicationStage>(
    application.closure?.previousStage &&
      activeApplicationStages.some(
        (item) => item === application.closure?.previousStage,
      )
      ? application.closure.previousStage
      : "New enquiry",
  );
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const closed = isApplicationClosed(application);
  const owner = data.contacts.find(
    (contact) => contact.id === application.contactId,
  )?.owner;
  function save(next: LoanApplication, message: string) {
    onChange((current) => ({
      ...current,
      applications: current.applications.map((item) =>
        item.id === next.id ? next : item,
      ),
    }));
    setMode(null);
    setReason("");
    setError("");
    setNotice(message);
  }
  function begin(next: "close" | "reopen", selected: ClosureOutcome | "" = "") {
    setMode(next);
    setOutcome(selected);
    setReason("");
    setError("");
    setNotice("");
    if (next === "reopen") {
      const previous = application.closure?.previousStage;
      setStage(
        previous && activeApplicationStages.some((item) => item === previous)
          ? previous
          : "New enquiry",
      );
    }
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    try {
      if (mode === "close") {
        if (!outcome) {
          setError("Choose a closure outcome.");
          return;
        }
        save(
          closeApplication(application, outcome, reason),
          "Application closed. Follow-ups are stopped.",
        );
      } else if (mode === "reopen") {
        save(
          reopenApplication(application, stage, reason),
          "Application reopened. Stage timing starts again from now.",
        );
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Unable to update the application.",
      );
    }
  }
  return (
    <section
      className="ln-application-lifecycle"
      aria-label="Application lifecycle"
    >
      {closed ? (
        <div className="ln-closure-details">
          <div className="ln-title-row">
            <strong>Closed application</strong>
            <Badge
              tone={
                applicationOutcome(application) === "Disbursed"
                  ? "green"
                  : "neutral"
              }
            >
              {applicationOutcome(application)}
            </Badge>
          </div>
          {application.closure ? (
            <>
              <p>
                <time dateTime={application.closure.closedAt}>
                  {formatDate(application.closure.closedAt)} IST
                </time>
              </p>
              <p className="ln-closure-reason">{application.closure.reason}</p>
            </>
          ) : (
            <p className="ln-muted">
              Closure date and reason were not recorded for this older
              application.
            </p>
          )}
          {owner && <p className="ln-muted">Assigned advisor · {owner}</p>}
          <p className="ln-help-text">
            Follow-ups are stopped for this application.
          </p>
        </div>
      ) : (
        <label className="ln-field">
          Application stage
          <select
            value={application.stage}
            onChange={(event) => {
              const selected = event.target.value as ApplicationStage;
              if (selected === "Closed" || selected === "Disbursed") {
                begin("close", selected === "Disbursed" ? "Disbursed" : "");
              } else {
                save(
                  changeApplicationStage(application, selected),
                  "Application stage updated.",
                );
              }
            }}
          >
            {applicationStages.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
      )}
      {!mode ? (
        <button
          className="ln-button-secondary"
          type="button"
          onClick={() => begin(closed ? "reopen" : "close")}
        >
          <Icon name={closed ? "refresh" : "check"} size={15} />
          {closed ? "Reopen application" : "Close application"}
        </button>
      ) : (
        <form
          className="ln-lifecycle-form"
          aria-label={
            mode === "close" ? "Close application" : "Reopen application"
          }
          onSubmit={submit}
        >
          <h4>
            {mode === "close" ? "Close application" : "Reopen application"}
          </h4>
          {mode === "close" ? (
            <label className="ln-field">
              Closure outcome
              <select
                required
                value={outcome}
                onChange={(event) =>
                  setOutcome(event.target.value as ClosureOutcome | "")
                }
              >
                <option value="">Select an outcome</option>
                {closureOutcomes.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
          ) : (
            <label className="ln-field">
              Reopen at stage
              <select
                value={stage}
                onChange={(event) =>
                  setStage(event.target.value as ApplicationStage)
                }
              >
                {activeApplicationStages.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
          )}
          <label className="ln-field">
            {mode === "close" ? "Closure reason" : "Reopen reason"}
            <textarea
              required
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              maxLength={2000}
              placeholder={
                mode === "close"
                  ? "Explain the final outcome…"
                  : "Explain why the application is active again…"
              }
            />
          </label>
          <p className="ln-help-text">
            {mode === "close"
              ? "Closes only this loan application and stops its follow-ups. Conversation history stays available."
              : "A new stage entry time is recorded. Follow-up settings and customer consent still apply."}
          </p>
          {error && (
            <p className="ln-inline-alert" role="alert">
              {error}
            </p>
          )}
          <div className="ln-lifecycle-actions">
            <button
              className="ln-button"
              disabled={!reason.trim() || (mode === "close" && !outcome)}
            >
              {mode === "close" ? "Close application" : "Reopen application"}
            </button>
            <button
              className="ln-button-secondary"
              type="button"
              onClick={() => {
                setMode(null);
                setError("");
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {Boolean(application.lifecycleHistory?.length) && (
        <details className="ln-lifecycle-history">
          <summary>Application history</summary>
          <ol>
            {[...(application.lifecycleHistory ?? [])]
              .reverse()
              .map((entry, index) => (
                <li key={`${entry.at}-${index}`}>
                  <strong>
                    {entry.type === "closed"
                      ? `Closed · ${entry.outcome ?? "Unspecified"}`
                      : `Reopened · ${entry.stage}`}
                  </strong>
                  <time dateTime={entry.at}>{formatDate(entry.at)} IST</time>
                  <p>{entry.reason}</p>
                </li>
              ))}
          </ol>
        </details>
      )}
      {notice && (
        <p className="ln-help-text" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
