import { useEffect, useRef, useState } from "react";
import {
  CHATGPT_AGENT_PROMPT,
  MAX_AGENT_FILE_BYTES,
  parseAgentJson,
  STARTER_AGENT_JSON,
  type AgentDocument,
} from "./agent-json";
import type { Agent } from "./types";
import { Badge, Icon } from "./ui";
import "./AgentImportPanel.css";

export function downloadAgentFile(
  content: string,
  fileName: string,
  type = "application/json",
) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName.replace(/[/\\]/g, "-");
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function agentLanguage(locale: string) {
  try {
    return (
      new Intl.DisplayNames(["en"], { type: "language" }).of(
        locale.split("-")[0]!,
      ) ?? locale
    );
  } catch {
    return locale;
  }
}

export function AgentJsonPreview({ document }: { document: AgentDocument }) {
  const nodes = document.flow.nodes;
  const start = nodes.find((node) => node.data.step === 0);
  return (
    <div className="ln-agent-preview">
      <div className="ln-title-row">
        <div>
          <span className="ln-manage-kicker">CONFIGURATION PREVIEW</span>
          <h3>{document.title}</h3>
        </div>
        <Badge tone="orange">File v{document.version}</Badge>
      </div>
      <dl className="ln-agent-summary">
        <div>
          <dt>AI name</dt>
          <dd>{document.ai_name}</dd>
        </div>
        <div>
          <dt>Language</dt>
          <dd>
            {agentLanguage(document.lang)} · {document.lang}
          </dd>
        </div>
        <div>
          <dt>Conversation</dt>
          <dd>
            {nodes.length} steps · {document.flow.edges.length} connections
          </dd>
        </div>
        <div>
          <dt>Starts at</dt>
          <dd>{start?.data.title}</dd>
        </div>
      </dl>
      <details className="ln-agent-disclosure" open>
        <summary>Agent instructions</summary>
        <p className="ln-agent-instructions">
          {document.advanced_settings.advanced_prompt}
        </p>
      </details>
      <details className="ln-agent-disclosure">
        <summary>Conversation steps ({nodes.length})</summary>
        <div className="ln-agent-steps">
          {nodes.map((node) => (
            <article key={node.id}>
              <div className="ln-title-row">
                <strong>{node.data.title}</strong>
                <Badge>
                  {node.data.step === 0
                    ? "Start"
                    : node.type === "end" ||
                        node.data.type === "end" ||
                        node.data.segment_type === "end"
                      ? "End"
                      : "Step"}
                </Badge>
              </div>
              <p>{node.data.prompt || node.data.description}</p>
              {node.data.capture_guidance && (
                <p className="ln-muted">
                  Capture: {node.data.capture_guidance}
                </p>
              )}
              {document.flow.edges
                .filter((edge) => edge.source === node.id)
                .map((edge) => (
                  <div className="ln-agent-route" key={edge.id}>
                    <span>{edge.sourceHandle}</span>
                    <Icon name="arrow-right" size={13} />
                    <strong>
                      {
                        nodes.find((target) => target.id === edge.target)?.data
                          .title
                      }
                    </strong>
                  </div>
                ))}
            </article>
          ))}
        </div>
      </details>
    </div>
  );
}

export function AgentGenerationGuide() {
  const [message, setMessage] = useState("");
  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(CHATGPT_AGENT_PROMPT);
      setMessage(
        "Prompt copied. Paste it into ChatGPT and add your requirements.",
      );
    } catch {
      setMessage(
        "Select the prompt above to copy it, or download the prompt file.",
      );
    }
  }
  return (
    <details className="ln-agent-guide ln-panel">
      <summary>
        <Icon name="sparkles" size={18} />
        <span>Create your agent with ChatGPT</span>
        <Icon name="chevron-down" size={16} />
      </summary>
      <div className="ln-agent-guide-body">
        <ol>
          <li>
            Copy the prompt below into ChatGPT and add your agency’s
            requirements.
          </li>
          <li>
            Ask ChatGPT to return a complete <strong>.json</strong> file. The
            prompt includes a compatible example.
          </li>
          <li>
            Upload the file here, review the instructions, and save your agent.
          </li>
        </ol>
        <label className="ln-field">
          <span>ChatGPT generation prompt</span>
          <textarea
            readOnly
            rows={7}
            value={CHATGPT_AGENT_PROMPT}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
        <div className="ln-agent-actions">
          <button
            type="button"
            className="ln-button-secondary"
            onClick={() => {
              void copyPrompt();
            }}
          >
            <Icon name="file" size={15} />
            Copy prompt
          </button>
          <button
            type="button"
            className="ln-button-ghost"
            onClick={() =>
              downloadAgentFile(
                CHATGPT_AGENT_PROMPT,
                "durbash-chatgpt-prompt.txt",
                "text/plain",
              )
            }
          >
            <Icon name="download" size={15} />
            Download prompt
          </button>
          <button
            type="button"
            className="ln-button-ghost"
            onClick={() =>
              downloadAgentFile(
                STARTER_AGENT_JSON,
                "durbash-loan-agent-example.json",
              )
            }
          >
            <Icon name="download" size={15} />
            Example JSON
          </button>
        </div>
        {message && (
          <p role="status" className="ln-muted">
            {message}
          </p>
        )}
      </div>
    </details>
  );
}

type ValidImport = Extract<ReturnType<typeof parseAgentJson>, { ok: true }>;

export function AgentImportPanel({
  existing,
  agents,
  onSave,
  onCancel,
}: {
  existing?: Agent;
  agents: Agent[];
  onSave: (
    name: string,
    configuration: NonNullable<Agent["configuration"]>,
  ) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(existing?.name ?? "");
  const [fileName, setFileName] = useState("");
  const [result, setResult] = useState<ValidImport | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const request = useRef(0);
  const nameEdited = useRef(Boolean(existing));
  const panel = useRef<HTMLElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    panel.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    nameInput.current?.focus({ preventScroll: true });
    return () => {
      request.current += 1;
    };
  }, []);

  async function readFile(file: File) {
    const currentRequest = ++request.current;
    setResult(null);
    setErrors([]);
    setFileName(file.name);
    setLoading(false);
    if (!/\.json$/i.test(file.name)) {
      setErrors(["Choose a .json file exported from ChatGPT or Durbash."]);
      return;
    }
    if (file.size > MAX_AGENT_FILE_BYTES) {
      setErrors([
        "This file is too large. Choose an agent JSON file up to 256 KB.",
      ]);
      return;
    }
    setLoading(true);
    try {
      const parsed = parseAgentJson(await file.text());
      if (request.current !== currentRequest) return;
      if (parsed.ok) {
        setResult(parsed);
        if (!nameEdited.current) setName(parsed.document.ai_name.slice(0, 120));
      } else {
        setErrors(parsed.errors);
      }
    } catch {
      if (request.current === currentRequest)
        setErrors(["This file could not be read. Please choose it again."]);
    } finally {
      if (request.current === currentRequest) setLoading(false);
    }
  }

  const duplicate =
    result &&
    agents.find(
      (agent) =>
        agent.id !== existing?.id &&
        agent.configuration?.document.id === result.document.id,
    );
  const duplicateName = agents.some(
    (agent) =>
      agent.id !== existing?.id &&
      agent.name.trim().toLowerCase() === name.trim().toLowerCase(),
  );
  const canSave = Boolean(
    result && name.trim() && !loading && !duplicate && !duplicateName,
  );
  return (
    <section
      ref={panel}
      className="ln-panel ln-agent-import"
      aria-labelledby="agent-import-heading"
    >
      <div className="ln-title-row">
        <div>
          <span className="ln-manage-kicker">
            {existing ? "UPDATE CONFIGURATION" : "NEW WHATSAPP ASSISTANT"}
          </span>
          <h2 id="agent-import-heading">
            {existing
              ? `Upload JSON for ${existing.name}`
              : "Create agent from JSON"}
          </h2>
        </div>
        <button
          className="ln-icon-button"
          aria-label="Close JSON upload"
          onClick={onCancel}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="ln-agent-progress" aria-label="Import progress">
        <span className="is-current">
          <b>1</b>Upload file
        </span>
        <Icon name="chevron-right" size={14} />
        <span className={result ? "is-current" : ""}>
          <b>2</b>Review agent
        </span>
        <Icon name="chevron-right" size={14} />
        <span>
          <b>3</b>Save
        </span>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSave || !result) return;
          onSave(name.trim(), {
            document: result.document,
            fileName,
            importedAt: new Date().toISOString(),
            revision: (existing?.configuration?.revision ?? 0) + 1,
          });
        }}
      >
        <div className="ln-agent-import-grid">
          <div className="ln-agent-upload-fields">
            <label className="ln-field">
              <span>Agent name</span>
              <input
                ref={nameInput}
                required
                maxLength={120}
                value={name}
                placeholder="e.g. Asha · Loan enquiries"
                onChange={(event) => {
                  nameEdited.current = true;
                  setName(event.target.value);
                }}
              />
            </label>
            {duplicateName && (
              <p className="ln-manage-error">
                An agent already uses this name. Choose a different name.
              </p>
            )}
            <label
              className={`ln-agent-dropzone ${dragging ? "is-dragging" : ""}`}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                const file = event.dataTransfer.files[0];
                if (file) void readFile(file);
              }}
            >
              <span className="ln-agent-upload-symbol">
                <Icon name="upload" size={24} />
              </span>
              <strong>{fileName || "Upload your agent JSON"}</strong>
              <span>Drop a file here or choose one below</span>
              <input
                className="ln-agent-file-input"
                type="file"
                accept=".json,application/json"
                aria-label="Upload agent JSON"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void readFile(file);
                }}
              />
              <span className="ln-agent-file-button">
                {fileName ? "Choose another JSON file" : "Choose JSON file"}
              </span>
              <small>.json files · up to 256 KB</small>
            </label>
            <p className="ln-muted">
              Generate a file in ChatGPT using the prompt on this page, or
              upload an existing Durbash agent configuration.
            </p>
            {existing?.configuration && (
              <div className="ln-agent-existing">
                <Icon name="file" size={17} />
                <span>
                  Current file:{" "}
                  <strong>{existing.configuration.fileName}</strong>
                  <small>
                    Replaced only when you save. Your agent’s campaign links
                    stay attached.
                  </small>
                </span>
              </div>
            )}
          </div>
          <div className="ln-agent-review-area" aria-busy={loading}>
            {loading && <p role="status">Reading and validating {fileName}…</p>}
            {errors.length > 0 && (
              <div className="ln-agent-validation-errors" role="alert">
                <strong>This file needs a correction</strong>
                <ul>
                  {errors.map((error, index) => (
                    <li key={index}>{error}</li>
                  ))}
                </ul>
                <p>
                  Ask ChatGPT to correct these issues, then upload the complete
                  JSON again.
                </p>
              </div>
            )}
            {duplicate && (
              <p role="alert" className="ln-agent-validation-errors">
                This configuration is already attached to {duplicate.name}. Open
                that agent’s configuration to replace its file.
              </p>
            )}
            {result ? (
              <>
                <p className="ln-agent-valid" role="status">
                  <Icon name="check" size={16} />
                  File structure and connections validated
                </p>
                {result.warnings.length > 0 && (
                  <div className="ln-agent-import-warning">
                    <strong>Review before saving</strong>
                    <ul>
                      {result.warnings.map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <AgentJsonPreview document={result.document} />
              </>
            ) : (
              !loading &&
              !errors.length && (
                <div className="ln-agent-preview-empty">
                  <Icon name="bot" size={34} />
                  <h3>Your agent preview appears here</h3>
                  <p>
                    Review its instructions, language, and conversation steps
                    before saving.
                  </p>
                </div>
              )
            )}
          </div>
        </div>
        <div className="ln-agent-save-bar">
          <p className="ln-muted">
            <Icon name="info" size={15} />
            Saved to this workspace. Live WhatsApp execution is not connected.
          </p>
          <div className="ln-agent-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={onCancel}
            >
              Cancel
            </button>
            <button className="ln-button" disabled={!canSave}>
              {existing ? "Save replacement" : "Save agent"}
              <Icon name="check" size={16} />
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
