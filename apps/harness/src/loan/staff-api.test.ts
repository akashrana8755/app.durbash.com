import { afterEach, describe, expect, it, vi } from "vitest";
import {
  advisorPatch,
  staffWorkspaceTransport,
  updateStaffProfile,
} from "./staff-api";
import { loanFetch, STAFF_SESSION } from "./staff-http";
import { WorkspaceRequestError, WorkspaceStore } from "./workspace-store";
import type { LoanData } from "./types";

const data = (): LoanData => ({
  version: 1,
  contacts: [
    {
      id: "contact-1",
      name: "Rahul",
      phone: "+919000000101",
      city: "Delhi",
      language: "Hindi",
      group: "Home",
      consent: "Opted in",
      owner: "Old text",
    },
  ],
  applications: [
    {
      id: "lead-1",
      contactId: "contact-1",
      product: "Home loan",
      amount: 100,
      stage: "Interested",
      lender: "",
      documents: [],
    },
  ],
  campaigns: [],
  agents: [],
  templates: [],
  documents: [],
  funnels: [],
  tasks: [
    {
      id: "task-1",
      contactId: "contact-1",
      applicationId: "lead-1",
      title: "Follow up",
      kind: "Follow-up",
      due: "2026-09-28",
      completed: false,
    },
  ],
  messages: [],
});
afterEach(() => vi.unstubAllGlobals());

describe("staff browser transport", () => {
  it("sends only a trimmed display name to the self-profile endpoint", async () => {
    const user = {
      principalId: "owner",
      displayName: "Akash Rana",
      email: "akash@example.com",
      role: "OWNER",
      status: "ACTIVE",
    };
    const fetch = vi.fn().mockResolvedValue(Response.json({ user }));
    vi.stubGlobal("fetch", fetch);
    expect(await updateStaffProfile("  Akash Rana  ")).toEqual(user);
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/loan-auth/profile",
      expect.objectContaining({
        method: "PATCH",
        credentials: "same-origin",
        body: JSON.stringify({ displayName: "Akash Rana" }),
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
      }),
    );
  });
  it.each([" ", "x".repeat(161), "Akash\u202eRana", "Akash\nRana"])(
    "rejects invalid profile name before sending a request",
    async (name) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(updateStaffProfile(name)).rejects.toThrow(
        "without control characters",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("uses same-origin session cookies and CSRF for writes without leaking any bearer", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await loanFetch(STAFF_SESSION, "/api/v1/loan-team/invitations", {
      method: "POST",
      headers: {
        Authorization: "Bearer stale-secret",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Durbash-CSRF": "1" },
      }),
    );
    expect(JSON.stringify(fetch.mock.calls)).not.toContain(STAFF_SESSION);
    expect(JSON.stringify(fetch.mock.calls)).not.toContain("stale-secret");
  });
  it("keeps legacy access tokens separate from cookie authentication", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await loanFetch("legacy-key", "/api/v1/loan-workspace");
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        credentials: "omit",
        headers: { Authorization: "Bearer legacy-key" },
      }),
    );
  });
  it("rejects cross-origin URLs for a cookie session", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", {
      location: { origin: "https://app.example.com" },
    });
    await expect(
      loanFetch(STAFF_SESSION, "https://other.example.com/api"),
    ).rejects.toThrow("same-origin");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("drops customer records immediately when a staff session expires", async () => {
    const store = new WorkspaceStore({
      load: async () => ({ revision: 1, data: data() }),
      save: async () => {
        throw new WorkspaceRequestError(401, "Expired");
      },
    });
    await store.connect(STAFF_SESSION);
    store.expireSession(new WorkspaceRequestError(401, "Expired"));
    expect(store.getSnapshot()).toMatchObject({
      data: null,
      messageSummaries: [],
      dirty: false,
      phase: "unauthorized",
    });
  });
  it("remounts conversation caches when assignment scope loses a lead", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ revision: 1, data: data() })
      .mockResolvedValueOnce({
        revision: 2,
        data: { ...data(), applications: [] },
      });
    const store = new WorkspaceStore({ load, save: vi.fn() });
    await store.connect(STAFF_SESSION);
    const old = store.getSnapshot().loadId;
    await store.refreshMetadata();
    expect(store.getSnapshot().loadId).toBe(old + 1);
  });
  it("clears reassigned records even with an unconfirmed draft and fences the late write", async () => {
    const original = data();
    const changed = structuredClone(original);
    changed.applications[0]!.amount = 999;
    let finish!: (value: { revision: number; data: LoanData }) => void;
    const save = new Promise<{ revision: number; data: LoanData }>(
      (resolve) => {
        finish = resolve;
      },
    );
    const load = vi
      .fn()
      .mockResolvedValueOnce({ revision: 1, data: original })
      .mockResolvedValueOnce({
        revision: 2,
        data: { ...data(), contacts: [], applications: [], tasks: [] },
      });
    const store = new WorkspaceStore({ load, save: () => save });
    await store.connect(STAFF_SESSION);
    store.update(changed);
    expect(store.getSnapshot().dirty).toBe(true);
    await store.refreshMetadata();
    expect(store.getSnapshot()).toMatchObject({
      dirty: false,
      phase: "ready",
      data: { contacts: [], applications: [] },
    });
    finish({ revision: 3, data: changed });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().data?.contacts).toHaveLength(0);
  });
});

describe("advisor targeted edits", () => {
  it("maps contact details, one lead and task completion to a targeted patch", () => {
    const before = data();
    const after = structuredClone(before);
    after.contacts[0]!.city = "Pune";
    after.applications[0]!.amount = 200;
    after.tasks[0]!.completed = true;
    expect(advisorPatch(before, after)).toEqual({
      leadId: "lead-1",
      contact: { city: "Pune" },
      application: { amount: 200 },
      tasks: [{ id: "task-1", completed: true }],
    });
  });
  it.each(["phone", "consent", "owner", "group"])(
    "rejects advisor changes to protected customer %s",
    (key) => {
      const before = data();
      const after = structuredClone(before);
      Object.assign(after.contacts[0]!, { [key]: "changed" });
      expect(() => advisorPatch(before, after)).toThrow(`change ${key}`);
    },
  );
  it("rejects unrelated configuration, deletion and cross-lead edits without silently dropping them", () => {
    const before = data();
    const after = structuredClone(before);
    after.contacts = [];
    expect(() => advisorPatch(before, after)).toThrow("create or remove");
    const config = structuredClone(before);
    config.templates.push({
      id: "template",
      name: "x",
      body: "text",
      language: "Hindi",
      status: "Approved",
      category: "Utility",
    });
    expect(() => advisorPatch(before, config)).toThrow(
      "workspace configuration",
    );
    const multiple = structuredClone(before);
    multiple.applications.push({ ...multiple.applications[0]!, id: "lead-2" });
    const edited = structuredClone(multiple);
    edited.applications.forEach((item) => {
      item.amount = 300;
    });
    expect(() => advisorPatch(multiple, edited)).toThrow("one lead");
  });
  it("never sends an advisor filtered snapshot to the replace-all endpoint", async () => {
    const original = data();
    const next = structuredClone(original);
    next.applications[0]!.amount = 200;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ revision: 7, data: original, messageSummaries: [] }),
      )
      .mockResolvedValueOnce(
        Response.json({ revision: 8, data: next, messageSummaries: [] }),
      );
    vi.stubGlobal("fetch", fetch);
    const transport = staffWorkspaceTransport(() => "ADVISOR");
    await transport.load(STAFF_SESSION);
    await transport.save(STAFF_SESSION, { revision: 7, data: next });
    expect(fetch.mock.calls[1]?.[0]).toBe("/api/v1/loan-staff/leads/lead-1");
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({
        application: { amount: 200 },
        expectedRevision: 7,
      }),
    });
  });
});
