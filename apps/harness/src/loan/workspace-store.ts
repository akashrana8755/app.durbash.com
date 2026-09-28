import { loanFetch, STAFF_SESSION } from "./staff-http";
import type { LoanData } from "./types";
import {
  isMessageSummary,
  type MessageSummary,
} from "./conversation-history-store";

export type WorkspaceSnapshot = {
  revision: number;
  data: LoanData;
  messageSummaries?: MessageSummary[];
};
export type WorkspacePhase =
  | "disconnected"
  | "loading"
  | "ready"
  | "saving"
  | "importing"
  | "error"
  | "conflict"
  | "unauthorized";
export type WorkspaceState = {
  data: LoanData | null;
  revision: number;
  phase: WorkspacePhase;
  dirty: boolean;
  error: string;
  retryable: boolean;
  loadId: number;
  messageSummaries: MessageSummary[];
};
export type WorkspaceTransport = {
  load: (token: string) => Promise<WorkspaceSnapshot>;
  import?: (
    token: string,
    snapshot: WorkspaceSnapshot,
  ) => Promise<WorkspaceSnapshot>;
  save: (
    token: string,
    snapshot: WorkspaceSnapshot,
  ) => Promise<WorkspaceSnapshot>;
};

export class WorkspaceRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceRequestError";
  }
}

const collectionKeys = [
  "contacts",
  "applications",
  "campaigns",
  "agents",
  "templates",
  "documents",
  "funnels",
  "tasks",
  "messages",
] as const;

export function isLoanData(value: unknown): value is LoanData {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === 1 &&
    collectionKeys.every((key) => Array.isArray(record[key]))
  );
}

export function isEmptyWorkspace(data: LoanData): boolean {
  return collectionKeys.every((key) => data[key].length === 0);
}

async function request(
  token: string,
  snapshot?: WorkspaceSnapshot,
  importing = false,
): Promise<WorkspaceSnapshot> {
  const body = snapshot
    ? JSON.stringify({
        expectedRevision: snapshot.revision,
        data: importing ? snapshot.data : { ...snapshot.data, messages: [] },
      })
    : undefined;
  if (body && new TextEncoder().encode(body).length > 4 * 1024 * 1024) {
    throw new WorkspaceRequestError(
      413,
      "This workspace exceeds the 4 MiB limit. Download your draft before reloading the saved workspace.",
    );
  }
  let response: Response;
  try {
    response = await loanFetch(
      token,
      importing ? "/api/v1/loan-workspace/import" : "/api/v1/loan-workspace",
      {
        method: snapshot ? "POST" : "GET",
        headers: {
          ...(snapshot ? { "Content-Type": "application/json" } : {}),
        },
        body,
        cache: "no-store",

        signal: AbortSignal.timeout(20_000),
      },
    );
  } catch {
    throw new WorkspaceRequestError(
      0,
      "Cannot reach the workspace server. Check the connection and retry.",
    );
  }
  if (!response.ok) {
    const message =
      response.status === 401
        ? "Your access token has expired or is invalid. Connect again to reload the saved workspace."
        : response.status === 403
          ? "This access token does not have permission to use the workspace."
          : response.status === 409
            ? "Someone saved a newer version of this workspace. Download your draft, then reload the latest version."
            : response.status === 413
              ? "This workspace exceeds the server's storage limit. Download your draft before reloading."
              : response.status === 400 || response.status === 422
                ? "The server could not accept this workspace. Download your draft before reloading the saved version."
                : "The workspace server could not complete the request. Please retry.";
    throw new WorkspaceRequestError(response.status, message);
  }
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid workspace response. Please retry.",
    );
  }
  const parsed = result as Partial<WorkspaceSnapshot> | null;
  if (
    !parsed ||
    !Number.isSafeInteger(parsed.revision) ||
    (parsed.revision ?? -1) < 0 ||
    !isLoanData(parsed.data) ||
    parsed.data.messages.length !== 0 ||
    !Array.isArray(parsed.messageSummaries) ||
    !parsed.messageSummaries.every(isMessageSummary)
  ) {
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid workspace response. Please retry.",
    );
  }
  return parsed as WorkspaceSnapshot;
}

export const workspaceTransport: WorkspaceTransport = {
  load: (token) => request(token),
  save: (token, snapshot) => request(token, snapshot),
  import: (token, snapshot) => request(token, snapshot, true),
};

const initialState = (): WorkspaceState => ({
  data: null,
  revision: 0,
  phase: "disconnected",
  dirty: false,
  error: "",
  retryable: false,
  loadId: 0,
  messageSummaries: [],
});

/** Serializes optimistic edits and uses a revision check on every write. */
export class WorkspaceStore {
  private state = initialState();
  private listeners = new Set<() => void>();
  private token = "";
  private generation = 0;
  private editSequence = 0;
  private pendingOperation: "load" | "save" | "import" = "load";
  private importDraft: WorkspaceSnapshot | null = null;
  constructor(
    private readonly transport: WorkspaceTransport = workspaceTransport,
  ) {}

  getSnapshot = (): WorkspaceState => this.state;
  getSessionToken = (): string => this.token;
  getDraft = (): LoanData | null => this.importDraft?.data ?? this.state.data;
  expireSession = (error: WorkspaceRequestError) => this.fail(error);
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(patch: Partial<WorkspaceState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  private fail(error: unknown) {
    const requestError =
      error instanceof WorkspaceRequestError
        ? error
        : new WorkspaceRequestError(
            0,
            "Cannot reach the workspace server. Please retry.",
          );
    if (requestError.status === 401) {
      if (this.token === STAFF_SESSION) {
        this.importDraft = null;
        this.publish({
          data: null,
          messageSummaries: [],
          dirty: false,
          loadId: this.state.loadId + 1,
        });
      }
      this.token = "";
      this.generation += 1;
    }
    this.publish({
      phase:
        requestError.status === 401
          ? "unauthorized"
          : requestError.status === 409
            ? "conflict"
            : "error",
      error: requestError.message,
      retryable:
        requestError.status === 0 ||
        requestError.status === 408 ||
        requestError.status === 429 ||
        requestError.status >= 500,
    });
  }
  async connect(token: string) {
    this.token = token;
    this.importDraft = null;
    this.generation += 1;
    await this.load();
  }
  private async load() {
    const generation = this.generation;
    this.pendingOperation = "load";
    this.publish({
      phase: "loading",
      data: null,
      messageSummaries: [],
      dirty: false,
      error: "",
      retryable: false,
    });
    try {
      const result = await this.transport.load(this.token);
      if (generation !== this.generation) return;
      this.editSequence = 0;
      this.publish({
        ...result,
        data: { ...result.data, messages: [] },
        messageSummaries: result.messageSummaries ?? [],
        phase: "ready",
        dirty: false,
        loadId: this.state.loadId + 1,
      });
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    }
  }
  update = (change: LoanData | ((previous: LoanData) => LoanData)) => {
    if (
      this.importDraft ||
      !this.state.data ||
      !["ready", "saving"].includes(this.state.phase)
    )
      return;
    const changed =
      typeof change === "function" ? change(this.state.data) : change;
    if (changed === this.state.data) return;
    const data = { ...changed, messages: [] };
    this.editSequence += 1;
    const alreadySaving = this.state.phase === "saving";
    this.publish({ data, dirty: true });
    if (!alreadySaving) void this.flush();
  };
  private async flush() {
    if (!this.state.data || !this.state.dirty || !this.token) return;
    const generation = this.generation;
    this.pendingOperation = "save";
    this.publish({ phase: "saving", error: "", retryable: false });
    // Edits made during a request stay in memory; an older response never replaces them.
    while (this.state.dirty && generation === this.generation) {
      const sequence = this.editSequence;
      const snapshot = {
        revision: this.state.revision,
        data: this.state.data,
      };
      try {
        const result = await this.transport.save(this.token, snapshot);
        if (generation !== this.generation) return;
        const hasNewEdits = sequence !== this.editSequence;
        this.publish({
          revision: result.revision,
          data: hasNewEdits
            ? this.state.data
            : { ...result.data, messages: [] },
          dirty: hasNewEdits,
          phase: hasNewEdits ? "saving" : "ready",
        });
      } catch (error) {
        if (generation === this.generation) this.fail(error);
        return;
      }
    }
  }
  importBrowser = async (data: LoanData) => {
    if (
      !this.state.data ||
      this.state.phase !== "ready" ||
      this.state.dirty ||
      !isEmptyWorkspace(this.state.data)
    )
      return;
    this.importDraft = { revision: this.state.revision, data };
    this.pendingOperation = "import";
    this.publish({ data: { ...data, messages: [] }, dirty: true });
    await this.flushImport();
  };
  private async flushImport() {
    if (!this.importDraft || !this.token) return;
    const generation = this.generation;
    this.pendingOperation = "import";
    this.publish({ phase: "importing", error: "", retryable: false });
    try {
      if (!this.transport.import)
        throw new WorkspaceRequestError(
          400,
          "Browser import is not available on this server.",
        );
      const result = await this.transport.import(this.token, this.importDraft);
      if (generation !== this.generation) return;
      this.importDraft = null;
      this.editSequence = 0;
      this.publish({
        ...result,
        data: { ...result.data, messages: [] },
        messageSummaries: result.messageSummaries ?? [],
        phase: "ready",
        dirty: false,
        loadId: this.state.loadId + 1,
      });
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    }
  }
  retry = async () => {
    if (!this.state.retryable || this.state.phase !== "error") return;
    if (this.pendingOperation === "import") await this.flushImport();
    else if (this.pendingOperation === "save") await this.flush();
    else await this.load();
  };
  refresh = async () => {
    if (this.state.phase !== "ready" || this.state.dirty) return;
    await this.load();
  };
  /** Refresh command-side CRM changes without closing an open campaign or draft. */
  refreshMetadata = async () => {
    if (
      !this.token ||
      (this.token !== STAFF_SESSION &&
        (this.state.phase !== "ready" || this.state.dirty))
    )
      return;
    const generation = this.generation;
    const sequence = this.editSequence;
    try {
      const result = await this.transport.load(this.token);
      if (generation !== this.generation) return;
      const scopeChanged =
        this.token === STAFF_SESSION &&
        (["contacts", "applications"] as const).some(
          (key) =>
            JSON.stringify(
              this.state.data?.[key].map((item) => item.id).sort(),
            ) !==
            JSON.stringify(result.data[key].map((item) => item.id).sort()),
        );
      // A revoked assignment supersedes unsaved drafts and in-flight writes.
      // Remounting discards the conversation/file caches and open customer forms.
      if (scopeChanged) {
        this.generation += 1;
        this.importDraft = null;
        this.editSequence = 0;
        this.publish({
          revision: result.revision,
          data: { ...result.data, messages: [] },
          messageSummaries: result.messageSummaries ?? [],
          phase: "ready",
          dirty: false,
          error: "",
          retryable: false,
          loadId: this.state.loadId + 1,
        });
        return;
      }
      if (
        sequence !== this.editSequence ||
        this.state.dirty ||
        this.state.phase !== "ready"
      )
        return;
      this.publish({
        revision: result.revision,
        data: { ...result.data, messages: [] },
        messageSummaries: result.messageSummaries ?? [],
      });
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    }
  };
  reload = async () => {
    if (
      !this.token ||
      ["loading", "saving", "importing"].includes(this.state.phase)
    )
      return;
    this.generation += 1;
    this.importDraft = null;
    await this.load();
  };
  disconnect = () => {
    this.generation += 1;
    this.token = "";
    this.importDraft = null;
    this.state = initialState();
    this.listeners.forEach((listener) => listener());
  };
}
