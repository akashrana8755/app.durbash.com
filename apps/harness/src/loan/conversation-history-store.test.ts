import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRequestError } from "./workspace-store";
import type { ConversationMessage } from "./types";
import {
  ConversationHistoryStore,
  conversationTransport,
  summarizeMessages,
  type AppendMessageResult,
  type MessagePage,
  type MessageSummary,
  type ConversationTransport,
} from "./conversation-history-store";

const message = (
  id: string,
  contactId = "contact-a",
  at = "2026-09-22T10:00:00Z",
): ConversationMessage => ({
  id,
  contactId,
  at,
  text: id,
  direction: "inbound",
  sender: "Customer",
});
const summary = (latest?: ConversationMessage): MessageSummary => ({
  contactId: latest?.contactId ?? "contact-a",
  latestMessage: latest,
  lastInboundAt: latest?.at,
  humanTakeover: false,
  recentOutboundAt: [],
});
const page = (
  messages: ConversationMessage[],
  nextCursor: string | null = null,
): MessagePage => ({ messages, nextCursor, summary: summary(messages.at(-1)) });
const tick = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
afterEach(() => vi.unstubAllGlobals());

describe("conversation history transport", () => {
  it("sends a library document by its server ID with an optional caption and accepts the saved file card", async () => {
    const documentAttachment = {
      libraryDocumentId: "brochure-1",
      fileName: "brochure.pdf",
      mimeType: "application/pdf",
      byteSize: 100,
    };
    const draft = {
      ...message("file-request"),
      direction: "outbound" as const,
      text: "",
      documentAttachment,
    };
    const saved = { ...draft, text: documentAttachment.fileName };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          commandId: draft.id,
          contactId: draft.contactId,
          status: "SENT",
          messageId: saved.id,
        }),
      )
      .mockResolvedValueOnce(Response.json(page([saved])));
    vi.stubGlobal("fetch", fetchMock);
    const result = await conversationTransport.append("token", draft, "lead-a");
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      commandId: "file-request",
      contactId: "contact-a",
      leadId: "lead-a",
      text: "",
      libraryDocumentId: "brochure-1",
    });
    expect(result.message.documentAttachment).toEqual(documentAttachment);
  });

  it("loads only a 50-message contact page and sends an opaque cursor without interpreting it", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(page([message("m1", "contact & a")], "next-opaque")),
      );
    vi.stubGlobal("fetch", fetchMock);
    await conversationTransport.page("token", "contact & a", "cursor?=+");
    const [path, init] = fetchMock.mock.calls[0]!;
    const url = new URL(path as string, "http://localhost");
    expect(url.pathname).toBe("/api/v1/loan-workspace/messages");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      contactId: "contact & a",
      limit: "50",
      before: "cursor?=+",
    });
    expect(init).toMatchObject({
      method: "GET",
      headers: { Authorization: "Bearer token" },
      credentials: "omit",
      cache: "no-store",
    });
    expect(init?.body).toBeUndefined();
  });
  it("sends an advisor reply against its selected lead and loads only the confirmed transcript", async () => {
    const outgoing = {
      ...message("stable-id"),
      direction: "outbound" as const,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          commandId: outgoing.id,
          contactId: outgoing.contactId,
          status: "SENT",
          messageId: outgoing.id,
        }),
      )
      .mockResolvedValueOnce(Response.json(page([outgoing])));
    vi.stubGlobal("fetch", fetchMock);
    await conversationTransport.append("token", outgoing, "lead-a");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/loan-workspace/outbound/advisor",
    );
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      commandId: outgoing.id,
      contactId: outgoing.contactId,
      leadId: "lead-a",
      text: outgoing.text,
    });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      credentials: "omit",
    });
  });
  it("does not append a transcript or accept an uncertain delivery as sent", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        commandId: "stable-id",
        contactId: "contact-a",
        status: "UNKNOWN",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      conversationTransport.append(
        "token",
        { ...message("stable-id"), direction: "outbound" },
        "lead-a",
      ),
    ).rejects.toThrow("must reconcile");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("never falls back to recording an unsent reply when no active lead is selected", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      conversationTransport.append("token", {
        ...message("reply"),
        direction: "outbound",
      }),
    ).rejects.toThrow("Select the active campaign lead");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("rejects a page for another customer and malformed success responses", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(page([message("private", "other")])))
      .mockResolvedValueOnce(new Response("<html>error</html>"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      conversationTransport.page("token", "contact-a"),
    ).rejects.toThrow("invalid conversation response");
    await expect(
      conversationTransport.append("token", message("m1")),
    ).rejects.toThrow("invalid conversation response");
  });
  it("accepts a 512-codepoint Unicode preview returned by PostgreSQL", async () => {
    const latest = { ...message("m1"), text: "😀".repeat(512) };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          messages: [],
          nextCursor: null,
          summary: summary(latest),
        }),
      ),
    );
    await expect(
      conversationTransport.page("token", "contact-a"),
    ).resolves.toMatchObject({
      summary: { latestMessage: { text: latest.text } },
    });
  });
});

describe("conversation history cache", () => {
  it("does not lose an older-page click when a background refresh is still pending", async () => {
    const pendingPage = deferred<MessagePage>();
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page([message("m3"), message("m4")], "before-m3"))
      .mockImplementationOnce(() => pendingPage.promise)
      .mockResolvedValueOnce(page([message("m1"), message("m2")], null));
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append: vi.fn(),
    });
    await store.ensure("contact-a");
    const syncing = store.sync("contact-a");
    const loadingOlder = store.loadOlder("contact-a");
    pendingPage.resolve(
      page([message("m3"), message("m4"), message("m5")], "before-m3"),
    );
    await Promise.all([syncing, loadingOlder]);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(fetchPage.mock.calls[2]).toEqual([
      "token",
      "contact-a",
      "before-m3",
    ]);
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((entry) => entry.id),
    ).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  it("syncs messages and ownership without dropping older pages or setting loading", async () => {
    const history = Array.from({ length: 100 }, (_, index) =>
      message(`m${index + 1}`),
    );
    const incoming = message("live-inbound");
    const reply = {
      ...message("live-ai-reply"),
      direction: "outbound" as const,
    };
    const pendingPage = deferred<MessagePage>();
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page(history.slice(50), "before-m51"))
      .mockResolvedValueOnce(page(history.slice(0, 50), null))
      .mockImplementationOnce(() => pendingPage.promise);
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append: vi.fn(),
    });
    await store.ensure("contact-a");
    await store.loadOlder("contact-a");
    const syncing = store.sync("contact-a");
    expect(store.getSnapshot().conversations.get("contact-a")?.loading).toBe(
      false,
    );
    pendingPage.resolve({
      ...page([...history.slice(52), incoming, reply], "before-m53"),
      summary: { ...summary(reply), humanTakeover: true },
    });
    await syncing;
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((entry) => entry.id),
    ).toEqual([...history, incoming, reply].map((entry) => entry.id));
    expect(
      store.getSnapshot().conversations.get("contact-a")?.nextCursor,
    ).toBeNull();
    expect(store.getSnapshot().summaries.get("contact-a")?.humanTakeover).toBe(
      true,
    );
  });

  it("background sync retains a failed draft and cannot revert ownership from a newer append", async () => {
    const old = message("old");
    const note = {
      ...message("takeover"),
      direction: "note" as const,
      text: "Conversation assigned to advisor Neha.",
    };
    const pendingPage = deferred<MessagePage>();
    const append = vi
      .fn<ConversationTransport["append"]>()
      .mockRejectedValueOnce(
        new WorkspaceRequestError(503, "Retry this handoff"),
      )
      .mockResolvedValueOnce({
        message: note,
        summary: { ...summary(old), humanTakeover: true },
      });
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page([old]))
      .mockResolvedValueOnce(page([old]))
      .mockImplementationOnce(() => pendingPage.promise);
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append,
    });
    await store.ensure("contact-a");
    await expect(store.append(note)).rejects.toThrow("Retry this handoff");
    await store.sync("contact-a");
    expect(store.getSnapshot().conversations.get("contact-a")).toMatchObject({
      pendingMessage: note,
      error: "Retry this handoff",
    });
    const syncing = store.sync("contact-a");
    await store.append(note);
    pendingPage.resolve(page([old]));
    await syncing;
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toEqual([old, note]);
    expect(store.getSnapshot().summaries.get("contact-a")?.humanTakeover).toBe(
      true,
    );
  });

  it("background sync restarts the window when local append is its only overlap across a gap", async () => {
    const initial = Array.from({ length: 50 }, (_, index) =>
      message(`m${index + 1}`),
    );
    const latest = Array.from({ length: 50 }, (_, index) =>
      message(`m${index + 62}`),
    );
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page(initial, null))
      .mockResolvedValueOnce(page(latest, "before-m62"));
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append: async () => ({
        message: latest.at(-1)!,
        summary: summary(latest.at(-1)),
      }),
    });
    await store.ensure("contact-a");
    await store.append(latest.at(-1)!);
    await store.sync("contact-a");
    expect(store.getSnapshot().conversations.get("contact-a")).toMatchObject({
      messages: latest,
      nextCursor: "before-m62",
    });
  });

  it("loads lazily, de-duplicates older pages and resets the contiguous window on explicit refresh", async () => {
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page([message("m3"), message("m4")], "before-m3"))
      .mockResolvedValueOnce(
        page([message("m1"), message("m2"), message("m3")], null),
      )
      .mockResolvedValueOnce(page([message("m4"), message("m5")], "before-m4"));
    const store = new ConversationHistoryStore(
      "token",
      [summary(message("m4"))],
      { page: fetchPage, append: vi.fn() },
    );
    expect(fetchPage).not.toHaveBeenCalled();
    expect(store.getSnapshot().conversations.size).toBe(0);
    await store.ensure("contact-a");
    await store.ensure("contact-a");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await store.loadOlder("contact-a");
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((item) => item.id),
    ).toEqual(["m1", "m2", "m3", "m4"]);
    await store.refresh("contact-a");
    expect(fetchPage.mock.calls[1]).toEqual([
      "token",
      "contact-a",
      "before-m3",
    ]);
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((item) => item.id),
    ).toEqual(["m4", "m5"]);
    expect(store.getSnapshot().conversations.get("contact-a")?.nextCursor).toBe(
      "before-m4",
    );
  });
  it("restarts paging at the latest window when more than 50 new arrivals leave a gap", async () => {
    const latest = Array.from({ length: 50 }, (_, i) =>
      message(`m${i + 60}`, "contact-a", "2020-01-01T00:00:00Z"),
    );
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page([message("m1"), message("m2")], null))
      .mockResolvedValueOnce(page(latest, "before-m60"))
      .mockResolvedValueOnce(
        page([message("m58"), message("m59")], "before-m58"),
      );
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append: vi.fn(),
    });
    await store.ensure("contact-a");
    await store.refresh("contact-a");
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((item) => item.id),
    ).toEqual(latest.map((item) => item.id));
    expect(store.getSnapshot().conversations.get("contact-a")?.nextCursor).toBe(
      "before-m60",
    );
    await store.loadOlder("contact-a");
    expect(fetchPage.mock.calls[2]).toEqual([
      "token",
      "contact-a",
      "before-m60",
    ]);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages[0]?.id,
    ).toBe("m58");
  });
  it("does not replace a newer append/summary with a stale in-flight page or reorder by client timestamp", async () => {
    const pending = deferred<MessagePage>();
    const older = message("m1", "contact-a", "2030-01-01T00:00:00Z");
    const newer = {
      ...message("m2", "contact-a", "2020-01-01T00:00:00Z"),
      direction: "outbound" as const,
    };
    const fresh = { ...summary(newer), humanTakeover: true };
    const store = new ConversationHistoryStore("token", [], {
      page: () => pending.promise,
      append: async () => ({ message: newer, summary: fresh }),
    });
    const loading = store.ensure("contact-a");
    await store.append(newer);
    pending.resolve(page([older]));
    await loading;
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((item) => item.id),
    ).toEqual(["m1", "m2"]);
    expect(store.getSnapshot().summaries.get("contact-a")).toEqual(fresh);
  });
  it("adopts the refreshed cursor when the only overlap was a local append", async () => {
    const initial = Array.from({ length: 50 }, (_, i) => message(`m${i + 1}`));
    const latest = Array.from({ length: 50 }, (_, i) => message(`m${i + 62}`));
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page(initial, null))
      .mockResolvedValueOnce(page(latest, "before-m62"));
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append: async () => ({
        message: message("m111"),
        summary: summary(message("m111")),
      }),
    });
    await store.ensure("contact-a");
    await store.append(message("m111"));
    await store.refresh("contact-a");
    expect(store.getSnapshot().conversations.get("contact-a")?.nextCursor).toBe(
      "before-m62",
    );
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((item) => item.id),
    ).toEqual(latest.map((item) => item.id));
  });
  it("keeps a failed draft across other contact loads and refreshes until its matching ID succeeds", async () => {
    const failed = message("failed-id");
    const append = vi
      .fn<ConversationTransport["append"]>()
      .mockRejectedValueOnce(new WorkspaceRequestError(503, "Unavailable"))
      .mockResolvedValueOnce({
        message: message("second-id"),
        summary: summary(message("second-id")),
      })
      .mockResolvedValueOnce({ message: failed, summary: summary(failed) });
    const store = new ConversationHistoryStore("token", [], {
      page: async (_token, contactId) => ({
        messages: [],
        nextCursor: null,
        summary: { ...summary(), contactId },
      }),
      append,
    });
    await expect(store.append(failed)).rejects.toThrow("Unavailable");
    await store.ensure("contact-b");
    await store.refresh("contact-a");
    expect(
      store.getSnapshot().conversations.get("contact-a")?.pendingMessage,
    ).toEqual(failed);
    await store.append(message("second-id"));
    expect(
      store.getSnapshot().conversations.get("contact-a")?.pendingMessage,
    ).toEqual(failed);
    await store.append(failed);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.pendingMessage,
    ).toBeUndefined();
  });
  it("keeps failed page cursors available for retry and retains cached messages", async () => {
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockResolvedValueOnce(page([message("m2")], "older"))
      .mockRejectedValueOnce(new WorkspaceRequestError(503, "Unavailable"))
      .mockResolvedValueOnce(page([message("m1")]));
    const store = new ConversationHistoryStore("token", [], {
      page: fetchPage,
      append: vi.fn(),
    });
    await store.ensure("contact-a");
    await store.loadOlder("contact-a");
    expect(store.getSnapshot().conversations.get("contact-a")).toMatchObject({
      error: "Unavailable",
      loading: false,
      nextCursor: "older",
      messages: [message("m2")],
    });
    await store.loadOlder("contact-a");
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toHaveLength(2);
  });
  it("rejects a failed append and retries the same ID without optimistic ghost messages", async () => {
    const outgoing = message("retry-id");
    const append = vi
      .fn<ConversationTransport["append"]>()
      .mockRejectedValueOnce(new WorkspaceRequestError(503, "Unavailable"))
      .mockResolvedValueOnce({ message: outgoing, summary: summary(outgoing) });
    const store = new ConversationHistoryStore("token", [], {
      page: vi.fn(),
      append,
    });
    await expect(store.append(outgoing)).rejects.toThrow("Unavailable");
    expect(
      store.getSnapshot().conversations.get("contact-a")?.pendingMessage,
    ).toEqual(outgoing);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toEqual([]);
    await store.append(outgoing);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.pendingMessage,
    ).toBeUndefined();
    expect(append.mock.calls.map((call) => call[1].id)).toEqual([
      "retry-id",
      "retry-id",
    ]);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toEqual([outgoing]);
  });
  it("serializes distinct appends per customer and deduplicates a repeated in-flight ID", async () => {
    const first = deferred<AppendMessageResult>();
    const second = deferred<AppendMessageResult>();
    const append = vi
      .fn<ConversationTransport["append"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const store = new ConversationHistoryStore("token", [], {
      page: vi.fn(),
      append,
    });
    const a = store.append(message("m1"));
    expect(store.append(message("m1"))).toBe(a);
    const b = store.append(message("m2"));
    await tick();
    expect(append).toHaveBeenCalledTimes(1);
    first.resolve({ message: message("m1"), summary: summary(message("m1")) });
    await a;
    await tick();
    expect(append).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().conversations.get("contact-a")?.sending).toBe(
      true,
    );
    second.resolve({ message: message("m2"), summary: summary(message("m2")) });
    await b;
    await tick();
    expect(
      store
        .getSnapshot()
        .conversations.get("contact-a")
        ?.messages.map((item) => item.id),
    ).toEqual(["m1", "m2"]);
    expect(store.getSnapshot().conversations.get("contact-a")?.sending).toBe(
      false,
    );
  });
  it("keeps out-of-order contact responses isolated and ignores all old-session responses after reset", async () => {
    const a = deferred<MessagePage>();
    const b = deferred<MessagePage>();
    const fetchPage = vi
      .fn<ConversationTransport["page"]>()
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise);
    const store = new ConversationHistoryStore("old", [], {
      page: fetchPage,
      append: vi.fn(),
    });
    const openingA = store.ensure("contact-a");
    const openingB = store.ensure("contact-b");
    b.resolve(page([message("b1", "contact-b")]));
    await openingB;
    expect(
      store.getSnapshot().conversations.get("contact-b")?.messages[0]?.id,
    ).toBe("b1");
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toEqual([]);
    store.reset("new", [summary(message("new", "contact-c"))]);
    a.resolve(page([message("private-old")]));
    await openingA;
    expect(store.getSnapshot().conversations.size).toBe(0);
    expect([...store.getSnapshot().summaries.keys()]).toEqual(["contact-c"]);
  });
  it("clears messages and summaries on unauthorized responses and rejects old-session append completion", async () => {
    const pending = deferred<AppendMessageResult>();
    const onUnauthorized = vi.fn();
    const store = new ConversationHistoryStore(
      "old",
      [summary(message("private"))],
      {
        page: async () => {
          throw new WorkspaceRequestError(401, "Expired");
        },
        append: () => pending.promise,
      },
      onUnauthorized,
    );
    const saving = store.append(message("old-append"));
    await tick();
    await store.ensure("contact-a");
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(store.getSnapshot().summaries.size).toBe(0);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toEqual([]);
    expect(
      store.getSnapshot().conversations.get("contact-a")?.pendingMessage?.id,
    ).toBe("old-append");
    const rejected = expect(saving).rejects.toThrow("connection changed");
    pending.resolve({
      message: message("old-append"),
      summary: summary(message("old-append")),
    });
    await rejected;
    expect(
      store.getSnapshot().conversations.get("contact-a")?.messages,
    ).toEqual([]);
    store.reset();
    expect(store.getSnapshot().conversations.size).toBe(0);
  });
});

describe("demo history summaries", () => {
  it("uses all history for inbound/handoff context and excludes notes from the preview", () => {
    const messages = [
      {
        ...message("in", "contact-a", "2026-09-01T10:00:00Z"),
        direction: "inbound" as const,
      },
      {
        ...message("handoff", "contact-a", "2026-09-02T10:00:00Z"),
        direction: "note" as const,
        text: "Conversation assigned to advisor",
      },
      ...Array.from({ length: 70 }, (_, i) => ({
        ...message(
          `out-${i}`,
          "contact-a",
          new Date(
            Date.parse("2026-09-03T10:00:00Z") + i * 60000,
          ).toISOString(),
        ),
        direction: "outbound" as const,
      })),
    ];
    const result = summarizeMessages(messages).get("contact-a")!;
    expect(result.lastInboundAt).toBe(messages[0]!.at);
    expect(result.humanTakeover).toBe(true);
    expect(result.latestMessage?.id).toBe("out-69");
    expect(result.recentOutboundAt).toEqual(
      messages.slice(-2).map((item) => item.at),
    );
  });
});
