import { useEffect, useMemo, useRef, useState } from "react";
import {
  loanProducts,
  makeId,
  type LibraryDocument,
  type WorkspacePageProps,
} from "./types";
import { Badge, EmptyState, Icon, PageHeader } from "./ui";
import { useWorkspaceActions } from "./WorkspaceActions";
import {
  LIBRARY_ACCEPT,
  downloadLibraryFile,
  loadLibraryFiles,
  prepareLibraryUpload,
  setLibraryApproval,
  uploadLibraryFile,
  type LibraryFile,
  type LibraryUpload,
} from "./library-documents-api";
import { useLoanLocation } from "./navigation";
import { WorkspaceRequestError } from "./workspace-store";
import "./LibraryDocuments.css";

export function ConnectedLibraryPage({
  data,
  onChange,
  onNavigate,
}: WorkspacePageProps) {
  const workspace = useWorkspaceActions()!;
  const location = useLoanLocation();
  const [files, setFiles] = useState<LibraryFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [product, setProduct] = useState("All loan products");
  const [purpose, setPurpose] = useState("All purposes");
  const [selectedId, setSelectedId] = useState<string | null>(
    location.params.get("document"),
  );
  const [creating, setCreating] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [targetId, setTargetId] = useState<string | undefined>();
  const [draft, setDraft] = useState({
    name: "",
    product: "All products" as LibraryDocument["product"],
    purpose: "Customer handout" as LibraryDocument["purpose"],
  });
  const pending = useRef<LibraryUpload | null>(null);
  const [pendingUpload, setPendingUpload] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void loadLibraryFiles(workspace.token, controller.signal)
      .then(setFiles)
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          setError(
            failure instanceof Error
              ? failure.message
              : "Unable to load library files.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [workspace.token]);
  const catalog = useMemo(() => {
    const records = new Map(
      data.documents.map((document) => [document.id, document]),
    );
    for (const file of files) records.set(file.id, file);
    return [...records.values()];
  }, [data.documents, files]);
  const selected = catalog.find((document) => document.id === selectedId);
  const file = files.find((entry) => entry.id === selectedId);
  const documents = catalog.filter(
    (document) =>
      document.name.toLowerCase().includes(search.toLowerCase()) &&
      (product === "All loan products" || document.product === product) &&
      (purpose === "All purposes" || document.purpose === purpose),
  );
  function remember(next: LibraryFile) {
    setFiles((current) => [
      ...current.filter((entry) => entry.id !== next.id),
      next,
    ]);
  }
  function startUpload(document?: LibraryDocument) {
    if (pending.current) {
      setCreating(true);
      return;
    }
    setTargetId(document?.id);
    setDraft(
      document
        ? {
            name: document.name,
            product: document.product,
            purpose: document.purpose,
          }
        : { name: "", product: "All products", purpose: "Customer handout" },
    );
    setSelectedFile(null);
    setCreating(true);
    setError("");
    setNotice("");
  }
  async function upload(event: React.FormEvent) {
    event.preventDefault();
    if (
      busy ||
      !workspace.ready ||
      (!pending.current && (!selectedFile || !draft.name.trim()))
    )
      return;
    setBusy(true);
    setError("");
    try {
      if (!pending.current) {
        pending.current = await prepareLibraryUpload(selectedFile!, {
          commandId: makeId(),
          ...(targetId ? { documentId: targetId } : {}),
          ...draft,
          name: draft.name.trim(),
        });
        setPendingUpload(true);
      }
      const uploaded = await uploadLibraryFile(
        workspace.token,
        pending.current,
      );
      remember(uploaded);
      setSelectedId(uploaded.id);
      pending.current = null;
      setPendingUpload(false);
      setCreating(false);
      setSelectedFile(null);
      setNotice(
        "File uploaded. Review it, then approve customer sharing if it is a customer handout.",
      );
      await workspace.refreshMetadata();
    } catch (failure) {
      if (
        failure instanceof WorkspaceRequestError &&
        failure.status >= 400 &&
        failure.status < 500
      ) {
        pending.current = null;
        setPendingUpload(false);
      }
      setError(
        failure instanceof Error
          ? failure.message
          : "Upload was not confirmed. Retry this upload.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Document action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ln-manage-page">
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Document library"
        description="Upload and review the documents your team shares with customers."
        action={
          <button
            className="ln-button"
            disabled={!workspace.ready || busy}
            onClick={() => startUpload()}
          >
            <Icon name="plus" size={17} />
            Add document
          </button>
        }
      />
      <div className="ln-manage-banner">
        <Icon name="folder" size={25} />
        <div>
          <strong>Shared product documents</strong>
          <p>
            Upload brochures and checklists here. Only approved customer
            handouts can be attached in chat.
          </p>
        </div>
        <Badge>{catalog.length} documents</Badge>
        <button
          className="ln-button-secondary"
          onClick={() => onNavigate("Database")}
        >
          Knowledge database <Icon name="arrow-up-right" size={14} />
        </button>
      </div>
      {error && (
        <p className="ln-inline-alert" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="ln-manage-notice" role="status">
          {notice}
        </p>
      )}
      {creating && (
        <form
          className="ln-panel ln-manage-editor"
          onSubmit={(event) => void upload(event)}
          aria-label="Upload library document"
        >
          <div className="ln-title-row">
            <h2>
              {targetId ? "Upload the original file" : "Add a shared document"}
            </h2>
            <Badge tone="blue">Stored file</Badge>
          </div>
          <p className="ln-muted">
            PDF, PNG, JPG, or plain text · Up to 10 MB. Keep private applicant
            documents with their lead.
          </p>
          <label className="ln-manage-upload">
            <Icon name="upload" size={24} />
            <strong>{selectedFile?.name ?? "Choose a product document"}</strong>
            <input
              type="file"
              accept={LIBRARY_ACCEPT}
              aria-label="Choose shared product document"
              required={!pendingUpload}
              disabled={busy || pendingUpload}
              onChange={(event) => {
                const next = event.target.files?.[0] ?? null;
                setSelectedFile(next);
                if (next && !draft.name)
                  setDraft((current) => ({ ...current, name: next.name }));
              }}
            />
          </label>
          <div className="ln-form-grid">
            <label className="ln-field">
              <span>Document name</span>
              <input
                required
                maxLength={200}
                value={draft.name}
                disabled={busy || pendingUpload || Boolean(targetId)}
                onChange={(event) =>
                  setDraft({ ...draft, name: event.target.value })
                }
              />
            </label>
            <label className="ln-field">
              <span>Loan product</span>
              <select
                value={draft.product}
                disabled={busy || pendingUpload || Boolean(targetId)}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    product: event.target.value as LibraryDocument["product"],
                  })
                }
              >
                <option>All products</option>
                {loanProducts.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="ln-field">
              <span>Purpose</span>
              <select
                value={draft.purpose}
                disabled={busy || pendingUpload || Boolean(targetId)}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    purpose: event.target.value as LibraryDocument["purpose"],
                  })
                }
              >
                <option>Customer handout</option>
                <option>Agent reference</option>
              </select>
            </label>
          </div>
          {pendingUpload && !busy && (
            <p className="ln-muted">
              Retry keeps the same upload request and cannot create a duplicate
              document.
            </p>
          )}
          <div className="ln-manage-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              disabled={busy || pendingUpload}
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
            <button
              className="ln-button"
              disabled={
                busy ||
                !workspace.ready ||
                (!pendingUpload && (!selectedFile || !draft.name.trim()))
              }
            >
              {busy
                ? "Uploading…"
                : pendingUpload
                  ? "Retry upload"
                  : "Upload document"}
            </button>
          </div>
        </form>
      )}
      <div className="ln-toolbar">
        <label className="ln-manage-search">
          <Icon name="search" size={17} />
          <input
            aria-label="Search documents"
            placeholder="Search documents…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <div className="ln-manage-filter-group">
          <select
            aria-label="Document loan product"
            value={product}
            onChange={(event) => setProduct(event.target.value)}
          >
            <option>All loan products</option>
            <option>All products</option>
            {loanProducts.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
          <select
            aria-label="Document purpose"
            value={purpose}
            onChange={(event) => setPurpose(event.target.value)}
          >
            <option>All purposes</option>
            <option>Customer handout</option>
            <option>Agent reference</option>
          </select>
          <button
            className="ln-button-ghost"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                setFiles(await loadLibraryFiles(workspace.token));
              })
            }
          >
            Refresh files
          </button>
        </div>
      </div>
      {loading ? (
        <p role="status">Loading library files…</p>
      ) : (
        <div className="ln-panel ln-table-wrap">
          <table className="ln-table ln-manage-doc-table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Loan product</th>
                <th>Purpose</th>
                <th>Size</th>
                <th>Sharing</th>
                <th>
                  <span className="ln-sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {documents.map((document) => {
                const stored = files.find((entry) => entry.id === document.id);
                return (
                  <tr key={document.id}>
                    <td>
                      <button
                        className="ln-manage-document-name"
                        onClick={() => setSelectedId(document.id)}
                      >
                        <Icon name="file" size={20} />
                        <strong>{document.name}</strong>
                      </button>
                    </td>
                    <td>{document.product}</td>
                    <td>{document.purpose}</td>
                    <td>{document.size}</td>
                    <td>
                      <Badge
                        tone={
                          stored?.approvedForCustomerSharing
                            ? "green"
                            : "neutral"
                        }
                      >
                        {!stored
                          ? "File needed"
                          : stored.approvedForCustomerSharing
                            ? "Approved for sharing"
                            : document.purpose === "Agent reference"
                              ? "Team only"
                              : "Not approved"}
                      </Badge>
                    </td>
                    <td>
                      <button
                        className="ln-button-ghost"
                        onClick={() => setSelectedId(document.id)}
                        aria-label={`View ${document.name} details`}
                      >
                        <Icon name="arrow-right" size={17} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!documents.length && (
            <EmptyState
              title="No matching documents"
              description="Upload a shared document or try another search."
            />
          )}
        </div>
      )}
      {selected && (
        <section
          className="ln-panel ln-manage-document-details"
          id="linked-document-details"
          aria-label="Document details"
        >
          <div className="ln-title-row">
            <h2>{selected.name}</h2>
            <button
              className="ln-button-ghost"
              aria-label="Close document details"
              onClick={() => setSelectedId(null)}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <div className="ln-manage-detail-grid">
            <div>
              <span className="ln-muted">Loan product</span>
              <strong>{selected.product}</strong>
            </div>
            <div>
              <span className="ln-muted">Purpose</span>
              <strong>{selected.purpose}</strong>
            </div>
            <div>
              <span className="ln-muted">Referenced by</span>
              <strong>
                {
                  data.campaigns.filter((campaign) =>
                    campaign.documentIds.includes(selected.id),
                  ).length
                }{" "}
                campaigns
              </strong>
            </div>
          </div>
          {file ? (
            <>
              <p className="ln-muted">
                {file.fileName} · {file.size}
              </p>
              <div className="ln-library-actions">
                <button
                  className="ln-button-secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      downloadLibraryFile(
                        workspace.token,
                        file.id,
                        file.fileName,
                      ),
                    )
                  }
                >
                  <Icon name="download" size={16} />
                  Download original
                </button>
                {file.purpose === "Customer handout" && (
                  <button
                    className="ln-button"
                    disabled={busy || !workspace.ready}
                    onClick={() =>
                      void run(async () => {
                        const next = await setLibraryApproval(
                          workspace.token,
                          file,
                          !file.approvedForCustomerSharing,
                        );
                        remember(next);
                        setNotice(
                          next.approvedForCustomerSharing
                            ? "Customer sharing approved. Advisors can attach this file in chat."
                            : "Customer sharing stopped. New sends are disabled.",
                        );
                        await workspace.refreshMetadata();
                      })
                    }
                  >
                    {file.approvedForCustomerSharing
                      ? "Stop customer sharing"
                      : "Approve customer sharing"}
                  </button>
                )}
              </div>
              <p className="ln-muted">
                {file.purpose === "Agent reference"
                  ? "Team reference. This file cannot be sent as a customer handout."
                  : file.approvedForCustomerSharing
                    ? "Approved by your team for customer sharing. Add it to a campaign to make it available to that campaign’s AI agent."
                    : "Review the original before approving it for customer sharing."}
              </p>
            </>
          ) : (
            <>
              <p className="ln-muted">
                This catalog entry has no stored file. Upload the original to
                enable downloads and sharing.
              </p>
              <button
                className="ln-button-secondary"
                disabled={busy || !workspace.ready}
                onClick={() => startUpload(selected)}
              >
                Upload original file
              </button>
            </>
          )}
          <div
            className="ln-library-picker"
            role="group"
            aria-label="Campaign availability"
          >
            <h3>Campaign availability</h3>
            <p className="ln-muted">
              {selected.purpose === "Customer handout"
                ? "Assign this handout to the campaigns whose AI agents may share it. Customer sharing must also be approved."
                : "Assign this reference to the campaigns that use it."}{" "}
              Changes save automatically.
            </p>
            <div className="ln-library-options">
              {data.campaigns
                .filter(
                  (campaign) =>
                    selected.product === "All products" ||
                    campaign.product === selected.product ||
                    campaign.documentIds.includes(selected.id),
                )
                .map((campaign) => (
                  <label className="ln-library-option" key={campaign.id}>
                    <input
                      type="checkbox"
                      checked={campaign.documentIds.includes(selected.id)}
                      disabled={
                        busy ||
                        !workspace.ready ||
                        !data.documents.some(
                          (document) => document.id === selected.id,
                        )
                      }
                      onChange={(event) => {
                        const assigned = event.target.checked;
                        onChange((current) => ({
                          ...current,
                          campaigns: current.campaigns.map((item) =>
                            item.id !== campaign.id
                              ? item
                              : {
                                  ...item,
                                  documentIds: assigned
                                    ? [
                                        ...new Set([
                                          ...item.documentIds,
                                          selected.id,
                                        ]),
                                      ]
                                    : item.documentIds.filter(
                                        (id) => id !== selected.id,
                                      ),
                                },
                          ),
                        }));
                      }}
                    />
                    <span>
                      <strong>{campaign.name}</strong>
                      <small>
                        {campaign.product} · {campaign.status}
                      </small>
                    </span>
                  </label>
                ))}
              {!data.campaigns.some(
                (campaign) =>
                  selected.product === "All products" ||
                  campaign.product === selected.product ||
                  campaign.documentIds.includes(selected.id),
              ) && (
                <p className="ln-muted">
                  No matching campaigns yet. Create a campaign for this loan
                  product to assign the document.
                </p>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
