import { describe, expect, it } from "vitest";
import { buildDashboardModel } from "./dashboard-model";
import {
  applicationStages,
  type Campaign,
  type Contact,
  type LoanApplication,
  type LoanData,
  type WorkTask,
} from "./types";

const now = Date.parse("2026-09-27T20:00:00Z"); // September 28, 01:30 in India.
const contact = (id = "contact-a"): Contact => ({
  id,
  name: id,
  phone: "+919000001111",
  city: "Pune",
  language: "Hindi",
  group: "Customers",
  consent: "Opted in",
  owner: "Advisor",
});
const application = (
  id = "lead-a",
  values: Partial<LoanApplication> = {},
): LoanApplication => ({
  id,
  contactId: "contact-a",
  product: "Home loan",
  amount: 3_000_000,
  stage: "Interested",
  lender: "Not assigned",
  documents: [],
  ...values,
});
const campaign = (
  id = "campaign-a",
  applicationIds = ["lead-a"],
  values: Partial<Campaign> = {},
): Campaign => ({
  id,
  name: id,
  product: "Home loan",
  objective: "Generate leads",
  status: "Active",
  agentId: "agent-a",
  owner: "Advisor",
  audience: "Customers",
  leads: applicationIds.map((applicationId) => ({
    contactId: "contact-a",
    applicationId,
    delivery: "Pending",
    replied: false,
  })),
  documentIds: [],
  funnelId: "funnel-a",
  templateId: "template-a",
  schedule: "",
  createdAt: "2026-09-25T06:00:00Z",
  ...values,
});
const task = (
  id: string,
  due = "2026-09-28",
  values: Partial<WorkTask> = {},
): WorkTask => ({
  id,
  contactId: "contact-a",
  applicationId: "lead-a",
  title: id,
  kind: "Follow-up",
  due,
  completed: false,
  ...values,
});
const fixture = (values: Partial<LoanData> = {}): LoanData => ({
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
  ...values,
});
const ids = (records: { id: string }[]) => records.map(({ id }) => id);

describe("dashboard workspace analytics", () => {
  it("shows honest zero values for an empty workspace", () => {
    const result = buildDashboardModel(fixture(), "", now);
    expect(result).toEqual({
      campaigns: [],
      applications: [],
      openApplications: [],
      closedApplications: [],
      pipelineValue: 0,
      disbursedApplications: [],
      disbursedRequestedValue: 0,
      stages: applicationStages.map((stage) => ({
        stage,
        count: 0,
        amount: 0,
      })),
      products: [],
      tasks: [],
      openTasks: [],
      overdueTasks: [],
      todayTasks: [],
      undatedTasks: [],
      documentGaps: [],
      missingDocumentCount: 0,
      pendingVerificationCount: 0,
      campaignRows: [],
    });
  });

  it("scopes every metric by exact campaign lead and contact, deduplicating memberships and ignoring orphans", () => {
    const leadA = application("lead-a", {
      documents: [{ name: "Income evidence", received: false }],
    });
    const leadB = application("lead-b", { amount: 1_000_000 });
    const leadOtherContact = application("lead-other", {
      contactId: "contact-b",
      amount: 7_000_000,
    });
    const firstCampaign = campaign("campaign-a", [
      "lead-a",
      "lead-a",
      "missing-lead",
      "lead-other", // Same ID exists, but the campaign contact does not match.
    ]);
    firstCampaign.leads.push({
      contactId: "contact-a", // Legacy membership must not capture every lead for this contact.
      delivery: "Read",
      replied: true,
    });
    const data = fixture({
      contacts: [contact(), contact("contact-b")],
      applications: [leadA, leadB, leadOtherContact, leadA],
      campaigns: [firstCampaign, campaign("campaign-b", ["lead-b"])],
      tasks: [
        task("for-a"),
        task("for-b", "2026-09-27", { applicationId: "lead-b" }),
        task("mismatch", "2026-09-28", { contactId: "contact-b" }),
        task("missing", "2026-09-28", { applicationId: "missing-lead" }),
      ],
    });
    const result = buildDashboardModel(data, "campaign-a", now);
    expect(ids(result.campaigns)).toEqual(["campaign-a"]);
    expect(ids(result.applications)).toEqual(["lead-a"]);
    expect(result.pipelineValue).toBe(3_000_000);
    expect(result.stages.find(({ stage }) => stage === "Interested")).toEqual({
      stage: "Interested",
      count: 1,
      amount: 3_000_000,
    });
    expect(result.products).toEqual([
      { product: "Home loan", count: 1, amount: 3_000_000 },
    ]);
    expect(ids(result.tasks)).toEqual(["for-a"]);
    expect(ids(result.todayTasks)).toEqual(["for-a"]);
    expect(result.overdueTasks).toEqual([]);
    expect(result.missingDocumentCount).toBe(1);
    expect(result.documentGaps[0]?.application.id).toBe("lead-a");
    expect(result.campaignRows).toMatchObject([
      {
        openCount: 1,
        closedCount: 0,
        disbursedCount: 0,
        requestedValue: 3_000_000,
      },
    ]);
    const all = buildDashboardModel(data, "", now);
    expect(ids(all.applications)).toEqual(["lead-a", "lead-b", "lead-other"]);
    expect(ids(all.tasks)).toEqual(["for-a", "for-b"]);
    expect(buildDashboardModel(data, "unknown-campaign", now)).toEqual(
      buildDashboardModel(fixture(), "", now),
    );
  });

  it("counts disbursal only on closed leads and labels its value as requested loan amounts", () => {
    const closure: LoanApplication["closure"] = {
      outcome: "Disbursed",
      reason: "Confirmed",
      closedAt: "2026-09-25T00:00:00Z",
      previousStage: "Approved",
    };
    const leads = [
      application("approved", { stage: "Approved", amount: 2_000_000 }),
      application("stale-closure", {
        stage: "Interested",
        amount: 100,
        closure,
      }),
      application("disbursed", { stage: "Disbursed", amount: 900_000 }),
      application("closed-disbursed", {
        stage: "Closed",
        amount: 800_000,
        closure,
      }),
      application("declined", {
        stage: "Closed",
        amount: 700_000,
        closure: { ...closure, outcome: "Declined" },
      }),
      application("legacy-closed", { stage: "Closed", amount: 600_000 }),
    ];
    const result = buildDashboardModel(
      fixture({
        applications: leads,
        campaigns: [campaign("campaign-a", ids(leads))],
      }),
      "",
      now,
    );
    expect(ids(result.openApplications)).toEqual(["approved", "stale-closure"]);
    expect(result.closedApplications).toHaveLength(4);
    expect(ids(result.disbursedApplications)).toEqual([
      "disbursed",
      "closed-disbursed",
    ]);
    expect(result.pipelineValue).toBe(2_000_100);
    expect(result.disbursedRequestedValue).toBe(1_700_000);
    expect(result.products).toEqual([
      { product: "Home loan", count: 2, amount: 2_000_100 },
    ]);
    expect(result.campaignRows).toMatchObject([
      {
        openCount: 2,
        closedCount: 4,
        disbursedCount: 2,
        requestedValue: 2_000_100,
      },
    ]);
  });

  it("flags elapsed timestamp deadlines while allowing date-only tasks all of their India calendar day", () => {
    const result = buildDashboardModel(
      fixture({
        contacts: [contact()],
        applications: [application()],
        tasks: [
          task("future", "2026-09-29"),
          task("invalid", "not-a-date"),
          task("blank", ""),
          task("impossible", "2026-02-30"),
          task("impossible-timestamp", "2026-02-30T10:00:00Z"),
          task("today-date", "2026-09-28"),
          task("today-boundary", "2026-09-27T18:30:00Z"),
          task("today-earlier", "2026-09-27T18:35:00Z"),
          task("today-local", "2026-09-28T00:10:00"),
          task("due-now", "2026-09-28T01:30:00+05:30"),
          task("today-later", "2026-09-28T01:31:00+05:30"),
          task("tomorrow-boundary", "2026-09-28T18:30:00Z"),
          task("yesterday-boundary", "2026-09-27T18:29:59Z"),
          task("yesterday-date", "2026-09-27"),
          task("completed", "2026-09-27", { completed: true }),
        ],
      }),
      "",
      now,
    );
    expect(ids(result.overdueTasks)).toEqual([
      "yesterday-date",
      "yesterday-boundary",
      "today-boundary",
      "today-earlier",
      "today-local",
    ]);
    expect(ids(result.todayTasks)).toEqual([
      "today-date",
      "due-now",
      "today-later",
    ]);
    expect(
      result.todayTasks.some((item) => result.overdueTasks.includes(item)),
    ).toBe(false);
    expect(ids(result.undatedTasks)).toEqual([
      "blank",
      "impossible",
      "impossible-timestamp",
      "invalid",
    ]);
    expect(ids(result.openTasks)).toEqual([
      "yesterday-date",
      "yesterday-boundary",
      "today-boundary",
      "today-date",
      "today-earlier",
      "today-local",
      "due-now",
      "today-later",
      "future",
      "tomorrow-boundary",
      ...ids(result.undatedTasks),
    ]);
    expect(result.tasks).toHaveLength(15);
    const midnightFixture = fixture({
      contacts: [contact()],
      applications: [application()],
      tasks: [
        task("september-27", "2026-09-27"),
        task("september-28", "2026-09-28"),
        task("midnight", "2026-09-27T18:30:00Z"),
      ],
    });
    const beforeIndiaMidnight = buildDashboardModel(
      midnightFixture,
      "",
      Date.parse("2026-09-27T18:29:59Z"),
    );
    expect(ids(beforeIndiaMidnight.todayTasks)).toEqual(["september-27"]);
    expect(beforeIndiaMidnight.overdueTasks).toEqual([]);
    const atIndiaMidnight = buildDashboardModel(
      midnightFixture,
      "",
      Date.parse("2026-09-27T18:30:00Z"),
    );
    expect(ids(atIndiaMidnight.todayTasks)).toEqual([
      "midnight",
      "september-28",
    ]);
    expect(ids(atIndiaMidnight.overdueTasks)).toEqual(["september-27"]);
    const afterIndiaMidnight = buildDashboardModel(
      midnightFixture,
      "",
      Date.parse("2026-09-27T18:30:00.001Z"),
    );
    expect(ids(afterIndiaMidnight.todayTasks)).toEqual(["september-28"]);
    expect(ids(afterIndiaMidnight.overdueTasks)).toEqual([
      "september-27",
      "midnight",
    ]);
  });

  it("separates missing documents from received documents awaiting verification and excludes unactionable records", () => {
    const documents = [
      { name: "Missing", received: false },
      {
        name: "Missing despite stale verification",
        received: false,
        verified: true,
      },
      { name: "Received", received: true },
      { name: "Unverified", received: true, verified: false },
      { name: "Complete", received: true, verified: true },
    ];
    const result = buildDashboardModel(
      fixture({
        contacts: [contact()],
        applications: [
          application("lead-a", { documents }),
          application("closed", { stage: "Closed", documents }),
          application("orphan", { contactId: "missing-contact", documents }),
          application("complete", {
            documents: [{ name: "Complete", received: true, verified: true }],
          }),
        ],
        tasks: [
          task("valid"),
          task("orphan", "2026-09-28", {
            applicationId: "orphan",
            contactId: "missing-contact",
          }),
        ],
      }),
      "",
      now,
    );
    expect(result.documentGaps).toHaveLength(1);
    expect(result.documentGaps[0]).toMatchObject({
      application: { id: "lead-a" },
      contact: { id: "contact-a" },
      missing: 2,
      unverified: 2,
    });
    expect(result.missingDocumentCount).toBe(2);
    expect(result.pendingVerificationCount).toBe(2);
    expect(ids(result.openTasks)).toEqual(["valid"]);
  });

  it("sorts campaigns by operational status then newest creation date with stable ties", () => {
    const result = buildDashboardModel(
      fixture({
        campaigns: [
          campaign("completed", [], { status: "Completed" }),
          campaign("paused", [], { status: "Paused" }),
          campaign("draft", [], { status: "Draft" }),
          campaign("scheduled", [], { status: "Scheduled" }),
          campaign("active-b"),
          campaign("active-a"),
          campaign("active-new", [], { createdAt: "2026-09-26T06:00:00Z" }),
          campaign("active-undated", [], { createdAt: "invalid" }),
        ],
      }),
      "",
      now,
    );
    expect(result.campaignRows.map(({ campaign: item }) => item.id)).toEqual([
      "active-new",
      "active-a",
      "active-b",
      "active-undated",
      "scheduled",
      "paused",
      "draft",
      "completed",
    ]);
  });

  it("ignores invalid money values without mutating input data or inferring activity from cached messages", () => {
    const data = fixture({
      contacts: [contact()],
      applications: [
        application("lead-a", { amount: 12 }),
        application("nan", { amount: NaN }),
        application("infinity", { amount: Infinity }),
        application("negative", { amount: -100 }),
      ],
      campaigns: [campaign()],
      tasks: [task("later", "2026-09-29"), task("first", "2026-09-28")],
    });
    const snapshot = structuredClone(data);
    const result = buildDashboardModel(data, "", now);
    expect(result.pipelineValue).toBe(12);
    expect(result.products[0]?.amount).toBe(12);
    expect(
      result.stages.find(({ stage }) => stage === "Interested")?.amount,
    ).toBe(12);
    expect(data).toEqual(snapshot);
    data.messages.push({
      id: "cached-message",
      contactId: "contact-a",
      text: "Hello",
      direction: "inbound",
      sender: "Customer",
      at: new Date(now).toISOString(),
    });
    expect(buildDashboardModel(data, "", now)).toEqual(result);
  });
});
