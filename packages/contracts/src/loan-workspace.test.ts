import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
  createEmptyLoanWorkspaceData,
  LoanWorkspaceDataSchema,
  LoanMessageSchema,
  LoanMessageSummarySchema,
  LoanMessagesQuerySchema,
  SaveLoanWorkspaceRequestSchema,
  validateLoanWorkspaceReferences,
  type LoanWorkspaceData,
} from "./loan-workspace.js";

const at = "2026-09-20T12:00:00.000Z";
function fixture(): LoanWorkspaceData {
  return {
    version: 1,
    contacts: [
      {
        id: "c1",
        name: "Customer",
        phone: "+919999999999",
        city: "Mumbai",
        language: "English",
        group: "Home enquiries",
        consent: "Opted in",
        owner: "Advisor",
        email: "customer@example.com",
      },
    ],
    applications: [
      {
        id: "a1",
        contactId: "c1",
        product: "Home loan",
        amount: 5_000_000,
        stage: "Documents pending",
        stageEnteredAt: at,
        lender: "",
        documents: [{ name: "Income", received: true, verified: true }],
        details: {
          monthlyIncome: 100_000,
          notes: "Customer requested a callback",
          propertyValue: 7_000_000,
        },
      },
    ],
    agents: [
      {
        id: "agent1",
        name: "Assistant",
        role: "Enquiries",
        initials: "AS",
        active: true,
        languages: ["English"],
        handoff: "Ask an advisor",
        configuration: {
          fileName: "agent.json",
          importedAt: at,
          revision: 1,
          document: {
            id: "graph1",
            title: "Loan assistant",
            ai_name: "Assistant",
            type: "voice",
            lang: "en",
            version: 1,
            metadata: { custom: ["keep this", 42, null, { nested: true }] },
            advanced_settings: {
              advanced_prompt: "Help with the application",
              temperature: 0.2,
            },
            flow: {
              id: "flow1",
              version: 1,
              variables: [{ name: "customer" }],
              functions: [],
              nodes: [
                {
                  id: "n1",
                  type: "segment",
                  position: { x: 10, y: 20 },
                  data: {
                    step: 0,
                    type: "start",
                    segment_type: "speak_action",
                    title: "Greeting",
                    prompt: "Hello",
                    outcomes: ["done"],
                  },
                },
                {
                  id: "n2",
                  type: "end",
                  data: {
                    step: 1,
                    type: "end",
                    segment_type: "end",
                    title: "Done",
                    prompt: "Goodbye",
                    outcomes: [],
                  },
                },
              ],
              edges: [
                {
                  id: "e1",
                  source: "n1",
                  target: "n2",
                  sourceHandle: "done",
                  custom: true,
                },
              ],
            },
          },
        },
      },
    ],
    templates: [
      {
        id: "t1",
        name: "Reminder",
        language: "English",
        category: "Utility",
        status: "Approved",
        body: "Your documents are pending",
      },
    ],
    documents: [
      {
        id: "d1",
        name: "Checklist.pdf",
        product: "Home loan",
        purpose: "Customer handout",
        size: "5 KB",
        updatedAt: at,
      },
    ],
    funnels: [
      {
        id: "f1",
        name: "Home journey",
        product: "Home loan",
        stages: ["Documents pending"],
        followUps: {
          "Documents pending": {
            enabled: true,
            steps: [
              {
                id: "s1",
                templateId: "t1",
                language: "English",
                delay: 24,
                unit: "hours",
              },
            ],
            sendingWindow: {
              start: "09:00",
              end: "18:00",
              days: [1, 2, 3, 4, 5],
            },
            afterLast: { action: "task", delay: 24, unit: "hours" },
          },
        },
      },
    ],
    campaigns: [
      {
        id: "campaign1",
        name: "Home campaign",
        product: "Home loan",
        objective: "Follow up",
        status: "Draft",
        agentId: "agent1",
        owner: "Advisor",
        audience: "Home enquiries",
        leads: [
          {
            contactId: "c1",
            applicationId: "a1",
            delivery: "Pending",
            replied: false,
          },
        ],
        documentIds: ["d1"],
        funnelId: "f1",
        templateId: "t1",
        schedule: "",
        createdAt: at,
      },
    ],
    tasks: [
      {
        id: "task1",
        contactId: "c1",
        applicationId: "a1",
        title: "Call customer",
        kind: "Follow-up",
        due: at,
        completed: false,
      },
    ],
    messages: [
      {
        id: "m1",
        contactId: "c1",
        text: "Hello",
        direction: "outbound",
        sender: "Advisor",
        at,
        templateId: "t1",
      },
    ],
  };
}

describe("loan workspace contracts", () => {
  it("accepts an optional advisor stage and rejects terminal or unrelated stages", () => {
    const data = fixture();
    const funnel = data.funnels[0]!;
    expect(Value.Check(LoanWorkspaceDataSchema, data)).toBe(true);
    funnel.readyForAdvisorStage = "Documents pending";
    expect(Value.Check(LoanWorkspaceDataSchema, data)).toBe(true);
    expect(validateLoanWorkspaceReferences(data)).toBeUndefined();
    funnel.readyForAdvisorStage = "Under review";
    expect(validateLoanWorkspaceReferences(data)).toMatch(/open stage/);
    for (const terminal of ["Closed", "Disbursed"] as const) {
      funnel.stages.push(terminal);
      funnel.readyForAdvisorStage = terminal;
      expect(validateLoanWorkspaceReferences(data)).toMatch(/open stage/);
    }
    delete funnel.readyForAdvisorStage;
    expect(validateLoanWorkspaceReferences(data)).toBeUndefined();
  });

  it("accepts empty workspaces and complete UI data including extension metadata", () => {
    const data = fixture();
    expect(
      Value.Check(LoanWorkspaceDataSchema, createEmptyLoanWorkspaceData()),
    ).toBe(true);
    expect(Value.Check(LoanWorkspaceDataSchema, data)).toBe(true);
    expect(validateLoanWorkspaceReferences(data)).toBeUndefined();
    expect(
      Value.Check(SaveLoanWorkspaceRequestSchema, {
        expectedRevision: 0,
        data,
      }),
    ).toBe(true);
  });

  it("rejects tenant selectors, unknown fields, negative revisions and unbounded strings", () => {
    const data = fixture();
    expect(
      Value.Check(SaveLoanWorkspaceRequestSchema, {
        expectedRevision: -1,
        data,
      }),
    ).toBe(false);
    expect(
      Value.Check(SaveLoanWorkspaceRequestSchema, {
        expectedRevision: 0,
        data,
        workspaceId: "caller-selected",
      }),
    ).toBe(false);
    expect(
      Value.Check(LoanWorkspaceDataSchema, {
        ...data,
        contacts: [{ ...data.contacts[0], tenantId: "other" }],
      }),
    ).toBe(false);
    data.contacts[0]!.name = "a".repeat(501);
    expect(Value.Check(LoanWorkspaceDataSchema, data)).toBe(false);
  });

  it("rejects duplicate records and dangling references", () => {
    const data = fixture();
    data.contacts.push({ ...data.contacts[0]! });
    expect(validateLoanWorkspaceReferences(data)).toContain("unique");
    data.contacts = [];
    expect(validateLoanWorkspaceReferences(data)).toContain("missing customer");
  });

  it("accepts date-only document metadata and unfinished disabled follow-ups", () => {
    const data = fixture();
    data.documents[0]!.updatedAt = "2026-09-20";
    const sequence = data.funnels[0]!.followUps!["Documents pending"]!;
    sequence.enabled = false;
    sequence.steps[0]!.templateId = "";
    expect(Value.Check(LoanWorkspaceDataSchema, data)).toBe(true);
    expect(validateLoanWorkspaceReferences(data)).toBeUndefined();
    sequence.enabled = true;
    expect(validateLoanWorkspaceReferences(data)).toContain("template");
    sequence.steps = [];
    expect(validateLoanWorkspaceReferences(data)).toContain(
      "at least one message",
    );
    sequence.enabled = false;
    expect(validateLoanWorkspaceReferences(data)).toBeUndefined();
  });

  it("rejects a campaign or task linked to another customer's application", () => {
    const data = fixture();
    data.contacts.push({ ...data.contacts[0]!, id: "c2" });
    data.campaigns[0]!.leads[0]!.contactId = "c2";
    expect(validateLoanWorkspaceReferences(data)).toContain(
      "matching loan application",
    );
    data.campaigns[0]!.leads[0]!.contactId = "c1";
    data.tasks[0]!.contactId = "c2";
    expect(validateLoanWorkspaceReferences(data)).toContain(
      "customer's application",
    );
  });

  it("requires matching product references and follow-up templates", () => {
    const data = fixture();
    data.funnels[0]!.product = "Business loan";
    expect(validateLoanWorkspaceReferences(data)).toContain(
      "funnel for its loan product",
    );
    data.funnels[0]!.product = "Home loan";
    data.funnels[0]!.followUps!["Documents pending"]!.steps[0]!.templateId =
      "missing";
    expect(validateLoanWorkspaceReferences(data)).toContain(
      "template in its selected language",
    );
  });

  it("preserves arbitrary agent JSON metadata while rejecting broken or oversized graphs", () => {
    const data = fixture();
    const document = data.agents[0]!.configuration!.document;
    const before = JSON.stringify(document);
    expect(validateLoanWorkspaceReferences(data)).toBeUndefined();
    expect(JSON.stringify(document)).toBe(before);
    document.flow.edges[0]!.target = "missing";
    expect(validateLoanWorkspaceReferences(data)).toContain("existing nodes");
    document.flow.edges[0]!.target = "n2";
    document["extra"] = "न".repeat(90_000);
    expect(validateLoanWorkspaceReferences(data)).toContain("256 KB");
    document["extra"] = { unsafe: Infinity };
    expect(validateLoanWorkspaceReferences(data)).toContain(
      "finite JSON numbers",
    );
  });
});

describe("incremental loan message contracts", () => {
  const message = {
    id: "m1",
    contactId: "c1",
    text: "Hello",
    direction: "outbound",
    sender: "Advisor",
    at: "2026-09-22T10:00:00.000Z",
  };
  it("requires an individually identified message and refuses extra tenant selectors", () => {
    expect(Value.Check(LoanMessageSchema, message)).toBe(true);
    expect(
      Value.Check(LoanMessageSchema, { ...message, workspaceId: "other" }),
    ).toBe(false);
    expect(Value.Check(LoanMessageSchema, { ...message, text: " " })).toBe(
      false,
    );
  });
  it("bounds page sizes and summary payloads independently of transcript size", () => {
    expect(
      Value.Check(LoanMessagesQuerySchema, { contactId: "c1", limit: "100" }),
    ).toBe(true);
    expect(
      Value.Check(LoanMessagesQuerySchema, { contactId: "c1", limit: "101" }),
    ).toBe(false);
    const summary = {
      contactId: "c1",
      humanTakeover: false,
      recentOutboundAt: [],
      latestMessage: message,
    };
    expect(Value.Check(LoanMessageSummarySchema, summary)).toBe(true);
    expect(
      Value.Check(LoanMessageSummarySchema, {
        ...summary,
        latestMessage: { ...message, text: "x".repeat(513) },
      }),
    ).toBe(false);
    expect(
      Value.Check(LoanMessageSummarySchema, {
        ...summary,
        recentOutboundAt: [message.at, message.at, message.at],
      }),
    ).toBe(false);
  });
});
