import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { LOAN_STORAGE_KEY, readBrowserWorkspace } from "./data";
import type { LoanData } from "./types";
import { isEmptyWorkspace, WorkspaceStore } from "./workspace-store";
import "./WorkspaceConnection.css";
import { ServerHistoryProvider } from "./ConversationHistory";
import { WorkspaceActionsContext } from "./WorkspaceActions";
import { outboundRequest, type OutboundCapabilities } from "./outbound-api";

export const LOAN_TOKEN_KEY = "durbash.loan-access-token";
export const isDemoMode = import.meta.env.VITE_LOAN_DATA_MODE === "demo";

function storedToken() {
  try {
    return sessionStorage.getItem(LOAN_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}
function rememberToken(token: string) {
  try {
    if (token) sessionStorage.setItem(LOAN_TOKEN_KEY, token);
    else sessionStorage.removeItem(LOAN_TOKEN_KEY);
  } catch {
    /* The connection still works for this visit if session storage is disabled. */
  }
}
function downloadDraft(data: LoanData) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `durbash-workspace-draft-${new Date().toISOString().replaceAll(":", "-")}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function ConnectionForm({
  busy,
  onConnect,
}: {
  busy: boolean;
  onConnect: (token: string) => void;
}) {
  const [token, setToken] = useState("");
  return (
    <form
      className="ln-connection-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (token.trim()) {
          onConnect(token.trim().replace(/^Bearer\s+/i, ""));
          setToken("");
        }
      }}
    >
      <label htmlFor="loan-access-token">Workspace access token</label>
      <input
        id="loan-access-token"
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={token}
        onChange={(event) => setToken(event.target.value)}
        required
        disabled={busy}
        placeholder="Paste your access token"
      />
      <p>
        Your token stays in this browser tab's session. Customer records are
        loaded from your workspace server.
      </p>
      <button
        className="ln-button-primary"
        disabled={busy || !token.trim()}
        type="submit"
      >
        {busy ? "Connecting…" : "Connect workspace"}
      </button>
    </form>
  );
}

export function ServerWorkspace({
  children,
}: {
  children: (props: {
    data: LoanData;
    onChange: WorkspaceStore["update"];
    storageControls: ReactNode;
  }) => ReactNode;
}) {
  const [store] = useState(() => new WorkspaceStore());
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [browserData, setBrowserData] = useState(readBrowserWorkspace);
  const [browserCleanupNotice, setBrowserCleanupNotice] = useState("");
  const [pendingHistory, setPendingHistory] = useState(false);
  const [capabilities, setCapabilities] = useState<OutboundCapabilities | null>(
    null,
  );
  const sessionToken = store.getSessionToken();
  useEffect(() => {
    let current = true;
    setCapabilities(null);
    if (sessionToken) {
      void outboundRequest<OutboundCapabilities>(sessionToken, "/capabilities")
        .then((result) => {
          if (current && result.channel === "whap") setCapabilities(result);
        })
        .catch(() => {
          /* Ordinary workspaces need not configure a sender. */
        });
    }
    return () => {
      current = false;
    };
  }, [sessionToken]);
  const blocked = !["ready", "saving"].includes(state.phase);
  useEffect(() => {
    const token = storedToken();
    if (token) void store.connect(token);
    return () => store.disconnect();
  }, [store]);
  useEffect(() => {
    if (state.phase === "unauthorized") rememberToken("");
  }, [state.phase]);
  useEffect(() => {
    if (!state.dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.dirty]);

  function disconnect() {
    if (
      (state.dirty || pendingHistory) &&
      !window.confirm(
        pendingHistory
          ? "A message is awaiting save confirmation. Disconnecting discards its draft and retry ID. Retry the message first to avoid saving a duplicate. Disconnect anyway?"
          : "Your unsaved draft will be discarded. Download it first if you want to keep it. Disconnect?",
      )
    )
      return;
    rememberToken("");
    setPendingHistory(false);
    store.disconnect();
  }
  function connect(token: string) {
    if (
      (state.dirty || pendingHistory) &&
      !window.confirm(
        pendingHistory
          ? "Connecting reloads the workspace and discards pending message drafts and retry IDs. A previous attempt may already be saved. Continue?"
          : "Connecting reloads the server workspace and discards this unsaved draft. Download your draft first if you want to keep it. Continue?",
      )
    )
      return;
    rememberToken(token);
    setPendingHistory(false);
    void store.connect(token);
  }
  const storageControls = (
    <div className="ln-server-toolbar" aria-label="Workspace storage">
      <span
        role="status"
        className={`ln-save-status ${state.dirty ? "is-saving" : ""}`}
      >
        <i />
        {state.phase === "saving"
          ? "Saving…"
          : state.dirty
            ? "Changes not saved"
            : "Saved to PostgreSQL"}
      </span>
      <div>
        {browserData && (
          <button
            className="ln-button-ghost"
            onClick={() => {
              if (
                !window.confirm(
                  "Download a backup and remove the old browser workspace copy? The connected PostgreSQL workspace and your access token will stay unchanged.",
                )
              )
                return;
              downloadDraft(browserData);
              try {
                localStorage.removeItem(LOAN_STORAGE_KEY);
                setBrowserData(null);
                setBrowserCleanupNotice(
                  "The browser workspace backup was requested and the old local copy was cleared.",
                );
              } catch {
                setBrowserCleanupNotice(
                  "The backup was requested, but the browser could not clear its saved copy. Check browser storage permissions.",
                );
              }
            }}
          >
            Back up and clear browser copy
          </button>
        )}
        {state.data &&
          isEmptyWorkspace(state.data) &&
          browserData &&
          !isEmptyWorkspace(browserData) && (
            <button
              className="ln-button-secondary"
              disabled={state.phase !== "ready"}
              onClick={() => {
                if (
                  window.confirm(
                    `Import browser workspace into this empty server workspace?\n\n${browserData.contacts.length} customers · ${browserData.applications.length} leads · ${browserData.campaigns.length} campaigns · ${browserData.agents.length} agents\n\nThis may include demo records. The original browser copy will remain unchanged.`,
                  )
                )
                  void store.importBrowser(browserData);
              }}
            >
              Import browser workspace
            </button>
          )}
        <button
          className="ln-button-ghost"
          disabled={state.phase !== "ready" || pendingHistory}
          title={
            pendingHistory
              ? "Retry pending messages before refreshing the workspace."
              : undefined
          }
          onClick={() => {
            if (
              window.confirm(
                "Reload the latest saved workspace? Any unfinished forms will close.",
              )
            )
              void store.refresh();
          }}
        >
          Refresh latest
        </button>
        <button className="ln-button-ghost" onClick={disconnect}>
          Disconnect
        </button>
      </div>
    </div>
  );
  return (
    <>
      {browserCleanupNotice && (
        <p className="ln-manage-notice" role="status">
          {browserCleanupNotice}
        </p>
      )}
      {state.data && (
        <div key={state.loadId} inert={blocked}>
          <WorkspaceActionsContext.Provider
            value={{
              token: sessionToken,
              ready: state.phase === "ready" && !state.dirty,
              capabilities,
              refreshMetadata: store.refreshMetadata,
            }}
          >
            <ServerHistoryProvider
              token={store.getSessionToken()}
              summaries={state.messageSummaries}
              onUnauthorized={store.expireSession}
              onPendingChange={setPendingHistory}
            >
              {children({
                data: state.data,
                onChange: store.update,
                storageControls,
              })}
            </ServerHistoryProvider>
          </WorkspaceActionsContext.Provider>
        </div>
      )}
      {blocked && (
        <div
          className={`loan-app ln-connection-screen ${state.data ? "is-overlay" : ""}`}
        >
          <section
            className="ln-connection-card"
            role={state.data ? "dialog" : undefined}
            aria-modal={state.data ? true : undefined}
            aria-labelledby="connection-heading"
          >
            <img
              src="/durbash-logo-transparent.png"
              alt="Durbash"
              width={190}
            />
            <span className="ln-connection-eyebrow">LOAN AGENCY WORKSPACE</span>
            <h1 id="connection-heading">
              {state.phase === "importing"
                ? "Importing browser workspace"
                : state.phase === "loading"
                  ? "Opening your workspace"
                  : state.phase === "conflict"
                    ? "A newer version was saved"
                    : state.dirty
                      ? "Your changes need attention"
                      : "Connect your workspace"}
            </h1>
            {state.phase === "loading" || state.phase === "importing" ? (
              <p role="status">
                {state.phase === "importing"
                  ? "Importing customer records and conversation history together…"
                  : "Loading saved records from PostgreSQL…"}
              </p>
            ) : (
              <>
                {state.error ? (
                  <p className="ln-connection-error" role="alert">
                    {state.error}
                  </p>
                ) : (
                  <p>
                    Connect to your agency's saved customers, leads, campaigns,
                    and conversations.
                  </p>
                )}
                {state.dirty && (
                  <p>
                    Your unsaved draft is kept in memory on this page. Download
                    it before leaving or reloading. Editing is paused to protect
                    your changes.
                  </p>
                )}
                {(!state.data || state.phase === "unauthorized") && (
                  <ConnectionForm busy={false} onConnect={connect} />
                )}
                <div className="ln-connection-actions">
                  {state.data && (
                    <button
                      className="ln-button-secondary"
                      onClick={() => downloadDraft(store.getDraft()!)}
                    >
                      Download {state.dirty ? "unsaved draft" : "workspace"}
                    </button>
                  )}
                  {state.retryable && (
                    <button
                      className="ln-button-primary"
                      onClick={() => void store.retry()}
                    >
                      Retry {state.dirty ? "save" : "connection"}
                    </button>
                  )}
                  {state.data && state.phase !== "unauthorized" && (
                    <button
                      className="ln-button-secondary"
                      onClick={() => {
                        if (
                          (!state.dirty && !pendingHistory) ||
                          window.confirm(
                            pendingHistory
                              ? "Reloading discards pending message drafts and retry IDs. A previous attempt may already be saved. Reload anyway?"
                              : "Discard your unsaved draft and reload the saved workspace? Download the draft first to keep a copy.",
                          )
                        )
                          void store.reload();
                      }}
                    >
                      Reload saved workspace
                    </button>
                  )}
                  {(state.data || state.phase !== "disconnected") && (
                    <button className="ln-button-ghost" onClick={disconnect}>
                      Disconnect
                    </button>
                  )}
                </div>
                {import.meta.env.DEV && (
                  <p className="ln-connection-dev">
                    Local development: start the API and PostgreSQL, then
                    generate a token with <code>pnpm auth:token</code>.
                  </p>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </>
  );
}
