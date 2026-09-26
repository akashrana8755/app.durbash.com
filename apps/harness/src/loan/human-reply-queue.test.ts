import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HumanReplyQueueError,
  deriveDemoHumanReplyQueue,
  loadHumanReplyQueue,
  parseHumanReplyQueue,
  queueAfterFailure,
  sortHumanReplyItems,
  waitingTime,
  watchHumanReplyQueue,
  type HumanReplyItem,
  type HumanReplyQueue,
} from "./human-reply-queue";
import type { LoanData } from "./types";
const now = Date.parse("2026-09-26T12:00:00Z");
const item = (
  id: string,
  waitingSince = "2026-09-26T11:00:00Z",
  overdue = false,
): HumanReplyItem => ({
  id,
  contactId: `contact-${id}`,
  contactName: `Customer ${id}`,
  leadId: `lead-${id}`,
  campaignId: "campaign-a",
  campaignName: "Home loans",
  category: "CUSTOMER_REQUEST",
  reason: "Customer asked for an advisor",
  reasonCode: "CUSTOMER_REQUEST",
  waitingSince,
  dueAt: null,
  overdue,
  advisor: "Advisor",
  reconciliationRequired: false,
  processingBlocked: false,
});
const queue = (): HumanReplyQueue => ({
  items: [item("a")],
  total: 1,
  offset: 0,
  limit: 50,
  hasMore: false,
  asOf: new Date(now).toISOString(),
});
function demo(): LoanData {
  return {
    version: 1,
    contacts: [
      {
        id: "contact-a",
        name: "Customer A",
        phone: "919000000101",
        city: "Delhi",
        language: "Hindi",
        group: "Test",
        consent: "Opted in",
        owner: "Test advisor",
      },
    ],
    applications: [
      {
        id: "lead-a",
        contactId: "contact-a",
        product: "Home loan",
        amount: 4000000,
        stage: "Interested",
        lender: "Unassigned",
        documents: [],
      },
    ],
    campaigns: [
      {
        id: "campaign-a",
        name: "Home loans",
        product: "Home loan",
        objective: "Test",
        status: "Active",
        agentId: "agent-a",
        owner: "Test advisor",
        audience: "Test",
        leads: [
          {
            contactId: "contact-a",
            applicationId: "lead-a",
            delivery: "Read",
            replied: true,
          },
        ],
        documentIds: [],
        funnelId: "funnel-a",
        templateId: "template-a",
        schedule: "",
        createdAt: "2026-09-25T00:00:00Z",
      },
    ],
    agents: [],
    documents: [],
    templates: [],
    funnels: [],
    tasks: [
      {
        id: "task-a",
        contactId: "contact-a",
        applicationId: "lead-a",
        title: "Please help me",
        kind: "Reply needed",
        due: "2026-09-26T11:30:00Z",
        completed: false,
      },
    ],
    messages: [
      {
        id: "m1",
        contactId: "contact-a",
        direction: "inbound",
        sender: "Customer A",
        at: "2026-09-26T10:00:00Z",
        text: "Please connect me to an advisor",
      },
    ],
  };
}
beforeEach(() => vi.stubEnv("VITE_API_BASE_URL", ""));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("human reply queue boundary", () => {
  it("authenticates a read-only paginated request without caching", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(queue())));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      loadHumanReplyQueue(" token ", 50, new AbortController().signal),
    ).resolves.toEqual(queue());
    expect(fetcher).toHaveBeenCalledWith(
      "/api/v1/loan-workspace/human-reply-queue?limit=50&offset=50",
      expect.objectContaining({
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { Authorization: "Bearer token", Accept: "application/json" },
      }),
    );
    expect(fetcher.mock.calls[0]?.[1]).not.toHaveProperty("body");
  });
  it("validates flags, dates and unique row identities", () => {
    expect(parseHumanReplyQueue(queue())).toEqual(queue());
    expect(() =>
      parseHumanReplyQueue({
        ...queue(),
        items: [{ ...item("a"), reconciliationRequired: "true" }],
      }),
    ).toThrow("invalid human reply queue");
    expect(() =>
      parseHumanReplyQueue({
        ...queue(),
        items: [{ ...item("a"), waitingSince: "bad" }],
      }),
    ).toThrow();
    expect(() =>
      parseHumanReplyQueue({
        ...queue(),
        total: 2,
        items: [item("a"), item("a")],
      }),
    ).toThrow();
  });
  it("prioritizes uncertain deliveries, then overdue replies and longest wait", () => {
    const items = [
      item("recent", "2026-09-26T11:00:00Z", true),
      { ...item("old", "2026-09-26T08:00:00Z"), reconciliationRequired: true },
      item("older-overdue", "2026-09-26T09:00:00Z", true),
    ];
    expect(sortHumanReplyItems(items).map((entry) => entry.id)).toEqual([
      "old",
      "older-overdue",
      "recent",
    ]);
    expect(items[0]?.id).toBe("recent");
  });
  it("removes cached customer data on revoked access but keeps a stale snapshot on transient failure", () => {
    const snapshot = queue();
    expect(
      queueAfterFailure(snapshot, new HumanReplyQueueError(401, "expired")),
    ).toBeNull();
    expect(
      queueAfterFailure(snapshot, new HumanReplyQueueError(403, "forbidden")),
    ).toBeNull();
    expect(
      queueAfterFailure(snapshot, new HumanReplyQueueError(503, "busy")),
    ).toBe(snapshot);
  });
  it("uses safe errors rather than rendering backend response bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("private internal details", { status: 403 }),
        ),
    );
    await expect(
      loadHumanReplyQueue("token", 0, new AbortController().signal),
    ).rejects.toThrow("permission");
    await expect(
      loadHumanReplyQueue("", 0, new AbortController().signal),
    ).rejects.toThrow("Reconnect");
  });
  it.each([
    ["2026-09-26T12:01:00Z", "Just now"],
    ["2026-09-26T11:59:00Z", "1m"],
    ["2026-09-26T10:45:00Z", "1h 15m"],
    ["2026-09-24T10:00:00Z", "2d 2h"],
  ])("formats waiting duration %s", (since, label) => {
    expect(waitingTime(since, now)).toBe(label);
  });
});
describe("demo queue derivation", () => {
  it("uses existing open reply tasks, current campaign and earliest unanswered inbound", () => {
    const data = demo();
    data.messages.push({
      ...data.messages[0]!,
      id: "m2",
      at: "2026-09-26T11:00:00Z",
    });
    data.tasks.push({ ...data.tasks[0]!, id: "task-b" });
    const result = deriveDemoHumanReplyQueue(data, now);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      contactName: "Customer A",
      campaignName: "Home loans",
      leadId: "lead-a",
      waitingSince: "2026-09-26T10:00:00Z",
      overdue: true,
      advisor: "Test advisor",
    });
  });
  it("does not invent rows for an empty workspace or include completed, opted-out or closed leads", () => {
    const data = demo();
    data.tasks[0]!.completed = true;
    expect(deriveDemoHumanReplyQueue(data, now).items).toEqual([]);
    data.tasks[0]!.completed = false;
    data.contacts[0]!.consent = "Opted out";
    expect(deriveDemoHumanReplyQueue(data, now).items).toEqual([]);
    data.contacts[0]!.consent = "Opted in";
    data.applications[0]!.stage = "Closed";
    expect(deriveDemoHumanReplyQueue(data, now).items).toEqual([]);
    expect(
      deriveDemoHumanReplyQueue({ ...demo(), tasks: [] }, now).items,
    ).toEqual([]);
  });
  it("ignores stale campaign tasks and clears after a confirmed reply, never a note", () => {
    const data = demo();
    data.messages.push({
      ...data.messages[0]!,
      id: "handoff",
      direction: "note",
      text: "Conversation assigned to advisor Test advisor.",
      at: "2026-09-26T11:00:00Z",
    });
    expect(deriveDemoHumanReplyQueue(data, now).items).toHaveLength(1);
    data.messages.push({
      ...data.messages[0]!,
      id: "reply",
      direction: "outbound",
      sender: "Test advisor",
      at: "2026-09-26T11:01:00Z",
    });
    expect(deriveDemoHumanReplyQueue(data, now).items).toEqual([]);
    data.messages.pop();
    data.campaigns.push({
      ...data.campaigns[0]!,
      id: "new-campaign",
      createdAt: "2026-09-26T10:00:00Z",
      leads: [
        {
          contactId: "contact-a",
          applicationId: "lead-new",
          delivery: "Read",
          replied: true,
        },
      ],
    });
    expect(deriveDemoHumanReplyQueue(data, now).items).toEqual([]);
  });
});
describe("queue polling", () => {
  it("pauses while hidden and cancels on navigation without a write", async () => {
    vi.useFakeTimers();
    let visible = false;
    const load = vi.fn().mockResolvedValue(queue());
    const controller = new AbortController();
    const stop = watchHumanReplyQueue({
      load,
      signal: controller.signal,
      onData: vi.fn(),
      onError: vi.fn(),
      isVisible: () => visible,
    });
    await vi.advanceTimersByTimeAsync(45000);
    expect(load).toHaveBeenCalledTimes(1);
    visible = true;
    await vi.advanceTimersByTimeAsync(15000);
    expect(load).toHaveBeenCalledTimes(2);
    controller.abort();
    await vi.advanceTimersByTimeAsync(60000);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
  });
  it("fences a delayed response after the workspace changes", async () => {
    vi.useFakeTimers();
    let resolve!: (value: HumanReplyQueue) => void;
    const load = vi.fn(
        () =>
          new Promise<HumanReplyQueue>((done) => {
            resolve = done;
          }),
      ),
      onData = vi.fn();
    const controller = new AbortController();
    watchHumanReplyQueue({
      load,
      signal: controller.signal,
      onData,
      onError: vi.fn(),
    });
    controller.abort();
    resolve(queue());
    await vi.advanceTimersByTimeAsync(45000);
    expect(onData).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
  });
  it("stops polling on forbidden access", async () => {
    vi.useFakeTimers();
    const load = vi
        .fn()
        .mockRejectedValue(new HumanReplyQueueError(403, "forbidden")),
      onError = vi.fn();
    const stop = watchHumanReplyQueue({
      load,
      signal: new AbortController().signal,
      onData: vi.fn(),
      onError,
    });
    await vi.advanceTimersByTimeAsync(60000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledOnce();
    stop();
  });
});
