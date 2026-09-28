import { useEffect, useRef, useState } from "react";
import { useWorkspaceActions } from "./WorkspaceActions";
import { useStaff } from "./Staff";
import { useHistoryMode } from "./ConversationHistory";
import { Badge, Icon } from "./ui";
import { DocumentFactsReview } from "./DocumentFactsReview";
import {
  canRetryExtraction,
  documentRequest,
  filesForLead,
  hasPendingExtraction,
  loadContactAttachments,
  parseExtractionMetadata,
  providerConfidence,
  watchLeadAttachments,
  type Attachment,
  type ContactAttachments,
  type ExtractionMetadata,
  type ExtractionStatus,
} from "./lead-attachments-api";
import "./LeadAttachments.css";

const receiptLabels: Record<Attachment["status"], string> = {
  READY: "Received",
  FAILED: "Download failed",
  PENDING_DOWNLOAD: "Downloading",
  PENDING_ASSIGNMENT: "Needs assignment",
};
const extractionLabels: Record<ExtractionStatus, string> = {
  QUEUED: "Extraction queued",
  PROCESSING: "Extracting",
  EXTRACTED: "Extraction complete",
  NEEDS_REVIEW: "Extraction needs review",
  FAILED: "Extraction failed",
  UNSUPPORTED: "Extraction unavailable",
};
function extractionLabel(file: Attachment): string {
  if (file.extraction) return extractionLabels[file.extraction.status];
  if (file.extractionStatus === "SUCCEEDED") return "Extraction complete";
  if (file.extractionStatus === "FAILED") return "Extraction failed";
  return "Extraction not started";
}
function extractionTone(
  file: Attachment,
): "neutral" | "blue" | "orange" | "red" {
  const status = file.extraction?.status;
  if (status === "QUEUED" || status === "PROCESSING") return "blue";
  if (status === "FAILED") return "red";
  if (status === "NEEDS_REVIEW" || status === "UNSUPPORTED") return "orange";
  return "neutral";
}
function readableProvider(provider: string): string {
  return provider === "native-pdf"
    ? "Native PDF"
    : provider === "openai"
      ? "OpenAI"
      : provider;
}
function boundedText(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n… Preview shortened. Download the original to review the full document.`;
}

/** Source content is always rendered as text, never trusted markup or instructions. */
export function ExtractionReview({
  extraction,
}: {
  extraction: ExtractionMetadata;
}) {
  const confidenceAvailable = extraction.fields.some(
    (field) => field.confidence !== null,
  );
  return (
    <details className="la-review">
      <summary>Review extraction details</summary>
      <div className="la-review-content">
        <p className="la-review-note">
          Extraction is not verification. Check the original file before using
          these values. Gross and net income are separate values.
        </p>
        <dl className="la-provenance">
          <div>
            <dt>Extractor</dt>
            <dd>{readableProvider(extraction.provider)}</dd>
          </div>
          {extraction.completedAt && (
            <div>
              <dt>Completed</dt>
              <dd>{new Date(extraction.completedAt).toLocaleString()}</dd>
            </div>
          )}
        </dl>
        <details className="la-technical">
          <summary>Technical details</summary>
          <dl className="la-provenance">
            <div>
              <dt>Version</dt>
              <dd>{extraction.providerVersion}</dd>
            </div>
            <div>
              <dt>Attempts</dt>
              <dd>{extraction.attempts}</dd>
            </div>
            <div className="la-digest">
              <dt>File SHA-256</dt>
              <dd>{extraction.sha256}</dd>
            </div>
          </dl>
        </details>
        {extraction.errorCode && (
          <p className="la-error-code">
            Result code: <code>{extraction.errorCode}</code>
          </p>
        )}
        {extraction.status === "NEEDS_REVIEW" && (
          <p>
            Some content could not be read reliably. Review the original or
            request a clearer copy.
          </p>
        )}
        {extraction.status === "UNSUPPORTED" && (
          <p>
            This file could not be extracted with the current settings. An
            administrator can check the provider and file requirements.
          </p>
        )}
        {extraction.status === "FAILED" && (
          <p>
            Extraction could not finish. The original file remains available for
            review.
          </p>
        )}
        {extraction.warnings.length > 0 && (
          <div className="la-warnings">
            <strong>Review notes</strong>
            <ul>
              {extraction.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          </div>
        )}
        {extraction.documentData ? (
          <DocumentFactsReview data={extraction.documentData} />
        ) : extraction.fields.length > 0 ? (
          <div className="la-table-scroll">
            <table className="la-fields">
              <caption>Extracted fields · check against the original</caption>
              <thead>
                <tr>
                  <th scope="col">Document label</th>
                  <th scope="col">Value</th>
                  <th scope="col">Source</th>
                  {confidenceAvailable && (
                    <th scope="col">Provider confidence</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {extraction.fields.map((field, index) => (
                  <tr key={index}>
                    <th scope="row">{field.label}</th>
                    <td>{field.value}</td>
                    <td>Page {field.pageNumber}</td>
                    {confidenceAvailable && (
                      <td>
                        {providerConfidence(field.confidence) ?? "Not reported"}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : extraction.status === "EXTRACTED" ? (
          <p>No labelled fields were found. Review the extracted text below.</p>
        ) : null}
        {!extraction.documentData && !confidenceAvailable && (
          <p className="la-muted">
            The extractor does not report field confidence scores.
          </p>
        )}
        {extraction.pages.length > 0 ? (
          <div className="la-pages">
            {extraction.pages.map((page, index) => (
              <details key={`${page.pageNumber}-${index}`}>
                <summary>
                  Page {page.pageNumber} · Text preview
                  {providerConfidence(page.confidence) !== null && (
                    <span className="la-muted">
                      {" "}
                      · Provider confidence{" "}
                      {providerConfidence(page.confidence)}
                    </span>
                  )}
                </summary>
                <pre>{boundedText(page.text, 10000)}</pre>
              </details>
            ))}
          </div>
        ) : extraction.preview ? (
          <pre className="la-text-preview">
            {boundedText(extraction.preview, 8000)}
          </pre>
        ) : (
          <p className="la-muted">No extracted text is available yet.</p>
        )}
      </div>
    </details>
  );
}

/** Files are fetched privately for the selected contact; no bytes or URLs enter workspace JSON. */
export function LeadAttachments({
  contactId,
  leadId,
}: {
  contactId: string;
  leadId?: string;
}) {
  const mode = useHistoryMode();
  const workspace = useWorkspaceActions();
  const staff = useStaff();
  const token = workspace?.token ?? "";
  const sessionKey = staff
    ? `${staff.session.user.principalId}:${staff.session.user.role}:${staff.session.expiresAt}`
    : token;
  if (mode !== "server")
    return (
      <section className="ln-panel cp-panel">
        <h2>WhatsApp files</h2>
        <p>Connect your workspace to view private customer attachments.</p>
      </section>
    );
  return (
    <ConnectedLeadAttachments
      key={`${contactId}:${leadId ?? ""}:${sessionKey}`}
      contactId={contactId}
      leadId={leadId}
      token={token}
    />
  );
}

function ConnectedLeadAttachments({
  contactId,
  leadId,
  token,
}: {
  contactId: string;
  leadId?: string;
  token: string;
}) {
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<ContactAttachments | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [selected, setSelected] = useState<Attachment | null>(null);
  const [reason, setReason] = useState("");
  const [commandId, setCommandId] = useState("");
  const actions = useRef<AbortController | null>(null);
  const retryCommands = useRef(
    new Map<string, { commandId: string; sha256: string }>(),
  );
  useEffect(() => {
    const controller = new AbortController();
    actions.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const stop = watchLeadAttachments({
      load: (signal) => loadContactAttachments(token, contactId, signal),
      onData: (next) => {
        setData(next);
        setError("");
      },
      onError: (failure) =>
        setError(
          failure instanceof Error ? failure.message : "Unable to load files.",
        ),
      signal: controller.signal,
      leadId,
      isVisible: () => document.visibilityState !== "hidden",
    });
    return () => {
      controller.abort();
      stop();
    };
  }, [contactId, leadId, refresh, token]);
  const files = data ? filesForLead(data, leadId) : [];
  const pending = data ? hasPendingExtraction(data, leadId) : false;
  const runAction = async (
    fileId: string,
    action: (signal: AbortSignal) => Promise<void>,
  ) => {
    const signal = actions.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(fileId);
    setActionError("");
    try {
      await action(signal);
    } catch (failure) {
      if (!signal.aborted)
        setActionError(
          failure instanceof Error
            ? failure.message
            : "Unable to update this file.",
        );
    } finally {
      if (!signal.aborted) setBusy("");
    }
  };
  const download = (file: Attachment) =>
    runAction(file.id, async (signal) => {
      const response = await documentRequest(
        `/${encodeURIComponent(file.id)}/download`,
        token,
        { signal },
      );
      const blob = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob),
        link = document.createElement("a");
      link.href = url;
      link.download = file.fileName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  const assign = async () => {
    if (!selected || !data?.activeBinding || !reason.trim()) return;
    await runAction(selected.id, async (signal) => {
      await documentRequest(
        `/${encodeURIComponent(selected.id)}/assign`,
        token,
        {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            commandId,
            expectedBindingVersion: data.activeBinding?.bindingVersion,
            reason: reason.trim(),
          }),
        },
      );
      if (signal.aborted) return;
      setSelected(null);
      setReason("");
      setRefresh((current) => current + 1);
    });
  };
  const retry = (file: Attachment) =>
    runAction(file.id, async (signal) => {
      if (!canRetryExtraction(file) || !file.extraction) return;
      let attempt = retryCommands.current.get(file.id);
      if (!attempt || attempt.sha256 !== file.extraction.sha256) {
        attempt = {
          commandId: crypto.randomUUID(),
          sha256: file.extraction.sha256,
        };
        retryCommands.current.set(file.id, attempt);
      }
      const response = await documentRequest(
        `/${encodeURIComponent(file.id)}/extraction/retry`,
        token,
        {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            commandId: attempt.commandId,
            expectedSha256: attempt.sha256,
          }),
        },
      );
      const result: unknown = await response.json();
      const extraction = parseExtractionMetadata(
        result !== null && typeof result === "object" && "extraction" in result
          ? result.extraction
          : undefined,
      );
      if (signal.aborted) return;
      retryCommands.current.delete(file.id);
      setData((current) =>
        current
          ? {
              ...current,
              attachments: current.attachments.map((item) =>
                item.id === file.id ? { ...item, extraction } : item,
              ),
            }
          : current,
      );
      setRefresh((current) => current + 1);
    });
  return (
    <section className="ln-panel cp-panel la-panel" aria-label="WhatsApp files">
      <div className="cp-section-heading">
        <div>
          <h2>WhatsApp files</h2>
          <p>
            Customer uploads for this lead. Receipt, extraction and verification
            are tracked separately.
          </p>
        </div>
        <button
          type="button"
          className="ln-button-secondary"
          disabled={!!busy}
          onClick={() => {
            setActionError("");
            setRefresh((current) => current + 1);
          }}
        >
          Refresh files
        </button>
      </div>
      {(error || actionError) && (
        <p className="la-alert" role="alert">
          {actionError || error}
        </p>
      )}
      {!data && !error && <p role="status">Loading files…</p>}
      {pending && !error && (
        <p className="la-muted" role="status">
          Extraction is in progress. This panel updates automatically while it
          is visible.
        </p>
      )}
      {data && files.length === 0 && (
        <p>No WhatsApp files for this lead yet.</p>
      )}
      {files.map((file) => (
        <article key={file.id} className="la-file">
          <div className="la-file-heading">
            <div className="la-file-title">
              <strong>
                <Icon name="file" size={15} /> {file.fileName}
              </strong>
              <p>
                {file.documentType ?? "Type not classified"}
                {file.checklistItem ? ` · ${file.checklistItem}` : ""}
                {file.byteSize !== null
                  ? ` · ${Math.ceil(file.byteSize / 1024)} KB`
                  : ""}
              </p>
            </div>
            <div className="la-actions">
              <button
                type="button"
                className="ln-button-secondary"
                disabled={!!busy || file.byteSize === null}
                onClick={() => void download(file)}
              >
                Download
              </button>
              {canRetryExtraction(file) && (
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={!!busy}
                  onClick={() => void retry(file)}
                >
                  Retry extraction
                </button>
              )}
              {file.status === "PENDING_ASSIGNMENT" &&
                file.byteSize !== null &&
                data?.activeBinding?.leadId === leadId && (
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={!!busy}
                    onClick={() => {
                      setSelected(file);
                      setReason("");
                      setCommandId(crypto.randomUUID());
                    }}
                  >
                    Attach to active lead
                  </button>
                )}
            </div>
          </div>
          <div className="la-badges">
            <Badge
              tone={
                file.status === "READY"
                  ? "green"
                  : file.status === "FAILED"
                    ? "red"
                    : "orange"
              }
            >
              {receiptLabels[file.status]}
            </Badge>
            <Badge tone={extractionTone(file)}>{extractionLabel(file)}</Badge>
            <Badge tone={file.verified ? "green" : "neutral"}>
              {file.verified ? "Verified" : "Not verified"}
            </Badge>
          </div>
          {file.extraction && <ExtractionReview extraction={file.extraction} />}
        </article>
      ))}
      {selected && (
        <form
          className="la-assignment"
          onSubmit={(event) => {
            event.preventDefault();
            void assign();
          }}
        >
          <p>
            Attach <strong>{selected.fileName}</strong> to this customer’s
            currently active lead. The original message will stay linked.
          </p>
          <label className="ln-field">
            Reason for assignment
            <input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              maxLength={1000}
            />
          </label>
          <div className="la-actions">
            <button
              type="submit"
              className="ln-button-primary"
              disabled={!!busy || !reason.trim()}
            >
              Confirm attachment
            </button>
            <button
              type="button"
              className="ln-button-secondary"
              disabled={!!busy}
              onClick={() => setSelected(null)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
