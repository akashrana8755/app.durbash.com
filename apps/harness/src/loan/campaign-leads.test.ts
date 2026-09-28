import { describe, expect, it } from "vitest";
import { createLead, initialCampaignStage } from "./campaign-leads";
import type { Campaign, LoanData } from "./types";

const now = "2026-09-22T10:00:00.000Z";
const campaign = (id = "campaign-1"): Campaign => ({
  id,
  name: "Home enquiries",
  product: "Home loan",
  objective: "Generate leads",
  status: "Draft",
  agentId: "agent-1",
  owner: "Advisor",
  audience: "Customers",
  leads: [],
  documentIds: [],
  funnelId: "funnel-1",
  templateId: "template-1",
  schedule: "",
  createdAt: now,
});
const fixture = (): LoanData => ({
  version: 1,
  contacts: [
    {
      id: "customer-1",
      name: "Asha",
      phone: "+919000001111",
      city: "Pune",
      language: "Hindi",
      group: "Customers",
      owner: "Advisor",
      consent: "Unknown",
    },
  ],
  applications: [],
  campaigns: [campaign()],
  funnels: [
    {
      id: "funnel-1",
      name: "Home journey",
      product: "Home loan",
      stages: ["Interested", "Documents pending", "Disbursed", "Closed"],
    },
  ],
  agents: [],
  templates: [],
  documents: [],
  tasks: [],
  messages: [],
});
const values = {
  id: "lead-1",
  contactId: "customer-1",
  amount: 0,
  lender: "",
  now,
};

describe("campaign leads", () => {
  it("creates a lead with its campaign product and first active funnel stage, leaving consent and messages unchanged", () => {
    const data = fixture();
    const snapshot = structuredClone(data);
    const result = createLead(data, "campaign-1", {
      ...values,
      details: { purpose: "First home", monthlyIncome: 80000 },
    });
    expect(result.applications).toEqual([
      {
        id: "lead-1",
        contactId: "customer-1",
        product: "Home loan",
        amount: 0,
        stage: "Interested",
        stageEnteredAt: now,
        lender: "Not assigned",
        documents: [],
        details: { purpose: "First home", monthlyIncome: 80000 },
      },
    ]);
    expect(result.campaigns[0]!.leads).toEqual([
      {
        contactId: "customer-1",
        applicationId: "lead-1",
        delivery: "Pending",
        replied: false,
      },
    ]);
    expect(result.contacts).toBe(data.contacts);
    expect(result.messages).toBe(data.messages);
    expect(result.tasks).toBe(data.tasks);
    expect(data).toEqual(snapshot);
  });

  it("keeps leads independent when the same customer joins another campaign for the same product", () => {
    const data = fixture();
    data.campaigns.push(campaign("campaign-2"));
    const first = createLead(data, "campaign-1", {
      ...values,
      amount: 4000000,
      lender: "First lender",
      details: { notes: "First campaign notes" },
    });
    first.applications[0]!.stage = "Closed";
    first.applications[0]!.documents.push({ name: "Income", received: true });
    const result = createLead(first, "campaign-2", {
      ...values,
      id: "lead-2",
    });
    expect(result.applications).toHaveLength(2);
    expect(result.applications[0]).toMatchObject({
      id: "lead-2",
      amount: 0,
      lender: "Not assigned",
      stage: "Interested",
      documents: [],
    });
    expect(result.applications[0]!.details).toBeUndefined();
    expect(result.applications[1]).toBe(first.applications[0]);
    expect(
      result.campaigns.map((item) => item.leads[0]!.applicationId),
    ).toEqual(["lead-1", "lead-2"]);
  });

  it("allows an imported customer and stores no existing customer's loan details on the new lead", () => {
    const data = fixture();
    data.contacts.push({
      ...data.contacts[0]!,
      id: "imported",
      name: "Ravi",
      consent: "Opted in",
    });
    const result = createLead(data, "campaign-1", {
      ...values,
      contactId: "imported",
      amount: 1500000,
      lender: "  Selected lender  ",
    });
    expect(result.applications[0]).toMatchObject({
      contactId: "imported",
      amount: 1500000,
      lender: "Selected lender",
    });
    expect(result.campaigns[0]!.leads[0]!.contactId).toBe("imported");
  });

  it("blocks duplicate membership, including legacy campaign rows without a lead record", () => {
    const data = fixture();
    const added = createLead(data, "campaign-1", values);
    expect(() =>
      createLead(added, "campaign-1", { ...values, id: "lead-2" }),
    ).toThrow("already has a lead");
    data.campaigns[0]!.leads.push({
      contactId: "customer-1",
      delivery: "Read",
      replied: true,
    });
    expect(() => createLead(data, "campaign-1", values)).toThrow(
      "already has a lead",
    );
  });

  it("requires an existing campaign and customer and refuses completed campaigns", () => {
    const data = fixture();
    expect(() => createLead(data, "missing", values)).toThrow(
      "Select a campaign",
    );
    expect(() =>
      createLead(data, "campaign-1", { ...values, contactId: "missing" }),
    ).toThrow("Select a customer");
    data.campaigns[0]!.status = "Completed";
    expect(() => createLead(data, "campaign-1", values)).toThrow(
      "open campaign",
    );
    expect(data.applications).toEqual([]);
  });

  it.each([NaN, Infinity, -1])(
    "rejects invalid requested amounts: %s",
    (amount) => {
      expect(() =>
        createLead(fixture(), "campaign-1", { ...values, amount }),
      ).toThrow("valid requested amount");
    },
  );

  it("rejects duplicate lead IDs and invalid dates", () => {
    const data = fixture();
    data.campaigns.push(campaign("campaign-2"));
    const added = createLead(data, "campaign-1", values);
    expect(() => createLead(added, "campaign-2", values)).toThrow(
      "lead already exists",
    );
    expect(() =>
      createLead(data, "campaign-1", { ...values, now: "invalid" }),
    ).toThrow("valid creation date");
  });

  it("requires a matching funnel with an active stage and skips terminal stages", () => {
    const data = fixture();
    data.funnels[0]!.stages = ["Closed", "Disbursed", "Approved"];
    expect(initialCampaignStage(data, data.campaigns[0]!)).toBe("Approved");
    data.funnels[0]!.stages = ["Closed", "Disbursed"];
    expect(() => createLead(data, "campaign-1", values)).toThrow(
      "active funnel stage",
    );
    data.funnels[0]!.product = "Business loan";
    expect(() => createLead(data, "campaign-1", values)).toThrow(
      "matching sales funnel",
    );
    data.funnels = [];
    expect(() => createLead(data, "campaign-1", values)).toThrow(
      "matching sales funnel",
    );
    expect(data.applications).toEqual([]);
  });
});
