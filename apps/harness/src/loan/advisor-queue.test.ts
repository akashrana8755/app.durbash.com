import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdvisorQueueError,
  advisorQueueAfterFailure,
  changeAdvisorQueueOptions,
  deriveDemoAdvisorQueue,
  initialAdvisorQueueOptions,
  loadAdvisorQueue,
  parseAdvisorQueue,
  watchAdvisorQueue,
  type AdvisorQueue,
  type AdvisorQueueItem,
} from "./advisor-queue";
import type { LoanData } from "./types";
const now = Date.parse("2026-09-27T12:00:00Z");
const item = (): AdvisorQueueItem => ({
  id: "lead-a",
  contactId: "contact-a",
  contactName: "Customer A",
  leadId: "lead-a",
  campaignId: "campaign-a",
  campaignName: "Home loans",
  stage: "Under review",
  readySince: "2026-09-27T10:00:00Z",
  advisor: "Advisor A",
  intent: "WANTS_TO_PROCEED",
  intentConfidence: 0.9,
  intentPriority: "HIGH",
  sentiment: "NEGATIVE",
  sentimentConfidence: 0.8,
  analysisAt: "2026-09-27T11:00:00Z",
});
const queue = (): AdvisorQueue => ({
  items: [item()],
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
        stage: "Under review",
        stageEnteredAt: "2026-09-27T10:00:00Z",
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
    funnels: [
      {
        id: "funnel-a",
        name: "Home loan funnel",
        product: "Home loan",
        stages: ["New enquiry", "Under review", "Approved"],
        readyForAdvisorStage: "Under review",
      },
    ],
    agents: [],
    documents: [],
    templates: [],
    tasks: [],
    messages: [],
  };
}
beforeEach(() => vi.stubEnv("VITE_API_BASE_URL", ""));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("advisor queue API boundary", () => {
  it("sends sorting/filtering with the paginated authenticated read and no write", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(queue())));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      loadAdvisorQueue(
        " token ",
        { offset: 50, sort: "intent", sentiment: "NEGATIVE" },
        new AbortController().signal,
      ),
    ).resolves.toEqual(queue());
    expect(fetcher).toHaveBeenCalledWith(
      "/api/v1/loan-workspace/advisor-queue?limit=50&offset=50&sort=intent&sentiment=NEGATIVE",
      expect.objectContaining({
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { Authorization: "Bearer token", Accept: "application/json" },
      }),
    );
    expect(fetcher.mock.calls[0]?.[1]).not.toHaveProperty("body");
  });
  it("accepts unknown dates/analysis without inventing neutral sentiment or readiness times", () => {
    const unknown = {
      ...item(),
      readySince: null,
      intent: null,
      intentConfidence: null,
      intentPriority: "UNASSESSED",
      sentiment: null,
      sentimentConfidence: null,
      analysisAt: null,
    };
    expect(
      parseAdvisorQueue({ ...queue(), items: [unknown] }).items[0],
    ).toEqual(unknown);
  });
  it.each([
    { readySince: "not a date" },
    { analysisAt: "not a date" },
    { intentPriority: "APPROVED" },
    { sentiment: "happy" },
    { sentimentConfidence: 100 },
    { intentConfidence: -1 },
    { intent: {} },
  ])("rejects malformed analysis and stage dates %j", (change) => {
    expect(() =>
      parseAdvisorQueue({ ...queue(), items: [{ ...item(), ...change }] }),
    ).toThrow("invalid advisor queue");
  });
  it("rejects duplicate identities and impossible page sizes", () => {
    expect(() =>
      parseAdvisorQueue({ ...queue(), total: 2, items: [item(), item()] }),
    ).toThrow();
    expect(() => parseAdvisorQueue({ ...queue(), limit: 0 })).toThrow();
    expect(() => parseAdvisorQueue({ ...queue(), total: 0 })).toThrow();
  });
  it("clears cached rows on revoked access and preserves explicitly stale rows on transient failure", () => {
    const snapshot = queue();
    expect(
      advisorQueueAfterFailure(snapshot, new AdvisorQueueError(401, "expired")),
    ).toBeNull();
    expect(
      advisorQueueAfterFailure(
        snapshot,
        new AdvisorQueueError(403, "forbidden"),
      ),
    ).toBeNull();
    expect(
      advisorQueueAfterFailure(snapshot, new AdvisorQueueError(503, "busy")),
    ).toBe(snapshot);
  });
  it("uses safe errors and never fetches with an empty session", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response("private internal details", { status: 403 }),
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      loadAdvisorQueue(
        "",
        initialAdvisorQueueOptions,
        new AbortController().signal,
      ),
    ).rejects.toThrow("Reconnect");
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      loadAdvisorQueue(
        "token",
        initialAdvisorQueueOptions,
        new AbortController().signal,
      ),
    ).rejects.toThrow("permission");
  });
  it("resets to the first page when either filter or sort changes", () => {
    const current = {
      offset: 100,
      sort: "oldest" as const,
      sentiment: "all" as const,
    };
    expect(changeAdvisorQueueOptions(current, { sort: "intent" })).toEqual({
      offset: 0,
      sort: "intent",
      sentiment: "all",
    });
    expect(
      changeAdvisorQueueOptions(current, { sentiment: "NEGATIVE" }),
    ).toEqual({ offset: 0, sort: "oldest", sentiment: "NEGATIVE" });
    expect(current.offset).toBe(100);
  });
});
describe("demo advisor readiness", () => {
  it("derives readiness from a marked matching stage and uses entry time without making up analysis", () => {
    expect(
      deriveDemoAdvisorQueue(demo(), initialAdvisorQueueOptions, now).items,
    ).toEqual([
      expect.objectContaining({
        leadId: "lead-a",
        stage: "Under review",
        readySince: "2026-09-27T10:00:00Z",
        intent: null,
        sentiment: null,
        intentPriority: "UNASSESSED",
      }),
    ]);
    const data = demo();
    delete data.applications[0]!.stageEnteredAt;
    expect(deriveDemoAdvisorQueue(data).items[0]?.readySince).toBeNull();
  });
  it("never infers readiness from an unmarked later stage", () => {
    const data = demo();
    delete data.funnels[0]!.readyForAdvisorStage;
    expect(deriveDemoAdvisorQueue(data).items).toEqual([]);
    data.funnels[0]!.readyForAdvisorStage = "Under review";
    data.applications[0]!.stage = "Approved";
    expect(deriveDemoAdvisorQueue(data).items).toEqual([]);
  });
  it("excludes contacts without opt-in, closed leads and inactive campaigns", () => {
    const data = demo();
    data.contacts[0]!.consent = "Opted out";
    expect(deriveDemoAdvisorQueue(data).items).toEqual([]);
    data.contacts[0]!.consent = "Unknown";
    expect(deriveDemoAdvisorQueue(data).items).toEqual([]);
    data.contacts[0]!.consent = "Opted in";
    for (const stage of ["Closed", "Disbursed"] as const) {
      data.applications[0]!.stage = stage;
      data.funnels[0]!.readyForAdvisorStage = stage;
      expect(deriveDemoAdvisorQueue(data).items).toEqual([]);
    }
    const paused = demo();
    paused.campaigns[0]!.status = "Paused";
    expect(deriveDemoAdvisorQueue(paused).items).toHaveLength(1);
    paused.campaigns[0]!.status = "Completed";
    expect(deriveDemoAdvisorQueue(paused).items).toEqual([]);
  });
  it("never reactivates an older campaign membership when the latest lead is not ready", () => {
    const data = demo();
    data.applications.push({
      ...data.applications[0]!,
      id: "lead-b",
      stage: "New enquiry",
    });
    data.campaigns.push({
      ...data.campaigns[0]!,
      id: "campaign-b",
      createdAt: "2026-09-26T00:00:00Z",
      leads: [{ ...data.campaigns[0]!.leads[0]!, applicationId: "lead-b" }],
    });
    expect(deriveDemoAdvisorQueue(data).items).toEqual([]);
    data.applications[1]!.stage = "Under review";
    expect(deriveDemoAdvisorQueue(data).items.map((row) => row.leadId)).toEqual(
      ["lead-b"],
    );
  });
  it("sorts before pagination, keeps unknown dates last and filters absent analysis honestly", () => {
    const data = demo();
    for (const [id, at] of [
      ["b", "2026-09-27T09:00:00Z"],
      ["c", undefined],
    ] as const) {
      data.contacts.push({ ...data.contacts[0]!, id: `contact-${id}` });
      data.applications.push({
        ...data.applications[0]!,
        id: `lead-${id}`,
        contactId: `contact-${id}`,
        stageEnteredAt: at,
      });
      data.campaigns[0]!.leads.push({
        ...data.campaigns[0]!.leads[0]!,
        contactId: `contact-${id}`,
        applicationId: `lead-${id}`,
      });
    }
    const oldest = deriveDemoAdvisorQueue(
      data,
      initialAdvisorQueueOptions,
      now,
      1,
    );
    expect(oldest.items[0]?.leadId).toBe("lead-b");
    expect(oldest.hasMore).toBe(true);
    expect(oldest.total).toBe(3);
    expect(
      deriveDemoAdvisorQueue(
        data,
        { ...initialAdvisorQueueOptions, offset: 1 },
        now,
        1,
      ).items[0]?.leadId,
    ).toBe("lead-a");
    expect(
      deriveDemoAdvisorQueue(data, {
        ...initialAdvisorQueueOptions,
        sort: "newest",
      }).items.map((row) => row.leadId),
    ).toEqual(["lead-a", "lead-b", "lead-c"]);
    expect(
      deriveDemoAdvisorQueue(data, {
        ...initialAdvisorQueueOptions,
        sentiment: "POSITIVE",
      }).items,
    ).toEqual([]);
    expect(
      deriveDemoAdvisorQueue(data, {
        ...initialAdvisorQueueOptions,
        sentiment: "UNASSESSED",
      }).total,
    ).toBe(3);
  });
});
describe("advisor queue polling", () => {
  it("pauses background polls while hidden and aborts on navigation", async () => {
    vi.useFakeTimers();
    let visible = false;
    const load = vi.fn().mockResolvedValue(queue()),
      controller = new AbortController();
    const stop = watchAdvisorQueue({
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
  it("does not publish a delayed result from an old page, filter or workspace", async () => {
    vi.useFakeTimers();
    let resolve!: (value: AdvisorQueue) => void;
    const load = vi.fn(
        () =>
          new Promise<AdvisorQueue>((done) => {
            resolve = done;
          }),
      ),
      onData = vi.fn();
    const controller = new AbortController();
    watchAdvisorQueue({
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
  it.each([401, 403, 404])(
    "stops polling after unavailable access %i",
    async (status) => {
      vi.useFakeTimers();
      const load = vi
          .fn()
          .mockRejectedValue(new AdvisorQueueError(status, "unavailable")),
        onError = vi.fn();
      const stop = watchAdvisorQueue({
        load,
        signal: new AbortController().signal,
        onData: vi.fn(),
        onError,
      });
      await vi.advanceTimersByTimeAsync(60000);
      expect(load).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledOnce();
      stop();
    },
  );
});
