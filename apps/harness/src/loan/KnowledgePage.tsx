import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type {
  CuratedKnowledgeAgent,
  CuratedKnowledgeDocument,
  CuratedKnowledgeQa,
  CuratedKnowledgeTestResult,
  CuratedKnowledgeVersion,
  CuratedQaEvidence,
  KnowledgeCollection,
  KnowledgeDocumentMetadata,
} from "@durbash/knowledge";
import { useWorkspaceActions } from "./WorkspaceActions";
import { useStaff } from "./Staff";
import { Badge, EmptyState, Icon, PageHeader } from "./ui";
import { loanProducts } from "./types";
import {
  evidenceLocationLabel,
  knowledgeErrorMessage,
  knowledgeRequest,
  readKnowledgeFile,
  type KnowledgeContent,
} from "./knowledge-api";
import "./KnowledgePage.css";
import { loanPageHref, useLoanLocation } from "./navigation";
import {
  chooseKnowledgeCollection,
  knowledgeCollectionTarget,
  type KnowledgeCollectionTarget,
} from "./knowledge-selection";

type Tab = "Sources" | "Q&A" | "Test knowledge";

const emptyMetadata: KnowledgeDocumentMetadata = {
  loanProduct: "All products",
  lender: "",
  language: "English",
  effectiveFrom: null,
  effectiveUntil: null,
};
const activeStatus = (version: CuratedKnowledgeVersion | undefined) =>
  version?.status === "PROCESSING" || version?.status === "PUBLISHING";
const friendlyStatus = (status: string) =>
  ({
    REVIEW: "Needs review",
    PROCESSING: "Generating Q&A",
    PUBLISHING: "Publishing",
    PUBLISHED: "Published",
    SUPERSEDED: "Replaced",
    FAILED: "Failed",
    DRAFT: "Draft",
    APPROVED: "Approved",
    REJECTED: "Rejected",
  })[status] ?? status;
const tone = (status: string): "orange" | "green" | "red" | "neutral" =>
  status === "PUBLISHED" || status === "APPROVED"
    ? "green"
    : status === "FAILED" || status === "REJECTED"
      ? "red"
      : status === "REVIEW" || status === "DRAFT"
        ? "orange"
        : "neutral";
const dateLabel = (date: string) =>
  new Date(date).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

function Evidence({ evidence }: { evidence: readonly CuratedQaEvidence[] }) {
  return (
    <details className="kn-evidence">
      <summary>
        <Icon name="file" size={14} /> View source evidence{" "}
        <span>
          {evidence.length} passage{evidence.length === 1 ? "" : "s"}
        </span>
      </summary>
      {evidence.map((item, index) => (
        <div key={`${item.chunkIndex}-${index}`}>
          <small>{item.locations.map(evidenceLocationLabel).join(" · ")}</small>
          <blockquote>{item.quote}</blockquote>
        </div>
      ))}
    </details>
  );
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="ln-panel kn-section">
      <h2>{title}</h2>
      {description && <p className="ln-muted">{description}</p>}
      {children}
    </section>
  );
}

function MetadataFields({
  value,
  onChange,
}: {
  value: KnowledgeDocumentMetadata;
  onChange: (value: KnowledgeDocumentMetadata) => void;
}) {
  return (
    <div className="ln-form-grid kn-metadata-fields">
      <label className="ln-field">
        <span>Loan product</span>
        <select
          value={value.loanProduct}
          onChange={(event) =>
            onChange({ ...value, loanProduct: event.target.value })
          }
        >
          <option>All products</option>
          {loanProducts.map((product) => (
            <option key={product}>{product}</option>
          ))}
          <option>Other loan</option>
        </select>
      </label>
      <label className="ln-field">
        <span>
          Lender <small>Optional</small>
        </span>
        <input
          maxLength={200}
          value={value.lender}
          onChange={(event) =>
            onChange({ ...value, lender: event.target.value })
          }
          placeholder="All lenders"
        />
      </label>
      <label className="ln-field">
        <span>Language</span>
        <input
          required
          maxLength={50}
          value={value.language}
          onChange={(event) =>
            onChange({ ...value, language: event.target.value })
          }
          placeholder="English, Hindi…"
        />
      </label>
      <label className="ln-field">
        <span>
          Effective from <small>Optional</small>
        </span>
        <input
          type="date"
          value={value.effectiveFrom?.slice(0, 10) ?? ""}
          onChange={(event) =>
            onChange({
              ...value,
              effectiveFrom: event.target.value
                ? `${event.target.value}T00:00:00.000Z`
                : null,
            })
          }
        />
      </label>
      <label className="ln-field">
        <span>
          Effective until <small>Optional</small>
        </span>
        <input
          type="date"
          min={value.effectiveFrom?.slice(0, 10)}
          value={value.effectiveUntil?.slice(0, 10) ?? ""}
          onChange={(event) =>
            onChange({
              ...value,
              effectiveUntil: event.target.value
                ? `${event.target.value}T23:59:59.999Z`
                : null,
            })
          }
        />
      </label>
    </div>
  );
}

function SourceForm({
  document,
  busy,
  onSubmit,
  onCancel,
}: {
  document?: CuratedKnowledgeDocument;
  busy: boolean;
  onSubmit: (value: {
    title: string;
    metadata: KnowledgeDocumentMetadata;
    content: KnowledgeContent;
  }) => Promise<void>;
  onCancel: () => void;
}) {
  const current = document?.versions.find(
    (version) => version.id === document.currentVersionId,
  );
  const [title, setTitle] = useState(document?.title ?? "");
  const [mode, setMode] = useState<"file" | "text" | "faq">(
    current?.sourceType === "MANUAL_FAQ" ? "faq" : "file",
  );
  const [file, setFile] = useState<File>();
  const [text, setText] = useState("");
  const [metadata, setMetadata] = useState<KnowledgeDocumentMetadata>(
    current?.metadata ?? emptyMetadata,
  );
  const [entries, setEntries] = useState([{ question: "", answer: "" }]);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setReading(true);
    try {
      let content: KnowledgeContent;
      if (mode === "file") {
        if (!file) throw new Error("Choose a document to upload.");
        content = await readKnowledgeFile(file);
      } else if (mode === "text") {
        if (!text.trim()) throw new Error("Paste some reference text first.");
        content = { sourceType: "TEXT", text };
      } else {
        if (
          entries.some(
            (entry) => !entry.question.trim() || !entry.answer.trim(),
          )
        )
          throw new Error("Complete the question and answer for every FAQ.");
        content = {
          sourceType: "MANUAL_FAQ",
          entries: entries.map((entry) => ({
            question: entry.question.trim(),
            answer: entry.answer.trim(),
          })),
        };
      }
      if (
        metadata.effectiveFrom &&
        metadata.effectiveUntil &&
        metadata.effectiveUntil <= metadata.effectiveFrom
      )
        throw new Error("The end date must be after the start date.");
      await onSubmit({
        title: title.trim(),
        metadata: {
          ...metadata,
          lender: metadata.lender.trim(),
          language: metadata.language.trim(),
        },
        content,
      });
    } catch (reason) {
      setError(knowledgeErrorMessage(reason));
    } finally {
      setReading(false);
    }
  }
  const pending = reading || busy;
  return (
    <Section
      title={document ? `Replace ${document.title}` : "Add a knowledge source"}
      description={
        document
          ? "The published version remains available until this replacement is reviewed and published. Product, lender, language, and effective dates belong to this source. Create a new source to change them."
          : "Upload shared loan product information, policies, and checklists. Keep private applicant documents with their application."
      }
    >
      <form
        onSubmit={(event) => {
          void submit(event);
        }}
        className="kn-source-form"
      >
        <fieldset disabled={pending}>
          <div
            className="kn-mode-switch"
            role="group"
            aria-label="Source format"
          >
            {(
              [
                ["file", "Upload document"],
                ["text", "Paste text"],
                ["faq", "Manual FAQ"],
              ] as const
            ).map(([value, label]) => (
              <button
                type="button"
                key={value}
                aria-pressed={mode === value}
                onClick={() => setMode(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="ln-field">
            <span>Source title</span>
            <input
              required
              readOnly={Boolean(document)}
              maxLength={256}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Home loan eligibility and documents"
            />
          </label>
          {mode === "file" && (
            <label className="kn-upload">
              <Icon name="upload" size={28} />
              <strong>{file?.name ?? "Choose a source document"}</strong>
              <span>
                Text PDF, TXT, or Markdown · up to 512 KB · PDF up to 100 pages
              </span>
              <input
                type="file"
                accept=".pdf,.txt,.md,.markdown"
                aria-label="Source document"
                required
                onChange={(event) => {
                  const next = event.target.files?.[0];
                  setFile(next);
                  if (next && !title)
                    setTitle(next.name.replace(/\.[^.]+$/, ""));
                }}
              />
              <small>Scanned PDFs and images need text extraction first.</small>
            </label>
          )}
          {mode === "text" && (
            <label className="ln-field">
              <span>Reference text</span>
              <textarea
                required
                rows={8}
                maxLength={524288}
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder="Paste the exact product information your agents should use."
              />
            </label>
          )}
          {mode === "faq" && (
            <div className="kn-manual-faq">
              {entries.map((entry, index) => (
                <div key={index}>
                  <div className="ln-title-row">
                    <strong>FAQ {index + 1}</strong>
                    {entries.length > 1 && (
                      <button
                        type="button"
                        className="ln-button-ghost"
                        aria-label={`Remove FAQ ${index + 1}`}
                        onClick={() =>
                          setEntries(
                            entries.filter(
                              (_, candidate) => candidate !== index,
                            ),
                          )
                        }
                      >
                        <Icon name="x" size={14} /> Remove
                      </button>
                    )}
                  </div>
                  <label className="ln-field">
                    <span>Question {index + 1}</span>
                    <input
                      required
                      maxLength={1000}
                      value={entry.question}
                      onChange={(event) =>
                        setEntries(
                          entries.map((item, candidate) =>
                            candidate === index
                              ? { ...item, question: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="ln-field">
                    <span>Answer {index + 1}</span>
                    <textarea
                      required
                      rows={3}
                      maxLength={4000}
                      value={entry.answer}
                      onChange={(event) =>
                        setEntries(
                          entries.map((item, candidate) =>
                            candidate === index
                              ? { ...item, answer: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
              ))}
              <button
                type="button"
                className="ln-button-secondary"
                disabled={entries.length >= 256}
                onClick={() =>
                  setEntries([...entries, { question: "", answer: "" }])
                }
              >
                <Icon name="plus" size={14} /> Add another FAQ
              </button>
            </div>
          )}
          <fieldset disabled={Boolean(document)} className="kn-source-metadata">
            <MetadataFields value={metadata} onChange={setMetadata} />
          </fieldset>
        </fieldset>
        {error && (
          <p className="kn-error" role="alert">
            {error}
          </p>
        )}
        {pending && (
          <p className="kn-progress" role="status">
            <span className="kn-spinner" /> Extracting the source and preparing
            Q&A drafts. This can take up to a minute.
          </p>
        )}
        <div className="kn-actions">
          <button
            type="button"
            className="ln-button-secondary"
            disabled={pending}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button className="ln-button" disabled={pending || !title.trim()}>
            <Icon name="sparkles" size={16} />{" "}
            {pending
              ? "Preparing drafts…"
              : mode === "faq"
                ? "Add FAQ drafts"
                : "Generate Q&A drafts"}
          </button>
        </div>
      </form>
    </Section>
  );
}

function QaCard({
  qa,
  locked,
  busy,
  selected,
  onSelect,
  onSave,
}: {
  qa: CuratedKnowledgeQa;
  locked: boolean;
  busy: boolean;
  selected: boolean;
  onSelect: () => void;
  onSave: (value: {
    question: string;
    answer: string;
    status: CuratedKnowledgeQa["status"];
    expectedRevision: number;
  }) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [question, setQuestion] = useState(qa.question);
  const [answer, setAnswer] = useState(qa.answer);
  const [error, setError] = useState("");
  async function save(status: CuratedKnowledgeQa["status"], edited = false) {
    setError("");
    try {
      await onSave({
        question: edited ? question.trim() : qa.question,
        answer: edited ? answer.trim() : qa.answer,
        status,
        expectedRevision: qa.revision,
      });
      setEditing(false);
    } catch (reason) {
      setError(knowledgeErrorMessage(reason));
    }
  }
  return (
    <article className={`kn-qa-card ${selected ? "is-selected" : ""}`}>
      <div className="ln-title-row">
        <div className="kn-qa-title">
          {!locked && (
            <input
              type="checkbox"
              aria-label={`Select question: ${qa.question}`}
              checked={selected}
              disabled={busy || editing}
              onChange={onSelect}
            />
          )}
          <Badge tone={tone(qa.status)}>{friendlyStatus(qa.status)}</Badge>
          <span>Revision {qa.revision}</span>
        </div>
        {!locked && !editing && (
          <button
            className="ln-button-ghost"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            <Icon name="edit" size={14} /> Edit Q&A
          </button>
        )}
      </div>
      {editing ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save("DRAFT", true);
          }}
        >
          <label className="ln-field">
            <span>Question</span>
            <input
              required
              maxLength={1000}
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
            />
          </label>
          <label className="ln-field">
            <span>Answer</span>
            <textarea
              required
              maxLength={4000}
              rows={5}
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
            />
          </label>
          <p className="ln-muted">
            Keep the answer supported by the source below. An edit returns it to
            draft for review.
          </p>
          <div className="kn-actions">
            <button
              type="button"
              className="ln-button-secondary"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setQuestion(qa.question);
                setAnswer(qa.answer);
              }}
            >
              Cancel edit
            </button>
            <button
              className="ln-button"
              disabled={busy || !question.trim() || !answer.trim()}
            >
              Save draft
            </button>
          </div>
        </form>
      ) : (
        <>
          <h3>{qa.question}</h3>
          <p className="kn-answer">{qa.answer}</p>
        </>
      )}
      <Evidence evidence={qa.evidence} />
      {error && (
        <p className="kn-error" role="alert">
          {error}
        </p>
      )}
      {!locked && !editing && (
        <div className="kn-qa-actions">
          <button
            className="ln-button-secondary"
            disabled={busy || qa.status === "APPROVED"}
            onClick={() => {
              void save("APPROVED");
            }}
          >
            <Icon name="check" size={14} /> Approve answer
          </button>
          <button
            className="ln-button-ghost"
            disabled={busy || qa.status === "REJECTED"}
            onClick={() => {
              void save("REJECTED");
            }}
          >
            Reject
          </button>
          {qa.status !== "DRAFT" && (
            <button
              className="ln-button-ghost"
              disabled={busy}
              onClick={() => {
                void save("DRAFT");
              }}
            >
              Return to draft
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function KnowledgePage({
  onOpenLibrary,
  mode = "server",
}: {
  onOpenLibrary: () => void;
  mode?: "server" | "demo";
}) {
  const location = useLoanLocation();
  const workspace = useWorkspaceActions();
  const staff = useStaff();
  const token = mode === "demo" ? "" : (workspace?.token ?? "");
  const sessionKey = staff
    ? `${staff.session.user.principalId}:${staff.session.user.role}:${staff.session.expiresAt}`
    : token;
  const target = knowledgeCollectionTarget(
    location.page === "Database" ? location.params : new URLSearchParams(),
  );
  return (
    <KnowledgeCollectionPage
      key={`${mode}:${sessionKey}:${target.kind === "collection" ? target.id : target.kind}`}
      onOpenLibrary={onOpenLibrary}
      mode={mode}
      token={token}
      target={target}
    />
  );
}

function KnowledgeCollectionPage({
  onOpenLibrary,
  mode,
  token,
  target,
}: {
  onOpenLibrary: () => void;
  mode: "server" | "demo";
  token: string;
  target: KnowledgeCollectionTarget;
}) {
  const retryCommand = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const [collections, setCollections] = useState<
    readonly KnowledgeCollection[]
  >([]);
  const [collectionId, setCollectionId] = useState("");
  const [documents, setDocuments] = useState<
    readonly CuratedKnowledgeDocument[]
  >([]);
  const [documentId, setDocumentId] = useState("");
  const [document, setDocument] = useState<CuratedKnowledgeDocument>();
  const [versionId, setVersionId] = useState("");
  const [tab, setTab] = useState<Tab>("Sources");
  const [creating, setCreating] = useState(false);
  const [collectionName, setCollectionName] = useState("");
  const [collectionDescription, setCollectionDescription] = useState("");
  const [sourceForm, setSourceForm] = useState<"new" | "replace" | null>(null);
  const [busy, setBusy] = useState("");
  const [loading, setLoading] = useState(Boolean(token));
  const [collectionsLoaded, setCollectionsLoaded] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [qaFilter, setQaFilter] = useState("ALL");
  const [qaSearch, setQaSearch] = useState("");
  const [selectedQaIds, setSelectedQaIds] = useState<string[]>([]);
  const [agents, setAgents] = useState<readonly CuratedKnowledgeAgent[]>([]);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [testQuery, setTestQuery] = useState("");
  const [testProduct, setTestProduct] = useState("");
  const [testLender, setTestLender] = useState("");
  const [testLanguage, setTestLanguage] = useState("");
  const [testResult, setTestResult] = useState<CuratedKnowledgeTestResult>();
  const collection = collections.find((item) => item.id === collectionId);
  const version =
    document?.versions.find((item) => item.id === versionId) ??
    document?.versions.find((item) => item.id === document.currentVersionId);
  const selectedDocument = documents.find((item) => item.id === documentId);
  const approved =
    version?.qas.filter((qa) => qa.status === "APPROVED").length ?? 0;
  const drafts = version?.qas.filter((qa) => qa.status === "DRAFT").length ?? 0;
  const visibleQas =
    version?.qas.filter(
      (qa) =>
        (qaFilter === "ALL" || qa.status === qaFilter) &&
        `${qa.question} ${qa.answer}`
          .toLowerCase()
          .includes(qaSearch.toLowerCase()),
    ) ?? [];
  const locked = version?.status !== "REVIEW";
  const pending = Boolean(busy);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void knowledgeRequest<{ collections: KnowledgeCollection[] }>(
      token,
      "/collections",
      { signal: controller.signal },
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        setCollections(result.collections);
        setCollectionsLoaded(true);
        setCollectionId((previous) =>
          chooseKnowledgeCollection(result.collections, target, previous),
        );
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(knowledgeErrorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [
    token,
    refresh,
    target.kind,
    target.kind === "collection" ? target.id : "",
  ]);

  useEffect(() => {
    setDocument(undefined);
    setVersionId("");
    setSelectedQaIds([]);
    setTestResult(undefined);
    if (!token || !collectionId) {
      setDocumentId("");
      setDocuments([]);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void knowledgeRequest<{ documents: CuratedKnowledgeDocument[] }>(
      token,
      `/collections/${encodeURIComponent(collectionId)}/documents`,
      { signal: controller.signal },
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        setDocuments(result.documents);
        setDocumentId((previous) =>
          result.documents.some((item) => item.id === previous)
            ? previous
            : (result.documents[0]?.id ?? ""),
        );
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(knowledgeErrorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [token, collectionId, refresh]);

  useEffect(() => {
    setSelectedQaIds([]);
    if (!token || !documentId) {
      setDocument(undefined);
      return;
    }
    const controller = new AbortController();
    void knowledgeRequest<{ document: CuratedKnowledgeDocument }>(
      token,
      `/documents/${documentId}`,
      { signal: controller.signal },
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        setDocument(result.document);
        setVersionId((previous) =>
          result.document.versions.some((item) => item.id === previous)
            ? previous
            : result.document.currentVersionId,
        );
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(knowledgeErrorMessage(reason));
      });
    return () => controller.abort();
  }, [token, documentId, refresh]);

  useEffect(() => {
    if (!token || !document || !document.versions.some(activeStatus)) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void knowledgeRequest<{ document: CuratedKnowledgeDocument }>(
        token,
        `/documents/${document.id}`,
        { signal: controller.signal },
      )
        .then((result) => {
          if (controller.signal.aborted) return;
          setDocument(result.document);
          setDocuments((previous) =>
            previous.map((item) =>
              item.id === result.document.id ? result.document : item,
            ),
          );
        })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted)
            setError(knowledgeErrorMessage(reason));
        });
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [token, document]);

  useEffect(() => {
    if (!token || !agentsOpen) return;
    const controller = new AbortController();
    void knowledgeRequest<{ agents: CuratedKnowledgeAgent[] }>(
      token,
      "/agents",
      { signal: controller.signal },
    )
      .then((result) => {
        if (!controller.signal.aborted) setAgents(result.agents);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(knowledgeErrorMessage(reason));
      });
    return () => controller.abort();
  }, [token, agentsOpen, refresh]);

  async function mutate<T>(
    label: string,
    path: string,
    body: unknown,
    method: "POST" | "PATCH" | "PUT" = "POST",
  ): Promise<T> {
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const fingerprint = JSON.stringify({ token, path, method, body });
      if (retryCommand.current?.fingerprint !== fingerprint) {
        retryCommand.current = { fingerprint, key: crypto.randomUUID() };
      }
      const result = await knowledgeRequest<T>(token, path, {
        method,
        body,
        idempotencyKey: retryCommand.current.key,
      });
      retryCommand.current = null;
      return result;
    } finally {
      setBusy("");
    }
  }
  function handleFailure(reason: unknown) {
    setError(knowledgeErrorMessage(reason));
  }
  function showDocument(value: CuratedKnowledgeDocument) {
    setDocument(value);
    setDocumentId(value.id);
    setVersionId(value.currentVersionId);
    setDocuments((previous) =>
      previous.some((item) => item.id === value.id)
        ? previous.map((item) => (item.id === value.id ? value : item))
        : [value, ...previous],
    );
  }
  async function saveQa(
    qa: CuratedKnowledgeQa,
    value: {
      question: string;
      answer: string;
      status: CuratedKnowledgeQa["status"];
      expectedRevision: number;
    },
  ) {
    if (!document || !version) return;
    const result = await mutate<{ document: CuratedKnowledgeDocument }>(
      "Saving Q&A",
      `/documents/${document.id}/versions/${version.id}/qas/${qa.id}`,
      value,
      "PATCH",
    );
    setDocument(result.document);
    setSelectedQaIds((previous) => previous.filter((id) => id !== qa.id));
    setNotice("Q&A review saved.");
  }
  async function approveSelected() {
    if (!document || !version) return;
    setBusy("Approving selected answers");
    setError("");
    try {
      for (const qa of version.qas.filter((item) =>
        selectedQaIds.includes(item.id),
      )) {
        await knowledgeRequest(
          token,
          `/documents/${document.id}/versions/${version.id}/qas/${qa.id}`,
          {
            method: "PATCH",
            body: {
              question: qa.question,
              answer: qa.answer,
              status: "APPROVED",
              expectedRevision: qa.revision,
            },
          },
        );
      }
      setNotice(
        "Selected answers approved. Publish this version when your review is complete.",
      );
    } catch (reason) {
      handleFailure(reason);
    } finally {
      setBusy("");
      setSelectedQaIds([]);
      setRefresh((value) => value + 1);
    }
  }
  async function publication(action: "publish" | "retry") {
    if (!document || !version) return;
    try {
      const result = await mutate<{ document: CuratedKnowledgeDocument }>(
        action === "publish" ? "Publishing knowledge" : "Retrying generation",
        `/documents/${document.id}/versions/${version.id}/${action}`,
        {},
      );
      showDocument(result.document);
      setNotice(
        action === "publish"
          ? "Publication requested. Approved answers become available when processing completes."
          : "Processing retried.",
      );
    } catch (reason) {
      handleFailure(reason);
    }
  }

  return (
    <div className="kn-page">
      <PageHeader
        eyebrow="KNOWLEDGE"
        title="Knowledge database"
        description="Turn your loan documents into answers your agents can trust."
        action={
          <div className="ln-title-row">
            <button className="ln-button-secondary" onClick={onOpenLibrary}>
              <Icon name="folder" size={16} /> Document library
            </button>
            <button
              className="ln-button"
              disabled={!token || pending}
              onClick={() => {
                setCreating(true);
                setSourceForm(null);
              }}
            >
              <Icon name="plus" size={16} /> Create collection
            </button>
          </div>
        }
      />
      <div className="kn-connection-row">
        <span>
          <span
            className={`kn-connection-dot ${token && collections.length ? "is-connected" : ""}`}
          />
          {token
            ? "Workspace knowledge"
            : "Connect to your workspace to get started"}
        </span>
        <div className="kn-connection-actions">
          {token && (
            <button
              className="ln-button-ghost"
              disabled={pending || loading}
              onClick={() => setRefresh((value) => value + 1)}
              aria-label="Refresh knowledge"
            >
              <Icon name="refresh" size={14} />
            </button>
          )}
        </div>
      </div>
      {error && (
        <div className="kn-error" role="alert">
          <Icon name="info" size={17} />
          <span>{error}</span>
          <button
            className="ln-button-ghost"
            disabled={pending}
            onClick={() => setRefresh((value) => value + 1)}
          >
            Refresh
          </button>
        </div>
      )}
      {notice && (
        <p className="kn-notice" role="status">
          <Icon name="check" size={16} />
          {notice}
        </p>
      )}
      {creating && (
        <Section
          title="Create a knowledge collection"
          description="Group sources by loan product, lender, or agency policy, then assign the collection to your agents."
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void (async () => {
                try {
                  const result = await mutate<{
                    collection: KnowledgeCollection;
                  }>("Creating collection", "/collections", {
                    name: collectionName.trim(),
                    description: collectionDescription.trim(),
                  });
                  setCollections((previous) => [
                    ...previous,
                    result.collection,
                  ]);
                  setCollectionId(result.collection.id);
                  window.location.hash = loanPageHref("Database", {
                    collection: result.collection.id,
                  });
                  setCreating(false);
                  setCollectionName("");
                  setCollectionDescription("");
                  setNotice(
                    "Collection created. Add your first source document.",
                  );
                } catch (reason) {
                  handleFailure(reason);
                }
              })();
            }}
            className="kn-source-form"
          >
            <label className="ln-field">
              <span>Collection name</span>
              <input
                required
                maxLength={128}
                value={collectionName}
                onChange={(event) => setCollectionName(event.target.value)}
                placeholder="Home loan knowledge"
              />
            </label>
            <label className="ln-field">
              <span>
                Description <small>Optional</small>
              </span>
              <textarea
                rows={2}
                maxLength={2000}
                value={collectionDescription}
                onChange={(event) =>
                  setCollectionDescription(event.target.value)
                }
                placeholder="Eligibility, document checklists, and our application process."
              />
            </label>
            <div className="kn-actions">
              <button
                type="button"
                className="ln-button-secondary"
                disabled={pending}
                onClick={() => setCreating(false)}
              >
                Cancel
              </button>
              <button
                className="ln-button"
                disabled={pending || !collectionName.trim()}
              >
                {pending ? "Creating…" : "Save collection"}
              </button>
            </div>
          </form>
        </Section>
      )}
      {!token ? (
        <EmptyState
          title={
            target.kind === "none"
              ? "Your source of trusted answers"
              : "Connect to open this database"
          }
          description={
            mode === "demo"
              ? "Knowledge collections are stored in a connected workspace. Switch to your connected agency workspace to open this linked database."
              : "Sign in to your connected agency workspace to upload product information and review answers before your agents use them."
          }
        />
      ) : loading && !collections.length ? (
        <div className="kn-loading" role="status">
          <span className="kn-spinner" /> Loading your knowledge…
        </div>
      ) : target.kind === "invalid" ||
        (collectionsLoaded && target.kind === "collection" && !collection) ? (
        <EmptyState
          title={
            target.kind === "invalid"
              ? "This database link is invalid"
              : "Linked database unavailable"
          }
          description="The linked collection could not be found in this workspace. It may have been removed, or your access may have changed."
          action={
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => {
                window.location.hash = loanPageHref("Database");
              }}
            >
              Browse available databases
            </button>
          }
        />
      ) : error && !collectionsLoaded ? (
        <EmptyState
          title="Knowledge could not be loaded"
          description="Use Refresh above to retry. No different database has been selected."
        />
      ) : !collections.length ? (
        <EmptyState
          title="Start with a collection"
          description="Create a collection for a loan product or your agency policies. Your uploaded source and reviewed answers will be stored securely in your workspace."
          action={
            <button
              className="ln-button-secondary"
              onClick={() => setCreating(true)}
            >
              <Icon name="plus" size={16} /> Create your first collection
            </button>
          }
        />
      ) : (
        <>
          <div className="kn-collection-bar">
            <label className="ln-field">
              <span>Knowledge collection</span>
              <select
                value={collectionId}
                disabled={pending}
                onChange={(event) => {
                  setCollectionId(event.target.value);
                  window.location.hash = loanPageHref("Database", {
                    collection: event.target.value,
                  });
                  setDocumentId("");
                  setSourceForm(null);
                  setNotice("");
                  setAgentsOpen(false);
                }}
              >
                {collections.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <p>
              {collection?.description ||
                "Shared reference knowledge for your assigned agents."}
            </p>
            <button
              className="ln-button-secondary"
              disabled={pending}
              aria-expanded={agentsOpen}
              onClick={() => setAgentsOpen(!agentsOpen)}
            >
              <Icon name="bot" size={16} /> Assign agents
            </button>
            <button
              className="ln-button"
              disabled={pending}
              onClick={() => {
                setSourceForm("new");
                setTab("Sources");
              }}
            >
              <Icon name="upload" size={16} /> Add source
            </button>
          </div>
          {agentsOpen && (
            <Section
              title="Agents using this collection"
              description="Assign agents registered for live execution in your workspace. Uploaded conversation files remain available under AI Agents."
            >
              {!agents.length ? (
                <p className="ln-muted">
                  No registered agents were found. Register an agent in your
                  workspace to assign this knowledge.
                </p>
              ) : (
                <div className="kn-agents">
                  {agents.map((agent) => (
                    <label key={agent.id}>
                      <input
                        type="checkbox"
                        disabled={pending}
                        checked={agent.collectionIds.includes(collectionId)}
                        onChange={(event) => {
                          const assigned = event.target.checked;
                          void (async () => {
                            try {
                              const result = await mutate<{
                                agent: CuratedKnowledgeAgent;
                              }>(
                                "Updating agent knowledge",
                                `/agents/${agent.id}/collections`,
                                {
                                  collectionIds: assigned
                                    ? [...agent.collectionIds, collectionId]
                                    : agent.collectionIds.filter(
                                        (id) => id !== collectionId,
                                      ),
                                },
                                "PUT",
                              );
                              setAgents((previous) =>
                                previous.map((item) =>
                                  item.id === agent.id ? result.agent : item,
                                ),
                              );
                              setNotice(
                                `${agent.name} knowledge assignment updated.`,
                              );
                            } catch (reason) {
                              handleFailure(reason);
                            }
                          })();
                        }}
                      />
                      <span>
                        <strong>{agent.name}</strong>
                        <small>{agent.status}</small>
                      </span>
                      <Icon name="bot" size={18} />
                    </label>
                  ))}
                </div>
              )}
            </Section>
          )}
          {sourceForm && (
            <SourceForm
              key={`${sourceForm}-${sourceForm === "replace" ? documentId : collectionId}`}
              {...(sourceForm === "replace" && document ? { document } : {})}
              busy={pending}
              onCancel={() => setSourceForm(null)}
              onSubmit={async (value) => {
                const path =
                  sourceForm === "replace" && document
                    ? `/documents/${document.id}/versions`
                    : `/collections/${collectionId}/documents`;
                const result = await mutate<{
                  document: CuratedKnowledgeDocument;
                }>("Generating Q&A", path, value);
                showDocument(result.document);
                setSourceForm(null);
                setTab("Q&A");
                setQaFilter("ALL");
                setNotice(
                  result.document.versions.find(
                    (item) => item.id === result.document.currentVersionId,
                  )?.status === "FAILED"
                    ? "Source saved, but draft generation failed. Review the error and retry processing."
                    : "Source saved. Review the generated questions and answers before publishing.",
                );
              }}
            />
          )}
          <div
            className="ln-tabs kn-tabs"
            role="tablist"
            aria-label="Knowledge views"
          >
            {(["Sources", "Q&A", "Test knowledge"] as const).map((item) => (
              <button
                key={item}
                role="tab"
                aria-selected={tab === item}
                className={`ln-tab ${tab === item ? "is-active" : ""}`}
                onClick={() => setTab(item)}
              >
                {item === "Sources" ? (
                  <Icon name="folder" size={15} />
                ) : item === "Q&A" ? (
                  <Icon name="messages" size={15} />
                ) : (
                  <Icon name="sparkles" size={15} />
                )}
                {item}
                {item === "Sources" && <span>{documents.length}</span>}
              </button>
            ))}
          </div>
          {tab === "Sources" && (
            <div role="tabpanel" aria-label="Sources">
              {!documents.length ? (
                <EmptyState
                  title="Add your first source"
                  description="Upload a product document or write a manual FAQ. Every answer keeps its source evidence for review."
                  action={
                    <button
                      className="ln-button-secondary"
                      onClick={() => setSourceForm("new")}
                    >
                      <Icon name="upload" size={16} /> Add source document
                    </button>
                  }
                />
              ) : (
                <div className="kn-source-list">
                  {documents.map((item) => {
                    const latest = item.versions.find(
                      (candidate) => candidate.id === item.currentVersionId,
                    );
                    return (
                      <button
                        className="kn-source-row"
                        key={item.id}
                        disabled={pending}
                        onClick={() => {
                          if (item.id !== documentId) setDocument(undefined);
                          setDocumentId(item.id);
                          setVersionId(item.currentVersionId);
                          setTab("Q&A");
                          setQaFilter("ALL");
                          setSourceForm(null);
                        }}
                      >
                        <span className="kn-source-icon">
                          <Icon name="file" size={23} />
                        </span>
                        <span className="kn-source-name">
                          <strong>{item.title}</strong>
                          <small>
                            {latest?.metadata.loanProduct} ·{" "}
                            {latest?.metadata.language}{" "}
                            {latest?.metadata.lender
                              ? `· ${latest.metadata.lender}`
                              : ""}
                          </small>
                          <small>
                            {latest?.sourceType} · Version {latest?.number} ·
                            Added {dateLabel(item.createdAt)}
                          </small>
                        </span>
                        <span className="kn-source-count">
                          <strong>
                            {latest?.qaCount ?? latest?.qas.length ?? 0}
                          </strong>
                          <small>Q&A</small>
                        </span>
                        <span className="kn-source-status">
                          <Badge tone={tone(latest?.status ?? "")}>
                            {friendlyStatus(latest?.status ?? "PROCESSING")}
                          </Badge>
                          {item.publishedVersionId &&
                            item.publishedVersionId !==
                              item.currentVersionId && (
                              <small>Earlier version is live</small>
                            )}
                        </span>
                        <Icon name="chevron-right" size={18} />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {tab === "Q&A" && (
            <div role="tabpanel" aria-label="Q&A">
              {!documents.length ? (
                <EmptyState
                  title="No questions yet"
                  description="Add a source to generate draft answers, or enter a manual FAQ."
                />
              ) : (
                <>
                  <div className="kn-review-selector">
                    <label className="ln-field">
                      <span>Source</span>
                      <select
                        value={documentId}
                        disabled={pending}
                        onChange={(event) => {
                          setDocumentId(event.target.value);
                          setVersionId("");
                          setDocument(undefined);
                        }}
                      >
                        {documents.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    {document && (
                      <label className="ln-field">
                        <span>Version</span>
                        <select
                          value={version?.id ?? ""}
                          disabled={pending}
                          onChange={(event) => {
                            setVersionId(event.target.value);
                            setSelectedQaIds([]);
                          }}
                        >
                          {document.versions.map((item) => (
                            <option key={item.id} value={item.id}>
                              Version {item.number} ·{" "}
                              {friendlyStatus(item.status)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <button
                      className="ln-button-secondary"
                      disabled={
                        pending ||
                        !document ||
                        Boolean(document.versions.some(activeStatus))
                      }
                      onClick={() => setSourceForm("replace")}
                    >
                      <Icon name="upload" size={15} /> Replace source
                    </button>
                  </div>
                  {!version ? (
                    <div className="kn-loading" role="status">
                      <span className="kn-spinner" /> Loading source details…
                    </div>
                  ) : (
                    <>
                      <div className="kn-review-banner">
                        <div>
                          <Badge tone={tone(version.status)}>
                            {friendlyStatus(version.status)}
                          </Badge>
                          <h2>{document?.title ?? selectedDocument?.title}</h2>
                          <p>
                            Version {version.number} ·{" "}
                            {version.metadata.loanProduct} ·{" "}
                            {version.metadata.language}
                            {version.metadata.lender
                              ? ` · ${version.metadata.lender}`
                              : ""}
                          </p>
                          <p>
                            {version.generation?.mode === "AI"
                              ? "AI generated drafts"
                              : version.generation?.mode === "EXTRACTIVE"
                                ? "Extracted from source passages · Review and refine each question"
                                : version.generation?.mode === "MANUAL"
                                  ? "Manually authored FAQ"
                                  : "Preparing source"}
                            {version.metadata.effectiveFrom
                              ? ` · Effective ${dateLabel(version.metadata.effectiveFrom)}`
                              : ""}
                            {version.metadata.effectiveUntil
                              ? ` until ${dateLabel(version.metadata.effectiveUntil)}`
                              : ""}
                          </p>
                        </div>
                        <div className="kn-review-count">
                          <strong>
                            {approved}
                            <span> / {version.qas.length}</span>
                          </strong>
                          <small>answers approved</small>
                        </div>
                      </div>
                      {(version.status === "REVIEW" ||
                        version.status === "PUBLISHING") && (
                        <div className="kn-publish-bar">
                          <p>
                            {version.status === "PUBLISHING"
                              ? "Publishing approved knowledge. This view updates automatically."
                              : `${approved} approved answer${approved === 1 ? "" : "s"} will be published. ${version.qas.length - approved} draft or rejected answer${version.qas.length - approved === 1 ? "" : "s"} excluded. ${drafts} draft${drafts === 1 ? "" : "s"} to review.`}
                            {document?.publishedVersionId &&
                            document.publishedVersionId !== version.id
                              ? " The current published version remains available until this one is ready."
                              : ""}
                          </p>
                          <button
                            className="ln-button"
                            disabled={
                              pending ||
                              !approved ||
                              version.status !== "REVIEW"
                            }
                            onClick={() => {
                              void publication("publish");
                            }}
                          >
                            <Icon name="check-check" size={16} /> Publish
                            approved answers
                          </button>
                        </div>
                      )}
                      {activeStatus(version) && (
                        <p className="kn-progress" role="status">
                          <span className="kn-spinner" />
                          {version.status === "PROCESSING"
                            ? "Preparing source and Q&A drafts…"
                            : "Publishing knowledge…"}
                        </p>
                      )}
                      {version.status === "FAILED" && (
                        <div className="kn-error" role="alert">
                          <span>
                            We could not process this version.{" "}
                            {version.failureCode
                              ?.replaceAll("_", " ")
                              .toLowerCase()}
                            .{" "}
                            {version.ingestionId
                              ? "Upload a replacement source to publish again."
                              : "Retry processing to regenerate draft answers."}
                            {document?.publishedVersionId
                              ? " Your previously published source remains available."
                              : ""}
                          </span>
                          <button
                            className="ln-button-secondary"
                            disabled={pending}
                            onClick={() => {
                              if (version.ingestionId) setSourceForm("replace");
                              else void publication("retry");
                            }}
                          >
                            {version.ingestionId
                              ? "Upload replacement"
                              : "Retry processing"}
                          </button>
                        </div>
                      )}
                      {version.qas.length > 0 && (
                        <>
                          <div className="kn-qa-toolbar">
                            <label className="ln-field">
                              <span className="ln-sr-only">
                                Search questions
                              </span>
                              <input
                                type="search"
                                value={qaSearch}
                                onChange={(event) =>
                                  setQaSearch(event.target.value)
                                }
                                placeholder="Search questions and answers…"
                              />
                            </label>
                            <label className="ln-field">
                              <span className="ln-sr-only">Review status</span>
                              <select
                                value={qaFilter}
                                onChange={(event) =>
                                  setQaFilter(event.target.value)
                                }
                              >
                                <option value="ALL">All statuses</option>
                                <option value="DRAFT">Draft</option>
                                <option value="APPROVED">Approved</option>
                                <option value="REJECTED">Rejected</option>
                              </select>
                            </label>
                            {!locked && (
                              <>
                                <label className="kn-select-all">
                                  <input
                                    type="checkbox"
                                    disabled={pending || !visibleQas.length}
                                    checked={Boolean(
                                      visibleQas.length &&
                                      visibleQas.every((qa) =>
                                        selectedQaIds.includes(qa.id),
                                      ),
                                    )}
                                    onChange={(event) =>
                                      setSelectedQaIds(
                                        event.target.checked
                                          ? visibleQas.map((qa) => qa.id)
                                          : [],
                                      )
                                    }
                                  />
                                  Select visible
                                </label>
                                <button
                                  className="ln-button-secondary"
                                  disabled={pending || !selectedQaIds.length}
                                  onClick={() => {
                                    void approveSelected();
                                  }}
                                >
                                  Approve selected ({selectedQaIds.length})
                                </button>
                              </>
                            )}
                          </div>
                          <div className="kn-qas">
                            {visibleQas.map((qa) => (
                              <QaCard
                                key={`${qa.id}-${qa.revision}`}
                                qa={qa}
                                locked={locked}
                                busy={pending}
                                selected={selectedQaIds.includes(qa.id)}
                                onSelect={() =>
                                  setSelectedQaIds((previous) =>
                                    previous.includes(qa.id)
                                      ? previous.filter((id) => id !== qa.id)
                                      : [...previous, qa.id],
                                  )
                                }
                                onSave={(value) => saveQa(qa, value)}
                              />
                            ))}
                            {!visibleQas.length && (
                              <EmptyState
                                title="No matching questions"
                                description="Try another search or review status."
                              />
                            )}
                          </div>
                        </>
                      )}
                      {version.chunks.length > 0 && (
                        <details className="kn-full-source">
                          <summary>
                            Read extracted source · {version.chunks.length}{" "}
                            passages
                          </summary>
                          {version.chunks.map((chunk) => (
                            <div key={chunk.chunkIndex}>
                              <small>
                                {chunk.locations
                                  .map(evidenceLocationLabel)
                                  .join(" · ")}
                              </small>
                              <p>{chunk.content}</p>
                            </div>
                          ))}
                        </details>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          )}
          {tab === "Test knowledge" && (
            <div
              role="tabpanel"
              aria-label="Test knowledge"
              className="kn-test-layout"
            >
              <Section
                title="Ask your published knowledge"
                description="Check the approved answers and source evidence before assigning a collection to an agent. Drafts are excluded."
              >
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    setTestResult(undefined);
                    void (async () => {
                      try {
                        const result = await mutate<CuratedKnowledgeTestResult>(
                          "Testing knowledge",
                          `/collections/${collectionId}/test`,
                          {
                            query: testQuery.trim(),
                            ...(testProduct
                              ? { loanProduct: testProduct }
                              : {}),
                            ...(testLender.trim()
                              ? { lender: testLender.trim() }
                              : {}),
                            ...(testLanguage.trim()
                              ? { language: testLanguage.trim() }
                              : {}),
                          },
                        );
                        setTestResult(result);
                      } catch (reason) {
                        handleFailure(reason);
                      }
                    })();
                  }}
                  className="kn-source-form"
                >
                  <label className="ln-field">
                    <span>Your question</span>
                    <textarea
                      required
                      maxLength={512}
                      rows={3}
                      value={testQuery}
                      onChange={(event) => setTestQuery(event.target.value)}
                      placeholder="What documents are needed for a home loan?"
                    />
                  </label>
                  <details className="kn-test-filters">
                    <summary>Filter by product, lender, or language</summary>
                    <div className="ln-form-grid">
                      <label className="ln-field">
                        <span>Test loan product</span>
                        <select
                          value={testProduct}
                          onChange={(event) =>
                            setTestProduct(event.target.value)
                          }
                        >
                          <option value="">Any product</option>
                          {loanProducts.map((product) => (
                            <option key={product}>{product}</option>
                          ))}
                        </select>
                      </label>
                      <label className="ln-field">
                        <span>Test lender</span>
                        <input
                          value={testLender}
                          maxLength={200}
                          onChange={(event) =>
                            setTestLender(event.target.value)
                          }
                          placeholder="Any lender"
                        />
                      </label>
                      <label className="ln-field">
                        <span>Test language</span>
                        <input
                          value={testLanguage}
                          maxLength={50}
                          onChange={(event) =>
                            setTestLanguage(event.target.value)
                          }
                          placeholder="Any language"
                        />
                      </label>
                    </div>
                  </details>
                  <button
                    className="ln-button"
                    disabled={pending || !testQuery.trim()}
                  >
                    <Icon name="sparkles" size={16} />
                    {busy === "Testing knowledge"
                      ? "Searching knowledge…"
                      : "Test question"}
                  </button>
                </form>
              </Section>
              {testResult ? (
                <Section
                  title={
                    testResult.kind === "FOUND"
                      ? "Answer with evidence"
                      : testResult.kind === "KNOWLEDGE_CONFLICT"
                        ? "Conflicting knowledge found"
                        : "No reliable answer found"
                  }
                  description={
                    testResult.kind === "KNOWLEDGE_CONFLICT"
                      ? "The published sources disagree. Review their evidence before giving an answer."
                      : testResult.kind === "NO_RELIABLE_EVIDENCE"
                        ? "The published collection does not support an answer. Add or update a source, or ask a team member."
                        : "Retrieved from published, approved knowledge."
                  }
                >
                  {testResult.answer && (
                    <p className="kn-test-answer">{testResult.answer}</p>
                  )}
                  {testResult.matches.map((match) => (
                    <article
                      key={`${match.versionId}-${match.qaId}`}
                      className="kn-test-match"
                    >
                      <div className="ln-title-row">
                        <strong>{match.title}</strong>
                        <Badge tone="green">Published source</Badge>
                      </div>
                      <h3>{match.question}</h3>
                      <p className="kn-answer">{match.answer}</p>
                      <small>
                        {match.metadata.loanProduct} · {match.metadata.language}{" "}
                        · Source version {match.versionId.slice(0, 8)}
                      </small>
                      <Evidence evidence={match.evidence} />
                    </article>
                  ))}
                </Section>
              ) : (
                <div className="kn-test-placeholder">
                  <span>
                    <Icon name="messages" size={28} />
                  </span>
                  <h3>See what your agents will know</h3>
                  <p>
                    Test a common customer question. You’ll see the reviewed
                    answer and the original source passages that support it.
                  </p>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
