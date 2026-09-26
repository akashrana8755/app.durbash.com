import { useEffect, useState } from "react";
import type { ConversationMessage } from "./types";
import { Icon } from "./ui";
import {
  downloadLibraryFile,
  eligibleLibraryFiles,
  loadLibraryFiles,
  type LibraryFile,
} from "./library-documents-api";
import "./LibraryDocuments.css";

export function LibraryAttachmentPicker({
  token,
  campaignDocumentIds,
  onSelect,
  onClose,
}: {
  token: string;
  campaignDocumentIds: string[];
  onSelect: (file: LibraryFile) => void;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<LibraryFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void loadLibraryFiles(token, controller.signal)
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
  }, [token]);
  const available = eligibleLibraryFiles(files, campaignDocumentIds);
  const matches = available.filter((file) =>
    `${file.name} ${file.fileName}`
      .toLowerCase()
      .includes(search.toLowerCase()),
  );
  const selection = available.find((file) => file.id === selected);
  return (
    <section className="ln-library-picker" aria-label="Choose from Library">
      <header>
        <h3>From Library</h3>
        <button
          type="button"
          className="ln-button-ghost"
          aria-label="Close library picker"
          onClick={onClose}
        >
          <Icon name="x" size={17} />
        </button>
      </header>
      <p className="ln-muted">
        Approved customer handouts. Campaign documents appear first.
      </p>
      <label className="ln-field">
        <span className="ln-sr-only">Search library files</span>
        <input
          value={search}
          placeholder="Search library files…"
          onChange={(event) => setSearch(event.target.value)}
        />
      </label>
      {loading && <p role="status">Loading library files…</p>}
      {error && (
        <p role="alert" className="ln-inline-alert">
          {error}
        </p>
      )}
      {!loading && !error && (
        <div className="ln-library-options">
          {matches.map((file) => (
            <label key={file.id} className="ln-library-option">
              <input
                type="radio"
                name="library-attachment"
                value={file.id}
                checked={selected === file.id}
                onChange={() => setSelected(file.id)}
              />
              <Icon name="file" size={22} />
              <span>
                <strong>{file.name}</strong>
                <small>
                  {file.fileName} · {file.size}
                  {campaignDocumentIds.includes(file.id)
                    ? " · Campaign document"
                    : ""}
                </small>
              </span>
            </label>
          ))}
          {!matches.length && (
            <p className="ln-muted">
              No approved customer handouts found. Upload a file in Library and
              approve customer sharing.
            </p>
          )}
        </div>
      )}
      <button
        type="button"
        className="ln-button"
        disabled={!selection}
        onClick={() => {
          if (selection) onSelect(selection);
        }}
      >
        Attach document
      </button>
    </section>
  );
}

export function ConversationDocumentCard({
  attachment,
  token,
}: {
  attachment: NonNullable<ConversationMessage["documentAttachment"]>;
  token: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <div className="ln-message-document">
        <Icon name="file" size={24} />
        <div>
          <strong>{attachment.fileName}</strong>
          <small>
            {Math.max(1, Math.round(attachment.byteSize / 1024))} KB · Shared
            document
          </small>
        </div>
        <button
          type="button"
          className="ln-button-ghost"
          aria-label={`Download ${attachment.fileName}`}
          disabled={busy || !token}
          onClick={() => {
            setBusy(true);
            setError("");
            void downloadLibraryFile(
              token,
              attachment.libraryDocumentId,
              attachment.fileName,
            )
              .catch((failure: unknown) =>
                setError(
                  failure instanceof Error
                    ? failure.message
                    : "Unable to download file.",
                ),
              )
              .finally(() => setBusy(false));
          }}
        >
          <Icon name="download" size={17} />
        </button>
      </div>
      {error && (
        <p role="alert" className="ln-inline-alert">
          {error}
        </p>
      )}
    </>
  );
}
