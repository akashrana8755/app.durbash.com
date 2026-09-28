import { useEffect, useRef, useState } from "react";
import {
  readAIProviderSettings,
  saveAIProviderSettings,
  testAIProviderSettings,
  AIProviderRequestError,
  type AIProviderDraft,
  type AIProviderSettings,
  type AIProviderTestResult,
} from "./ai-provider-api";
import { useStaff } from "./Staff";
import { Badge, Icon, PageHeader } from "./ui";
import "./AIProviderPage.css";

const time = (value: string) =>
  new Date(value).toLocaleString("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  });
const statusLabels: Record<AIProviderSettings["connectionStatus"], string> = {
  NOT_CONFIGURED: "Not configured",
  UNTESTED: "Not tested",
  CONNECTED: "Connected",
  FAILED: "Connection failed",
};
function testError(code: string | null) {
  switch (code) {
    case "INVALID_KEY":
      return "The API key was rejected. Check the key or replace it.";
    case "MODEL_UNAVAILABLE":
      return "A selected model is unavailable for this key. Check model access in your OpenAI account.";
    case "RATE_LIMITED":
      return "OpenAI could not complete the test because of an account limit. Check your API billing and limits.";
    case "TIMEOUT":
      return "OpenAI did not finish the test in time. Try again shortly.";
    case "LIVE_DISABLED":
      return "Connection testing is disabled on this server. Ask your administrator to enable it.";
    case "NOT_CONFIGURED":
      return "Add an API key before testing the connection.";
    default:
      return "The connection test did not pass. Check your OpenAI account and try again.";
  }
}

export function AIProviderPage() {
  const staff = useStaff();
  if (staff?.session.user.role !== "OWNER") return null;
  return <OwnerAIProviderPage />;
}

function OwnerAIProviderPage() {
  const [settings, setSettings] = useState<AIProviderSettings | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [conversationModel, setConversationModel] = useState("");
  const [documentModel, setDocumentModel] = useState("");
  const [busy, setBusy] = useState<"loading" | "saving" | "testing" | null>(
    "loading",
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<AIProviderTestResult | null>(null);
  const [reload, setReload] = useState(0);
  const [stale, setStale] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setBusy("loading");
    setError("");
    setNotice("");
    setApiKey("");
    setResult(null);
    setStale(false);
    void readAIProviderSettings(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setSettings(value);
        setConversationModel(value.conversationModel);
        setDocumentModel(value.documentModel);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setSettings(null);
        setError(
          caught instanceof Error
            ? caught.message
            : "AI settings could not be loaded.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(null);
      });
    return () => {
      mounted.current = false;
      controller.abort();
      // The credential lives only in this component; leaving Settings discards it.
    };
  }, [reload]);

  const changed = Boolean(
    settings &&
    (apiKey.trim() ||
      conversationModel !== settings.conversationModel ||
      documentModel !== settings.documentModel),
  );
  const valid = Boolean(
    settings &&
    settings.storageAvailable &&
    !stale &&
    (settings.keyLast4 || apiKey.trim()) &&
    settings.allowedModels.includes(conversationModel) &&
    settings.allowedModels.includes(documentModel),
  );
  const edit = (change: () => void) => {
    change();
    setResult(null);
    setError("");
    setNotice("");
  };
  const draft = (): AIProviderDraft => ({
    revision: settings!.revision,
    conversationModel,
    documentModel,
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  });
  const save = async () => {
    if (!settings || !valid || busy || !changed) return;
    const candidate = draft();
    setApiKey("");
    setBusy("saving");
    setError("");
    setNotice("");
    setResult(null);
    try {
      const saved = await saveAIProviderSettings(candidate);
      if (!mounted.current) return;
      setSettings(saved);
      setConversationModel(saved.conversationModel);
      setDocumentModel(saved.documentModel);
      setNotice(
        "AI settings saved. Test the saved connection to check the selected models.",
      );
    } catch (caught) {
      if (mounted.current) {
        setError(
          caught instanceof Error
            ? caught.message
            : "AI settings could not be saved.",
        );
        if (caught instanceof AIProviderRequestError && caught.status === 409)
          setStale(true);
      }
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const testConnection = async () => {
    if (!settings || !valid || busy) return;
    setBusy("testing");
    setError("");
    setNotice("");
    setResult(null);
    try {
      const candidate = draft();
      const tested = await testAIProviderSettings(candidate);
      if (!mounted.current) return;
      if (tested.settings.revision !== candidate.revision) {
        setStale(true);
        setError(
          "AI settings changed during the test. Reload before testing or saving again.",
        );
        return;
      }
      setSettings(tested.settings);
      setResult(tested);
    } catch (caught) {
      if (mounted.current) {
        setError(
          caught instanceof Error
            ? caught.message
            : "The connection could not be tested.",
        );
        if (caught instanceof AIProviderRequestError && caught.status === 409)
          setStale(true);
      }
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  return (
    <div className="ln-staff-page ln-ai-provider-page">
      <PageHeader
        eyebrow="SETTINGS"
        title="AI Provider"
        description="Connect OpenAI for customer replies and document analysis across your workspace."
      />
      {busy === "loading" && (
        <p role="status" className="ln-muted">
          Loading AI settings…
        </p>
      )}
      {error && (
        <div className="ln-ai-provider-alert" role="alert">
          <p>{error}</p>
          <button
            className="ln-button-secondary"
            type="button"
            disabled={Boolean(busy)}
            onClick={() => setReload((value) => value + 1)}
          >
            Reload settings
          </button>
        </div>
      )}
      {notice && (
        <p role="status" className="ln-manage-notice">
          {notice}
        </p>
      )}
      {settings && busy !== "loading" && (
        <>
          <section
            className="ln-panel ln-staff-card ln-ai-provider-card"
            aria-labelledby="openai-title"
          >
            <div className="ln-ai-provider-heading">
              <div className="ln-ai-provider-brand">
                <span className="ln-ai-provider-icon">
                  <Icon name="sparkles" size={24} />
                </span>
                <div>
                  <h2 id="openai-title">OpenAI API</h2>
                  <p>One connection for all campaigns</p>
                </div>
              </div>
              <div className="ln-ai-provider-status">
                <span>Saved connection</span>
                <Badge
                  tone={
                    settings.connectionStatus === "CONNECTED"
                      ? "green"
                      : settings.connectionStatus === "FAILED"
                        ? "red"
                        : "neutral"
                  }
                >
                  {statusLabels[settings.connectionStatus]}
                </Badge>
              </div>
            </div>
            {settings.connectionStatus === "FAILED" && (
              <p className="ln-ai-provider-failure">
                {testError(settings.lastErrorCode)}
              </p>
            )}
            {!settings.storageAvailable && (
              <p className="ln-ai-provider-alert" role="alert">
                Secure key storage is not configured on this server. Ask your
                administrator to finish setup before changing AI settings.
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
              autoComplete="off"
            >
              <fieldset
                disabled={Boolean(busy) || !settings.storageAvailable || stale}
              >
                <div className="ln-ai-provider-key">
                  <label className="ln-field" htmlFor="openai-api-key">
                    {settings.keyLast4 ? "Replace API key" : "Add API key"}
                    <input
                      id="openai-api-key"
                      aria-label={
                        settings.keyLast4 ? "Replace API key" : "Add API key"
                      }
                      type="password"
                      value={apiKey}
                      autoComplete="new-password"
                      spellCheck={false}
                      autoCapitalize="none"
                      maxLength={512}
                      onChange={(event) =>
                        edit(() => setApiKey(event.target.value))
                      }
                      placeholder={
                        settings.keyLast4
                          ? "Enter a new key to replace the saved key"
                          : "Paste your OpenAI API key"
                      }
                      aria-describedby="openai-key-help"
                    />
                    <small id="openai-key-help">
                      {settings.keyLast4
                        ? `Saved key ending in ${settings.keyLast4}. Leave blank to keep it.`
                        : "Your key is stored securely and is never shown again."}
                    </small>
                  </label>
                  {settings.source === "environment" && (
                    <p className="ln-ai-provider-help">
                      Currently using the key configured on the server. Saving a
                      replacement applies it to this workspace.
                    </p>
                  )}
                </div>
                <div className="ln-ai-provider-models">
                  <label
                    className="ln-field"
                    htmlFor="openai-conversation-model"
                  >
                    Conversation model
                    <select
                      id="openai-conversation-model"
                      aria-label="Conversation model"
                      value={conversationModel}
                      onChange={(event) =>
                        edit(() => setConversationModel(event.target.value))
                      }
                    >
                      {!settings.allowedModels.includes(conversationModel) && (
                        <option value={conversationModel} disabled>
                          {conversationModel} · unavailable
                        </option>
                      )}
                      {settings.allowedModels.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                    <small>Customer replies and CRM tool calls.</small>
                  </label>
                  <label className="ln-field" htmlFor="openai-document-model">
                    Document extraction model
                    <select
                      id="openai-document-model"
                      aria-label="Document extraction model"
                      value={documentModel}
                      onChange={(event) =>
                        edit(() => setDocumentModel(event.target.value))
                      }
                    >
                      {!settings.allowedModels.includes(documentModel) && (
                        <option value={documentModel} disabled>
                          {documentModel} · unavailable
                        </option>
                      )}
                      {settings.allowedModels.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                    <small>
                      Reading uploaded documents and extracting loan details.
                    </small>
                  </label>
                </div>
                <div className="ln-ai-provider-form-actions">
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={!valid}
                    onClick={() => {
                      void testConnection();
                    }}
                  >
                    <Icon name="refresh" size={16} />
                    {busy === "testing"
                      ? "Testing connection…"
                      : "Test connection"}
                  </button>
                  <button
                    type="submit"
                    className="ln-button-primary"
                    disabled={!valid || !changed}
                  >
                    {busy === "saving" ? "Saving…" : "Save settings"}
                  </button>
                </div>
                <p className="ln-ai-provider-help">
                  Testing checks both selected models with small API requests
                  that may incur a small charge. Test results for unsaved
                  changes do not apply them.
                </p>
              </fieldset>
            </form>
            {result && (
              <div
                className={`ln-ai-provider-test ${result.success ? "is-success" : "is-failure"}`}
                role={result.success ? "status" : "alert"}
              >
                <strong>
                  {result.success
                    ? "Connection test passed"
                    : "Connection test failed"}
                </strong>
                <p>
                  {result.success
                    ? result.persisted
                      ? "The saved key and selected models are ready to use."
                      : "These changes passed the test. Save settings to apply them."
                    : testError(result.errorCode)}
                </p>
                <small>
                  Checked {time(result.checkedAt)} IST
                  {!result.persisted ? " · Unsaved settings" : ""}
                </small>
              </div>
            )}
            <div className="ln-ai-provider-metadata">
              <div>
                <span>Last updated</span>
                <strong>
                  {settings.updatedAt
                    ? time(settings.updatedAt) + " IST"
                    : "No workspace changes yet"}
                </strong>
                {settings.updatedBy && (
                  <small>by {settings.updatedBy.displayName}</small>
                )}
              </div>
              <div>
                <span>Last saved connection test</span>
                <strong>
                  {settings.testedAt
                    ? time(settings.testedAt) + " IST"
                    : "Not tested yet"}
                </strong>
              </div>
            </div>
          </section>
          <div className="ln-ai-provider-note">
            <Icon name="shield" size={18} />
            <p>
              Only Owners can change these settings. Replacing a key here does
              not revoke the old key in OpenAI. Revoke unused or exposed keys in
              your OpenAI account.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
