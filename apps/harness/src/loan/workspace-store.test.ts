import { describe, expect, it, vi } from "vitest";
import type { LoanData } from "./types";
import {
  WorkspaceRequestError,
  WorkspaceStore,
  isEmptyWorkspace,
  workspaceTransport,
  type WorkspaceSnapshot,
  type WorkspaceTransport,
} from "./workspace-store";

function data(): LoanData {
  return {
    version: 1,
    contacts: [],
    applications: [],
    campaigns: [],
    agents: [],
    templates: [],
    documents: [],
    funnels: [],
    tasks: [],
    messages: [],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
const withTask = (previous: LoanData, id: string): LoanData => ({
  ...previous,
  tasks: [
    ...previous.tasks,
    {
      id,
      contactId: "contact-1",
      title: id,
      applicationId: "application-1",
      due: "2026-09-20T10:00:00Z",
      kind: "Follow-up",
      completed: false,
    },
  ],
});

describe("PostgreSQL workspace persistence", () => {
  it("does not write or create demo records before loading an empty workspace", async () => {
    const pending = deferred<WorkspaceSnapshot>();
    const save = vi.fn<WorkspaceTransport["save"]>();
    const store = new WorkspaceStore({ load: () => pending.promise, save });
    store.update(data());
    const connection = store.connect("token");
    store.update(data());
    expect(store.getSnapshot().data).toBeNull();
    expect(save).not.toHaveBeenCalled();
    pending.resolve({ revision: 0, data: data() });
    await connection;
    expect(isEmptyWorkspace(store.getSnapshot().data!)).toBe(true);
    expect(store.getSnapshot().phase).toBe("ready");
    expect(save).not.toHaveBeenCalled();
  });

  it("serializes edits, preserves newer changes, and advances the revision", async () => {
    const first = deferred<WorkspaceSnapshot>();
    const second = deferred<WorkspaceSnapshot>();
    const save = vi
      .fn<WorkspaceTransport["save"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const store = new WorkspaceStore({
      load: async () => ({ revision: 4, data: data() }),
      save,
    });
    await store.connect("token");
    store.update((previous) => withTask(previous, "first"));
    store.update((previous) => withTask(previous, "second"));
    expect(save).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().data?.tasks).toHaveLength(2);
    const firstSent = save.mock.calls[0]![1];
    first.resolve({ ...firstSent, revision: 5 });
    await tick();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![1].revision).toBe(5);
    expect(save.mock.calls[1]![1].data.tasks).toHaveLength(2);
    expect(store.getSnapshot().data?.tasks).toHaveLength(2);
    expect(store.getSnapshot().phase).toBe("saving");
    second.resolve({
      ...save.mock.calls[1]![1],
      revision: 6,
    });
    await tick();
    expect(store.getSnapshot()).toMatchObject({
      phase: "ready",
      revision: 6,
      dirty: false,
    });
  });

  it("retains failed edits, blocks changes, and retries the same revision", async () => {
    const save = vi
      .fn<WorkspaceTransport["save"]>()
      .mockRejectedValueOnce(new WorkspaceRequestError(503, "Unavailable"))
      .mockImplementationOnce(
        async (_token: string, sent: WorkspaceSnapshot) => ({
          ...sent,
          revision: 3,
        }),
      );
    const store = new WorkspaceStore({
      load: async () => ({ revision: 2, data: data() }),
      save,
    });
    await store.connect("token");
    store.update((previous) => withTask(previous, "unsaved"));
    await tick();
    expect(store.getSnapshot()).toMatchObject({
      phase: "error",
      dirty: true,
      retryable: true,
    });
    store.update(data());
    expect(store.getSnapshot().data?.tasks).toHaveLength(1);
    await store.retry();
    expect(save.mock.calls[1]![1].revision).toBe(2);
    expect(save.mock.calls[1]![1].data.tasks).toHaveLength(1);
    expect(store.getSnapshot()).toMatchObject({ phase: "ready", dirty: false });
  });

  it("keeps a conflicting draft and never retries it as an overwrite", async () => {
    const save = vi
      .fn<WorkspaceTransport["save"]>()
      .mockRejectedValue(new WorkspaceRequestError(409, "Conflict"));
    const load = vi
      .fn()
      .mockResolvedValueOnce({ revision: 1, data: data() })
      .mockResolvedValueOnce({ revision: 3, data: data() });
    const store = new WorkspaceStore({ load, save });
    await store.connect("token");
    store.update((previous) => withTask(previous, "draft"));
    await tick();
    expect(store.getSnapshot()).toMatchObject({
      phase: "conflict",
      dirty: true,
      retryable: false,
    });
    expect(store.getSnapshot().data?.tasks[0]?.title).toBe("draft");
    await store.retry();
    await store.refresh();
    expect(save).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    await store.reload();
    expect(store.getSnapshot()).toMatchObject({
      phase: "ready",
      revision: 3,
      dirty: false,
    });
    expect(store.getSnapshot().data?.tasks).toHaveLength(0);
  });

  it("retains an unauthorized draft until explicit reconnection or disconnection", async () => {
    const save = vi
      .fn<WorkspaceTransport["save"]>()
      .mockRejectedValue(new WorkspaceRequestError(401, "Expired token"));
    const store = new WorkspaceStore({
      load: async () => ({ revision: 2, data: data() }),
      save,
    });
    await store.connect("token");
    store.update((previous) => withTask(previous, "draft"));
    await tick();
    expect(store.getSnapshot()).toMatchObject({
      phase: "unauthorized",
      dirty: true,
    });
    await store.retry();
    await store.reload();
    expect(store.getSnapshot().data?.tasks).toHaveLength(1);
    store.disconnect();
    expect(store.getSnapshot()).toMatchObject({
      phase: "disconnected",
      data: null,
      dirty: false,
    });
  });

  it("ignores old session responses and refreshes clean data explicitly", async () => {
    const oldLoad = deferred<WorkspaceSnapshot>();
    const load = vi
      .fn()
      .mockReturnValueOnce(oldLoad.promise)
      .mockResolvedValueOnce({ revision: 5, data: data() })
      .mockResolvedValueOnce({
        revision: 6,
        data: withTask(data(), "from another browser"),
      });
    const store = new WorkspaceStore({ load, save: vi.fn() });
    const previous = store.connect("old-token");
    store.disconnect();
    await store.connect("new-token");
    oldLoad.resolve({ revision: 999, data: withTask(data(), "old-session") });
    await previous;
    expect(store.getSnapshot().revision).toBe(5);
    expect(store.getSnapshot().data?.tasks).toHaveLength(0);
    await store.refresh();
    expect(store.getSnapshot().revision).toBe(6);
    expect(store.getSnapshot().data?.tasks[0]?.title).toBe(
      "from another browser",
    );
  });

  it("ignores a save completing after disconnection", async () => {
    const pending = deferred<WorkspaceSnapshot>();
    const store = new WorkspaceStore({
      load: async () => ({ revision: 0, data: data() }),
      save: () => pending.promise,
    });
    await store.connect("old-token");
    store.update((previous) => withTask(previous, "old-session"));
    store.disconnect();
    pending.resolve({ revision: 1, data: withTask(data(), "old-session") });
    await tick();
    expect(store.getSnapshot()).toMatchObject({
      phase: "disconnected",
      data: null,
      dirty: false,
    });
  });

  it("reports invalid API responses without treating them as an empty workspace", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("<!doctype html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(workspaceTransport.load("token")).rejects.toThrow(
        "invalid workspace response",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/loan-workspace",
        expect.objectContaining({
          headers: { Authorization: "Bearer token" },
          credentials: "omit",
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("metadata and message storage boundaries", () => {
  const message = {
    id: "history-only",
    contactId: "contact-a",
    text: "Historical reply",
    direction: "outbound" as const,
    sender: "Advisor",
    at: "2026-09-22T10:00:00Z",
  };
  const summary = {
    contactId: "contact-a",
    latestMessage: message,
    humanTakeover: false,
    recentOutboundAt: [message.at],
  };
  it("strips history from metadata HTTP writes and requires separate summaries in responses", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          revision: 2,
          data: data(),
          messageSummaries: [summary],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          revision: 2,
          data: { ...data(), messages: [message] },
          messageSummaries: [summary],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await workspaceTransport.save("token", {
        revision: 1,
        data: { ...data(), messages: [message] },
      });
      expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
        expectedRevision: 1,
        data: data(),
      });
      await expect(workspaceTransport.load("token")).rejects.toThrow(
        "invalid workspace response",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("imports browser history through the atomic import endpoint, never the metadata endpoint", async () => {
    const browser = { ...withTask(data(), "browser"), messages: [message] };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        revision: 1,
        data: { ...browser, messages: [] },
        messageSummaries: [summary],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await workspaceTransport.import!("token", { revision: 0, data: browser });
      expect(fetchMock.mock.calls[0]![0]).toBe("/api/v1/loan-workspace/import");
      expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
        expectedRevision: 0,
        data: browser,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("keeps metadata messages empty and does not replace seeded summaries after ordinary saves", async () => {
    const save = vi
      .fn<WorkspaceTransport["save"]>()
      .mockImplementation(async (_token, snapshot) => ({
        ...snapshot,
        revision: snapshot.revision + 1,
        messageSummaries: [],
      }));
    const store = new WorkspaceStore({
      load: async () => ({
        revision: 0,
        data: data(),
        messageSummaries: [summary],
      }),
      save,
    });
    await store.connect("token");
    store.update({ ...withTask(data(), "edit"), messages: [message] });
    await tick();
    expect(save.mock.calls[0]![1].data.messages).toEqual([]);
    expect(store.getSnapshot().data?.messages).toEqual([]);
    expect(store.getSnapshot().messageSummaries).toEqual([summary]);
  });
  it("retains a failed import including history for retry/download and blocks ordinary writes", async () => {
    const browser = { ...withTask(data(), "browser"), messages: [message] };
    const importWorkspace = vi
      .fn<NonNullable<WorkspaceTransport["import"]>>()
      .mockRejectedValueOnce(new WorkspaceRequestError(503, "Unavailable"))
      .mockResolvedValueOnce({
        revision: 1,
        data: { ...browser, messages: [] },
        messageSummaries: [summary],
      });
    const save = vi.fn<WorkspaceTransport["save"]>();
    const store = new WorkspaceStore({
      load: async () => ({ revision: 0, data: data() }),
      save,
      import: importWorkspace,
    });
    await store.connect("token");
    await store.importBrowser(browser);
    expect(store.getSnapshot()).toMatchObject({
      phase: "error",
      dirty: true,
      retryable: true,
    });
    expect(store.getSnapshot().data?.messages).toEqual([]);
    expect(store.getDraft()).toEqual(browser);
    store.update(withTask(data(), "must-not-save"));
    await store.retry();
    expect(importWorkspace.mock.calls.map((call) => call[1])).toEqual([
      { revision: 0, data: browser },
      { revision: 0, data: browser },
    ]);
    expect(save).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toMatchObject({
      phase: "ready",
      dirty: false,
      messageSummaries: [summary],
    });
  });
  it("does not import into a nonempty workspace or overwrite an import conflict on retry", async () => {
    const importWorkspace = vi
      .fn<NonNullable<WorkspaceTransport["import"]>>()
      .mockRejectedValue(new WorkspaceRequestError(409, "Conflict"));
    const store = new WorkspaceStore({
      load: async () => ({ revision: 0, data: withTask(data(), "existing") }),
      save: vi.fn(),
      import: importWorkspace,
    });
    await store.connect("token");
    await store.importBrowser({ ...data(), messages: [message] });
    expect(importWorkspace).not.toHaveBeenCalled();
    const empty = new WorkspaceStore({
      load: async () => ({ revision: 0, data: data() }),
      save: vi.fn(),
      import: importWorkspace,
    });
    await empty.connect("token");
    await empty.importBrowser({ ...data(), messages: [message] });
    await empty.retry();
    expect(importWorkspace).toHaveBeenCalledOnce();
    expect(empty.getSnapshot()).toMatchObject({
      phase: "conflict",
      dirty: true,
      retryable: false,
    });
    expect(empty.getDraft()?.messages).toEqual([message]);
  });
  it("clears visible snapshots during reload and cannot restore a session revoked during metadata save", async () => {
    const pending = deferred<WorkspaceSnapshot>();
    const store = new WorkspaceStore({
      load: async () => ({
        revision: 0,
        data: data(),
        messageSummaries: [summary],
      }),
      save: () => pending.promise,
    });
    await store.connect("token");
    store.update(withTask(data(), "draft"));
    store.expireSession(
      new WorkspaceRequestError(401, "Message token expired"),
    );
    pending.resolve({
      revision: 1,
      data: withTask(data(), "draft"),
      messageSummaries: [summary],
    });
    await tick();
    expect(store.getSnapshot()).toMatchObject({
      phase: "unauthorized",
      dirty: true,
    });
    expect(store.getSessionToken()).toBe("");
    const reload = deferred<WorkspaceSnapshot>();
    const clean = new WorkspaceStore({
      load: vi
        .fn()
        .mockResolvedValueOnce({
          revision: 0,
          data: data(),
          messageSummaries: [summary],
        })
        .mockReturnValueOnce(reload.promise),
      save: vi.fn(),
    });
    await clean.connect("token");
    const loading = clean.refresh();
    expect(clean.getSnapshot()).toMatchObject({
      phase: "loading",
      data: null,
      messageSummaries: [],
    });
    reload.resolve({ revision: 1, data: data(), messageSummaries: [] });
    await loading;
    expect(clean.getSnapshot().messageSummaries).toEqual([]);
  });
});
