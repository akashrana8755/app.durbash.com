import {
  useEffect,
  useCallback,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { LOAN_STORAGE_KEY, readBrowserWorkspace } from "./data";
import type { LoanData } from "./types";
import {
  isEmptyWorkspace,
  WorkspaceRequestError,
  WorkspaceStore,
} from "./workspace-store";
import "./WorkspaceConnection.css";
import { ServerHistoryProvider } from "./ConversationHistory";
import {
  WorkspaceActionsContext,
  type WorkspaceActions,
} from "./WorkspaceActions";
import { outboundRequest, type OutboundCapabilities } from "./outbound-api";
import { Icon } from "./ui";

import { STAFF_SESSION, STAFF_ACCESS_EVENT } from "./staff-http";
import {
  staffMutation,
  staffRequest,
  readStaffSession,
  updateStaffProfile,
  staffWorkspaceTransport,
  type StaffSession,
  type StaffMember,
} from "./staff-api";
import { StaffProvider } from "./Staff";
import { AccountMenu, type AccountAction } from "./AccountMenu";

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
    maintenanceControls: ReactNode;
    accountAction: AccountAction;
  }) => ReactNode;
}) {
  const [staffEnabled, setStaffEnabled] = useState<boolean | null>(null);
  const [staffSession, setStaffSession] = useState<StaffSession | null>(null);
  const staffRef = useRef<StaffSession | null>(null);
  const sessionGeneration = useRef(0);
  const profileRevision = useRef(0);
  const [authError, setAuthError] = useState(() =>
    new URLSearchParams(window.location.search).has("login_error")
      ? "Sign-in failed. Check your account and invitation, then try again. Your provider may require email verification or MFA."
      : "",
  );
  const [authBusy, setAuthBusy] = useState(false);
  const [invitationToken] = useState(
    () =>
      new URLSearchParams(window.location.hash.slice(1)).get("invite") ??
      new URLSearchParams(window.location.search).get("invite") ??
      "",
  );
  const [store] = useState(
    () =>
      new WorkspaceStore(
        staffWorkspaceTransport(() => staffRef.current?.user.role),
      ),
  );
  const setSession = (session: StaffSession | null) => {
    if (
      !session ||
      !staffRef.current ||
      session.user.principalId !== staffRef.current.user.principalId ||
      session.user.email !== staffRef.current.user.email ||
      session.user.role !== staffRef.current.user.role ||
      session.user.status !== staffRef.current.user.status ||
      session.expiresAt !== staffRef.current.expiresAt
    )
      sessionGeneration.current++;
    staffRef.current = session;
    setStaffSession(session);
  };
  const updateProfile = async (displayName: string): Promise<StaffMember> => {
    const expected = staffRef.current;
    const generation = sessionGeneration.current;
    if (!expected) throw new Error("Sign in to update your profile.");
    const updated = await updateStaffProfile(displayName);
    const current = staffRef.current;
    if (
      !current ||
      generation !== sessionGeneration.current ||
      current.user.principalId !== expected.user.principalId ||
      current.user.email !== expected.user.email ||
      current.expiresAt !== expected.expiresAt
    ) {
      throw new Error(
        "Your session changed. Sign in again before updating your profile.",
      );
    }
    if (
      updated.principalId !== current.user.principalId ||
      updated.email !== current.user.email
    ) {
      throw new Error(
        "The profile response did not match your account. Reload before trying again.",
      );
    }
    const user = { ...current.user, displayName: updated.displayName };
    staffRef.current = { ...current, user };
    profileRevision.current++;
    setStaffSession((existing) =>
      !existing ||
      generation !== sessionGeneration.current ||
      existing.user.principalId !== expected.user.principalId ||
      existing.user.email !== expected.user.email ||
      existing.expiresAt !== expected.expiresAt
        ? existing
        : {
            ...existing,
            user: { ...existing.user, displayName: user.displayName },
          },
    );
    return user;
  };
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [browserData, setBrowserData] = useState(readBrowserWorkspace);
  const [browserCleanupNotice, setBrowserCleanupNotice] = useState("");
  const [pendingHistory, setPendingHistory] = useState(false);
  const [capabilities, setCapabilities] = useState<OutboundCapabilities | null>(
    null,
  );
  const [capabilityStatus, setCapabilityStatus] =
    useState<NonNullable<WorkspaceActions["capabilityStatus"]>>("loading");
  const capabilityRequest = useRef(0);
  const sessionToken = store.getSessionToken();
  const capabilitySession = sessionGeneration.current;
  const refreshCapabilities = useCallback(async () => {
    // Old callers and in-flight responses cannot update a newer account.
    if (
      !sessionToken ||
      sessionToken !== store.getSessionToken() ||
      capabilitySession !== sessionGeneration.current
    )
      return;
    const request = ++capabilityRequest.current;
    const isCurrent = () =>
      request === capabilityRequest.current &&
      sessionToken === store.getSessionToken() &&
      capabilitySession === sessionGeneration.current;
    setCapabilities(null);
    setCapabilityStatus("loading");
    try {
      const result = await outboundRequest<Partial<OutboundCapabilities>>(
        sessionToken,
        "/capabilities",
      );
      if (
        !["whap", "whatsapp-cloud"].includes(result.channel ?? "") ||
        typeof result.campaignLaunch !== "boolean" ||
        typeof result.advisorSend !== "boolean" ||
        (result.followUps !== undefined &&
          typeof result.followUps !== "boolean") ||
        (result.hostedSimulator !== undefined &&
          typeof result.hostedSimulator !== "boolean")
      )
        throw new Error("The server returned invalid connection settings.");
      if (isCurrent()) {
        setCapabilities(result as OutboundCapabilities);
        // This endpoint reports configured features, not delivery health.
        setCapabilityStatus("configured");
      }
    } catch (error) {
      if (isCurrent()) {
        setCapabilities(null);
        setCapabilityStatus(
          error instanceof WorkspaceRequestError && error.status === 404
            ? "unconfigured"
            : "error",
        );
      }
    }
  }, [sessionToken, store, capabilitySession]);
  useEffect(() => {
    if (sessionToken) void refreshCapabilities();
    else {
      setCapabilities(null);
      setCapabilityStatus("loading");
    }
    return () => {
      capabilityRequest.current++;
    };
  }, [sessionToken, refreshCapabilities]);
  const blocked = !["ready", "saving"].includes(state.phase);
  useEffect(() => {
    let mounted = true;
    if (
      invitationToken ||
      new URLSearchParams(window.location.search).has("login_error")
    ) {
      const url = new URL(window.location.href);
      url.searchParams.delete("invite");
      if (new URLSearchParams(url.hash.slice(1)).has("invite")) url.hash = "";
      url.searchParams.delete("login_error");
      window.history.replaceState(null, "", url);
    }
    void staffRequest<{ enabled: boolean }>("loan-auth/config")
      .then(async (config) => {
        if (!mounted) return;
        if (typeof config.enabled !== "boolean")
          throw new Error("Invalid sign-in configuration.");
        setStaffEnabled(config.enabled);
        if (!config.enabled) {
          const token = storedToken();
          if (token) await store.connect(token);
          return;
        }
        rememberToken("");
        try {
          const session = await readStaffSession();
          if (!mounted) return;
          setSession(session);
          await store.connect(STAFF_SESSION);
        } catch (error) {
          if (
            mounted &&
            !(
              error instanceof Error &&
              "status" in error &&
              error.status === 401
            )
          )
            setAuthError(
              error instanceof Error
                ? error.message
                : "Could not verify your staff session.",
            );
        }
      })
      .catch(() => {
        if (mounted)
          setAuthError(
            "Cannot verify sign-in configuration. Reload when the workspace server is available.",
          );
      });
    return () => {
      mounted = false;
      store.disconnect();
    };
  }, [store]);
  useEffect(() => {
    if (state.phase === "unauthorized") rememberToken("");
  }, [state.phase]);
  useEffect(() => {
    if (!staffEnabled) return;
    let active = true;
    let checking = false;
    const check = async (clear = false) => {
      if (checking || !staffRef.current) return;
      const generation = sessionGeneration.current;
      const nameRevision = profileRevision.current;
      checking = true;
      if (clear) store.disconnect();
      try {
        let next = await readStaffSession();
        if (
          !active ||
          generation !== sessionGeneration.current ||
          !staffRef.current
        )
          return;
        const previous = staffRef.current;
        const accessChanged =
          next.user.principalId !== previous.user.principalId ||
          next.user.email !== previous.user.email ||
          next.user.role !== previous.user.role ||
          next.user.status !== previous.user.status;
        if (!accessChanged && nameRevision !== profileRevision.current)
          next = {
            ...next,
            user: { ...next.user, displayName: previous.user.displayName },
          };
        if (accessChanged || clear) {
          setSession(next);
          await store.connect(STAFF_SESSION);
        } else {
          if (JSON.stringify(next) !== JSON.stringify(previous))
            setSession(next);
          await store.refreshMetadata();
        }
      } catch {
        if (active && generation === sessionGeneration.current) {
          store.disconnect();
          setSession(null);
          setAuthError(
            "Your session or workspace access changed. Sign in again to continue.",
          );
        }
      } finally {
        checking = false;
      }
    };
    const accessChanged = (event: Event) => {
      if ((event as CustomEvent<number>).detail === 401) {
        store.disconnect();
        setSession(null);
      } else void check(true);
    };
    const focus = () => {
      void check();
    };
    window.addEventListener(STAFF_ACCESS_EVENT, accessChanged);
    window.addEventListener("focus", focus);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void check();
    }, 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener(STAFF_ACCESS_EVENT, accessChanged);
      window.removeEventListener("focus", focus);
    };
  }, [staffEnabled, store]);
  async function signIn() {
    setAuthBusy(true);
    setAuthError("");
    try {
      const result = await staffMutation<{ authorizationUrl: string }>(
        "loan-auth/login",
        invitationToken ? { invitationToken } : {},
      );
      const target = new URL(result.authorizationUrl);
      if (
        !["https:", ...(import.meta.env.DEV ? ["http:"] : [])].includes(
          target.protocol,
        )
      )
        throw new Error("The sign-in provider URL is invalid.");
      window.location.assign(target.href);
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : "Sign-in is unavailable.",
      );
      setAuthBusy(false);
    }
  }
  async function signOut() {
    store.disconnect();
    setSession(null);
    rememberToken("");
    setPendingHistory(false);
    setAuthBusy(true);
    setAuthError("");
    try {
      await staffMutation("loan-auth/logout");
    } catch {
      setAuthError(
        "Customer records have been cleared from this page, but the server could not confirm sign-out. Retry sign-out before leaving a shared device.",
      );
    } finally {
      setAuthBusy(false);
    }
  }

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
    if (staffEnabled) {
      void signOut();
      return;
    }
    if (
      (state.dirty || pendingHistory) &&
      !window.confirm(
        pendingHistory
          ? "A message is awaiting save confirmation. Disconnecting discards its draft and retry ID. Retry the message first to avoid saving a duplicate. Disconnect anyway?"
          : "Your unsaved draft will be discarded. Download it first if you want to keep it. Disconnect?",
      )
    )
      return;
    sessionGeneration.current++;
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
    sessionGeneration.current++;
    rememberToken(token);
    setPendingHistory(false);
    void store.connect(token);
  }
  const saveFailed = state.dirty && Boolean(state.error);
  const storageControls = (
    <div className="ln-workspace-save-controls" aria-label="Workspace storage">
      <span
        role="status"
        className={`ln-save-status ${state.error ? "is-error" : state.dirty || pendingHistory ? "is-saving" : ""}`}
      >
        <i aria-hidden="true" />
        {state.phase === "saving"
          ? "Saving…"
          : saveFailed
            ? "Couldn't save"
            : state.error
              ? "Connection issue"
              : state.dirty || pendingHistory
                ? "Changes not saved"
                : "Saved"}
      </span>
      <button
        type="button"
        className="ln-workspace-refresh"
        aria-label="Refresh workspace"
        disabled={state.phase !== "ready" || pendingHistory}
        title={
          pendingHistory
            ? "Retry pending messages before refreshing the workspace."
            : "Refresh workspace"
        }
        onClick={() => {
          if (
            window.confirm(
              "Reload the latest saved workspace? Any unfinished forms will close.",
            )
          )
            void Promise.all([store.refresh(), refreshCapabilities()]);
        }}
      >
        <Icon name="refresh" size={15} />
      </button>
    </div>
  );
  const maintenanceControls =
    !staffEnabled && browserData ? (
      <div className="ln-workspace-maintenance" aria-label="Browser workspace">
        {!staffEnabled && browserData && (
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
        {!staffEnabled &&
          state.data &&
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
      </div>
    ) : null;
  return (
    <>
      {browserCleanupNotice && (
        <p className="ln-manage-notice" role="status">
          {browserCleanupNotice}
        </p>
      )}
      {state.data && (
        <div
          key={state.loadId}
          inert={
            blocked ||
            (staffSession?.user.role === "ADVISOR" && state.phase === "saving")
          }
        >
          <StaffProvider session={staffSession} onUpdateProfile={updateProfile}>
            <WorkspaceActionsContext.Provider
              value={{
                token: sessionToken,
                ready: state.phase === "ready" && !state.dirty,
                capabilities,
                capabilityStatus,
                refreshCapabilities,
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
                  maintenanceControls,
                  accountAction: {
                    label: staffEnabled ? "Sign out" : "Disconnect",
                    onSelect: disconnect,
                    disabled: authBusy,
                  },
                })}
              </ServerHistoryProvider>
            </WorkspaceActionsContext.Provider>
          </StaffProvider>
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
            {staffEnabled && (
              <div className="ln-connection-account">
                <AccountMenu
                  name={staffSession?.user.displayName ?? "Your account"}
                  email={staffSession?.user.email}
                  subtitle="Secure staff access"
                  actions={[
                    {
                      label:
                        staffSession && state.phase !== "unauthorized"
                          ? "Sign out"
                          : "Sign in",
                      onSelect: () =>
                        void (staffSession && state.phase !== "unauthorized"
                          ? signOut()
                          : signIn()),
                      disabled: authBusy,
                    },
                    ...(!staffSession && authError
                      ? [
                          {
                            label: "Retry sign-out",
                            onSelect: () => void signOut(),
                            disabled: authBusy,
                          },
                        ]
                      : []),
                  ]}
                />
              </div>
            )}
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
                      : staffEnabled
                        ? invitationToken
                          ? "You're invited to Durbash"
                          : "Sign in to Durbash"
                        : staffEnabled === null
                          ? "Connecting to your workspace"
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
                {authError && (
                  <p className="ln-connection-error" role="alert">
                    {authError}
                  </p>
                )}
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
                {staffEnabled &&
                  (!staffSession || state.phase === "unauthorized") && (
                    <>
                      <p>
                        {invitationToken
                          ? "Accept your invitation using the same email address your team invited."
                          : "Use your invited staff account to open your workspace."}
                      </p>
                      <button
                        type="button"
                        className="ln-button-primary ln-connection-signin"
                        disabled={authBusy}
                        onClick={() => void signIn()}
                      >
                        <Icon name="log-in" size={18} />
                        {authBusy
                          ? "Opening sign-in…"
                          : invitationToken
                            ? "Accept invitation"
                            : "Sign in"}
                      </button>
                      {invitationToken && (
                        <p className="ln-connection-signin-help">
                          First time here? Create an account with the invited
                          email address and verify it. Then reopen your original
                          invitation link to finish signing in.
                        </p>
                      )}
                    </>
                  )}
                {staffEnabled === false &&
                  (!state.data || state.phase === "unauthorized") && (
                    <ConnectionForm busy={false} onConnect={connect} />
                  )}
                <div className="ln-connection-actions">
                  {state.data && staffSession?.user.role !== "ADVISOR" && (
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
                  {staffEnabled === false &&
                    (state.data || state.phase !== "disconnected") && (
                      <button className="ln-button-ghost" onClick={disconnect}>
                        Disconnect
                      </button>
                    )}
                </div>
                {import.meta.env.DEV && staffEnabled === false && (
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
