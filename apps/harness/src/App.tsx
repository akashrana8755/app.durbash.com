import { useEffect, useMemo, useState } from "react";
import {
  ApiError,
  apiBaseUrl,
  endpointPaths,
  requestEndpoint,
  type ApiResponse,
  type EndpointName,
} from "./api";
import { Phase1Workbench } from "./Phase1Workbench";
import { persistToken, readPersistedToken } from "./tokenStore";

type TokenSource = "none" | "environment" | "custom";
type LoadKind = "idle" | "loading" | "ok" | "error" | "skipped";

interface LoadState {
  detail?: string;
  kind: LoadKind;
  response?: ApiResponse;
}

const publicEndpoints: EndpointName[] = ["live", "ready"];
const internalEndpoints: EndpointName[] = ["whoami", "agents", "foundation"];
const environmentToken = import.meta.env.VITE_DEV_TOKEN?.trim() ?? "";

function emptyStates(): Record<EndpointName, LoadState> {
  return {
    agents: { kind: "idle" },
    foundation: { kind: "idle" },
    live: { kind: "idle" },
    ready: { kind: "idle" },
    whoami: { kind: "idle" },
  };
}

function errorDetail(error: unknown): string {
  if (error instanceof ApiError) {
    const payload = readablePayload(error.payload);
    return error.payload === null || error.payload === undefined
      ? error.message
      : `${error.message}\n${payload}`;
  }
  if (error instanceof Error) return error.message;
  return "Unexpected request failure";
}

function readablePayload(value: unknown): string {
  if (value === null || value === undefined) return "No response body";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function statusLabel(kind: LoadKind): string {
  switch (kind) {
    case "ok":
      return "Available";
    case "error":
      return "Unavailable";
    case "loading":
      return "Checking";
    case "skipped":
      return "Token required";
    case "idle":
      return "Waiting";
  }
}

function StatusBadge({ kind, testId }: { kind: LoadKind; testId: string }) {
  return (
    <span className={`status status--${kind}`} data-testid={testId}>
      <span className="status__dot" aria-hidden="true" />
      {statusLabel(kind)}
    </span>
  );
}

function EndpointCard({
  description,
  name,
  state,
  title,
}: {
  description: string;
  name: EndpointName;
  state: LoadState;
  title: string;
}) {
  const content = state.response
    ? readablePayload(state.response.data)
    : (state.detail ?? "Waiting for the first check.");

  return (
    <article className={`card card--${name}`}>
      <div className="card__heading">
        <div>
          <p className="eyebrow">{endpointPaths[name]}</p>
          <h2>{title}</h2>
        </div>
        <StatusBadge kind={state.kind} testId={`${name}-state`} />
      </div>
      <p className="card__description">{description}</p>
      {state.response ? (
        <p className="request-meta">
          HTTP {state.response.status} · {state.response.durationMs} ms
        </p>
      ) : null}
      <pre className="payload" tabIndex={0}>
        {content}
      </pre>
    </article>
  );
}

export function App() {
  const initialStoredToken = useMemo(() => readPersistedToken(), []);
  const [customTokenDraft, setCustomTokenDraft] = useState(initialStoredToken);
  const [savedCustomToken, setSavedCustomToken] = useState(initialStoredToken);
  const [tokenVisible, setTokenVisible] = useState(false);
  const [tokenSource, setTokenSource] = useState<TokenSource>(() => {
    if (initialStoredToken) return "custom";
    if (environmentToken) return "environment";
    return "custom";
  });
  const [refreshKey, setRefreshKey] = useState(0);
  const [states, setStates] =
    useState<Record<EndpointName, LoadState>>(emptyStates);

  const activeToken =
    tokenSource === "environment"
      ? environmentToken
      : tokenSource === "custom"
        ? savedCustomToken
        : "";

  useEffect(() => {
    const controller = new AbortController();
    const allEndpoints = [...publicEndpoints, ...internalEndpoints];

    setStates((current) => {
      const next = { ...current };
      for (const name of allEndpoints) {
        next[name] =
          internalEndpoints.includes(name) && !activeToken
            ? {
                detail:
                  "Choose a token source to call protected internal routes.",
                kind: "skipped",
              }
            : { kind: "loading" };
      }
      return next;
    });

    async function check(name: EndpointName, token?: string) {
      try {
        const response = await requestEndpoint(name, {
          signal: controller.signal,
          token,
        });
        setStates((current) => ({
          ...current,
          [name]: { kind: "ok", response },
        }));
      } catch (error) {
        if (controller.signal.aborted) return;
        setStates((current) => ({
          ...current,
          [name]: { detail: errorDetail(error), kind: "error" },
        }));
      }
    }

    for (const name of publicEndpoints) void check(name);
    if (activeToken) {
      for (const name of internalEndpoints) void check(name, activeToken);
    }

    return () => controller.abort();
  }, [activeToken, refreshKey]);

  function saveCustomToken() {
    const saved = persistToken(customTokenDraft);
    setCustomTokenDraft(saved);
    setSavedCustomToken(saved);
    setRefreshKey((value) => value + 1);
  }

  function clearCustomToken() {
    persistToken("");
    setCustomTokenDraft("");
    setSavedCustomToken("");
    setRefreshKey((value) => value + 1);
  }

  const baseLabel = apiBaseUrl() || "same origin (Vite proxy in development)";

  return (
    <div className="app-shell">
      <header className="hero">
        <div className="brand-row">
          <div className="brand-mark" aria-hidden="true">
            D
          </div>
          <div>
            <p className="eyebrow">Internal developer surface · Kernel MVP</p>
            <h1>Durbash Kernel Harness</h1>
          </div>
        </div>
        <p className="hero__copy">
          Inspect the foundation boundary, then exercise the Phase 1 contact,
          conversation, agent-run, tool, and trace loop end to end.
        </p>
        <div className="connection-strip">
          <span>API</span>
          <code>{baseLabel}</code>
          <button
            className="button button--compact"
            onClick={() => setRefreshKey((v) => v + 1)}
          >
            Refresh all
          </button>
        </div>
      </header>

      <main>
        <section className="token-panel" aria-labelledby="token-heading">
          <div className="token-panel__intro">
            <p className="eyebrow">Authentication</p>
            <h2 id="token-heading">Developer bearer token</h2>
            <p>
              The API derives workspace scope from the verified token. This
              harness never sends a workspace or tenant selector as authority.
            </p>
          </div>

          <div className="token-controls">
            <label htmlFor="token-source">Token source</label>
            <select
              id="token-source"
              value={tokenSource}
              onChange={(event) =>
                setTokenSource(event.target.value as TokenSource)
              }
            >
              <option value="none">No token — public health only</option>
              <option value="environment" disabled={!environmentToken}>
                VITE_DEV_TOKEN{environmentToken ? "" : " — not configured"}
              </option>
              <option value="custom">Custom token — browser-local</option>
            </select>

            {tokenSource === "custom" ? (
              <div className="custom-token">
                <label htmlFor="custom-token">Custom bearer token</label>
                <div className="token-input-row">
                  <input
                    id="custom-token"
                    type={tokenVisible ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Paste a development JWT"
                    value={customTokenDraft}
                    onChange={(event) =>
                      setCustomTokenDraft(event.target.value)
                    }
                  />
                  <button
                    className="button button--secondary"
                    type="button"
                    aria-pressed={tokenVisible}
                    onClick={() => setTokenVisible((visible) => !visible)}
                  >
                    {tokenVisible ? "Hide" : "Show"}
                  </button>
                </div>
                <div className="token-actions">
                  <button
                    className="button"
                    type="button"
                    onClick={saveCustomToken}
                  >
                    Save token &amp; refresh
                  </button>
                  <button
                    className="button button--ghost"
                    type="button"
                    onClick={clearCustomToken}
                  >
                    Clear stored token
                  </button>
                </div>
                <p className="field-note">
                  Stored only in this browser profile for local development.
                  Never use a production credential here.
                </p>
              </div>
            ) : null}
          </div>
        </section>

        <section className="section-block" aria-labelledby="health-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Public probes</p>
              <h2 id="health-heading">API health</h2>
            </div>
            <p>No bearer token is sent to health endpoints.</p>
          </div>
          <div className="card-grid card-grid--health" aria-live="polite">
            <EndpointCard
              name="live"
              title="Process live"
              description="Confirms the HTTP process can answer requests. It does not imply dependency readiness."
              state={states.live}
            />
            <EndpointCard
              name="ready"
              title="Dependencies ready"
              description="Confirms the process can serve traffic with required foundation dependencies available."
              state={states.ready}
            />
          </div>
        </section>

        <section className="section-block" aria-labelledby="internal-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Protected probes</p>
              <h2 id="internal-heading">Internal foundation</h2>
            </div>
            <p>
              These routes exist only when{" "}
              <code>INTERNAL_HARNESS_ENABLED=true</code> on the API.
            </p>
          </div>
          <div className="card-grid" aria-live="polite">
            <EndpointCard
              name="whoami"
              title="Who am I?"
              description="The server-resolved actor and workspace context for the current token."
              state={states.whoami}
            />
            <EndpointCard
              name="agents"
              title="Available agents"
              description="Agents visible inside the authenticated workspace boundary."
              state={states.agents}
            />
            <EndpointCard
              name="foundation"
              title="Foundation status"
              description="Phase 0 module, persistence, migration, and security posture reported by the kernel."
              state={states.foundation}
            />
          </div>
        </section>

        <Phase1Workbench refreshKey={refreshKey} token={activeToken} />
      </main>

      <footer>
        Developer-only surface. Internal endpoints fail closed when the harness
        flag is disabled.
      </footer>
    </div>
  );
}
