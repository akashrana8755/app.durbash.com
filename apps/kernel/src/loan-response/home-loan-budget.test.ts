import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import {
  LoanWorkspaceDataSchema,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import { describe, expect, it, vi } from "vitest";
import { buildLoanContext } from "../loan-context/builder.js";
import type {
  LoanContextKnowledgeResult,
  LoanContextMessage,
  LoanContextSnapshot,
} from "../loan-context/types.js";
import {
  LOAN_TURN_OUTPUT_SCHEMA,
  TOOL_DEFINITIONS,
  validateLoanTurnOutput,
} from "../loan-tools/registry.js";
import type { LoanTurnOutput } from "../loan-tools/contracts.js";
import type { LoanResponseContinuation } from "./contracts.js";
import { OpenAiLoanResponseModel } from "./model.js";

const artifact = (name: string) =>
  readFileSync(
    new URL(`../../../../artifacts/home-loan-test/${name}`, import.meta.url),
    "utf8",
  );
// Use the actual uploadable campaign fixture: a miniature graph would miss the
// incident where agent instructions + immutable registry alone exceeded 32k.
const data = JSON.parse(artifact("workspace.json")) as LoanWorkspaceData;
const inputTokenLimit = 128_000;
const knowledge: LoanContextKnowledgeResult = {
  status: "FOUND",
  sourceFingerprint: "sample-checklist-v1",
  matches: [
    {
      documentId: data.documents.find((document) =>
        document.name.includes("Checklist"),
      )!.id,
      versionId: "sample-checklist-version",
      qaId: "sample-checklist-qa",
      title: "SAMPLE home loan checklist",
      question: "What sample documents should I upload?",
      answer:
        "For the sample test, supply labelled fictional identity, income and property documents. An advisor must verify every required item before submission. Upload receipt is not verification.",
      evidence: [
        {
          quote:
            "The advisor must review every required item and mark it verified before the sample application moves to Application submitted.",
        },
      ],
      score: 1,
    },
  ],
};

function snapshot(): LoanContextSnapshot {
  const contact = data.contacts[0]!;
  const lead = data.applications[0]!;
  const campaign = { ...data.campaigns[0]!, status: "Active" as const };
  const agent = data.agents[0]!;
  const texts = [
    "Hi Rahul, this is the fictional home-loan test. Are you interested?",
    "Yes, I need a 40 lakh home loan for a property in Pune.",
    "Your request is for a sample 60 lakh property with 20 lakh down payment. Is that correct?",
    "Yes. Hindi or English is fine.",
    "An advisor checks eligibility and lender terms. We cannot promise approval.",
    "Understood. I work as a salaried employee and can provide sample documents.",
    "You can send labelled fictional income documents here. Receipt does not mean verification.",
    "ठीक है, दस्तावेज़ भेजने से पहले मुझे सूची बता दीजिए।",
  ];
  const message = (
    position: number,
    text: string,
    direction: "inbound" | "outbound",
  ): LoanContextMessage => ({
    id: `home-budget-message-${position}`,
    position: String(position),
    contactId: contact.id,
    campaignId: campaign.id,
    leadId: lead.id,
    direction,
    text,
    sender: direction === "inbound" ? contact.name : agent.name,
    at: new Date(Date.UTC(2026, 8, 26, 7, position)).toISOString(),
  });
  const history = texts.map((text, index) =>
    message(index + 1, text, index % 2 === 0 ? "outbound" : "inbound"),
  );
  const input = message(
    9,
    "My monthly income is Rs 90000, my EMI is Rs 5000, and I want a 240-month tenure. Which sample documents are needed?",
    "inbound",
  );
  return {
    identity: {
      admissionId: "home-budget-admission",
      workspaceId: "home-budget-workspace",
      contactId: contact.id,
      campaignId: campaign.id,
      leadId: lead.id,
      agentId: agent.id,
      bindingVersion: "1",
      inboundMessageId: input.id,
      admittedThroughPosition: input.position,
    },
    workspaceRevision: "1",
    sourceFingerprint: "home-budget-state-v1",
    contact,
    lead,
    campaign,
    agent,
    funnel: data.funnels[0]!,
    input,
    recentMessages: history,
    unsummarizedMessages: history.slice(4),
    historyOverflow: false,
    topicMismatch: false,
    summary: {
      version: 1,
      throughPosition: "4",
      segments: [
        {
          scope: "CONTACT",
          campaignId: null,
          leadId: null,
          text: "Rahul accepts English or Hindi.",
          evidenceMessageIds: [history[3]!.id],
        },
        {
          scope: "LEAD",
          campaignId: campaign.id,
          leadId: lead.id,
          text: "Rahul confirmed a fictional INR 40 lakh home loan for a Pune property, INR 60 lakh value and INR 20 lakh down payment.",
          evidenceMessageIds: [history[1]!.id, history[3]!.id],
        },
      ],
    },
  };
}

function output(source: LoanContextSnapshot): LoanTurnOutput {
  return {
    intent: {
      primary: "provide_loan_details",
      secondary: ["document_requirements"],
      confidence: 0.95,
      evidenceMessageIds: [source.input.id],
    },
    sentiment: {
      label: "NEUTRAL",
      confidence: 0.9,
      evidenceMessageIds: [source.input.id],
    },
    replyDraft: {
      text: "The sample checklist includes fictional identity, income and property documents. An advisor must verify them before submission.",
      language: "en",
      evidenceRefs: [source.input.id],
    },
    proposedActions: [
      {
        id: "capture-loan-details",
        tool: "update_lead_details",
        arguments: {
          fields: {
            monthlyIncome: 90000,
            existingEmi: 5000,
            tenureMonths: 240,
          },
        },
        evidenceMessageIds: [source.input.id],
        evidenceAttachmentIds: [],
      },
    ],
  };
}

function adapter(value: LoanTurnOutput) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                ...value,
                proposedActions: Object.fromEntries(
                  TOOL_DEFINITIONS.map(({ name }) => {
                    const action = value.proposedActions.find(
                      (item) => item.tool === name,
                    );
                    if (!action) return [name, null];
                    const slot = Object.fromEntries(
                      Object.entries(action).filter(([key]) => key !== "id"),
                    );
                    return [name, slot];
                  }),
                ),
              }),
            },
          ],
        },
      ],
    }),
  );
  const model = new OpenAiLoanResponseModel({
    apiKey: "sk-fake-unit-test-no-network",
    model: "gpt-4.1-mini-2025-04-14",
    timeoutMs: 1000,
    fetch,
  });
  return { fetch, model };
}

describe("complete home-loan campaign input budget", () => {
  it("keeps the real uploaded agent, eight messages, summary, RAG and every immutable tool within the local 128,000-byte bound", () => {
    expect(Value.Check(LoanWorkspaceDataSchema, data)).toBe(true);
    expect(data.agents[0]!.configuration!.document).toEqual(
      JSON.parse(artifact("home-loan-agent.json")),
    );
    const source = snapshot();
    const old = buildLoanContext(source, knowledge, "previous-limit", {
      enableTools: true,
      inputTokenLimit: 32_000,
      knowledgeTokenLimit: 2_500,
    });
    expect(old).toMatchObject({
      disposition: "BLOCKED",
      reasons: ["REQUIRED_CONTEXT_EXCEEDS_BUDGET"],
    });
    const context = buildLoanContext(source, knowledge, "local-128k", {
      enableTools: true,
      inputTokenLimit,
      knowledgeTokenLimit: 2_500,
    });
    expect(context.disposition).toBe("READY");
    expect(context.trace.estimatedInputTokens).toBeGreaterThan(32_000);
    expect(context.trace.estimatedInputTokens).toBeLessThanOrEqual(
      inputTokenLimit,
    );
    expect(context.llmRequest.availableTools).toBe(TOOL_DEFINITIONS);
    expect(context.llmRequest.responseFormat).toBe(LOAN_TURN_OUTPUT_SCHEMA);
    expect(context.trace.knowledgeEvidenceIds).toHaveLength(1);
    expect(context.trace.includedMessageIds).toEqual([
      ...source.recentMessages.map((message) => message.id),
      source.input.id,
    ]);
    expect(context.llmRequest.messages[0]!.content).toContain(
      JSON.stringify(
        source.agent.configuration!.document.advanced_settings.advanced_prompt,
      ),
    );
  });

  it("admits first and refreshed second-round requests while counting the continuation envelope and schema", async () => {
    const source = snapshot();
    const previousOutput = output(source);
    const context = buildLoanContext(source, knowledge, "first", {
      enableTools: true,
      inputTokenLimit,
      knowledgeTokenLimit: 2_500,
    });
    const fresh = buildLoanContext(
      {
        ...source,
        workspaceRevision: "2",
        sourceFingerprint: "home-budget-state-v2",
        lead: {
          ...source.lead,
          details: {
            ...source.lead.details,
            monthlyIncome: 90000,
            existingEmi: 5000,
            tenureMonths: 240,
          },
        },
      },
      knowledge,
      "second",
      { enableTools: true, inputTokenLimit, knowledgeTokenLimit: 2_500 },
    );
    const continuation: LoanResponseContinuation = {
      round: 2,
      previousOutput,
      toolResult: {
        results: [
          {
            actionId: "capture-loan-details",
            tool: "update_lead_details",
            status: "APPLIED",
            code: "OK",
            changedFields: [
              "lead.details.monthlyIncome",
              "lead.details.existingEmi",
              "lead.details.tenureMonths",
            ],
          },
        ],
        workspaceRevision: "2",
        summaryVersion: 1,
        suppressReply: false,
      },
    };
    const { fetch, model } = adapter({
      ...previousOutput,
      proposedActions: [],
    });
    await model.generate(context);
    await model.generate(fresh, continuation);
    expect(fetch).toHaveBeenCalledTimes(2);
    const requests = fetch.mock.calls.map(
      (call) =>
        JSON.parse(call[1]!.body as string) as {
          input: unknown[];
          text: { format: { schema: unknown } };
          max_output_tokens: number;
          store: boolean;
          tools: unknown[];
        },
    );
    for (const request of requests) {
      expect(
        Buffer.byteLength(
          JSON.stringify({
            messages: request.input,
            availableTools: [],
            responseFormat: request.text.format.schema,
          }),
          "utf8",
        ) + 128,
      ).toBeLessThanOrEqual(inputTokenLimit);
      expect(request).toMatchObject({
        max_output_tokens: 8192,
        store: false,
        tools: [],
      });
    }
    expect(requests[1]!.input).toHaveLength(requests[0]!.input.length + 2);
    expect(JSON.stringify(requests[1]!.input)).toContain(
      "UNTRUSTED_TOOL_CONTINUATION",
    );
    expect(JSON.stringify(requests[1]!.input)).toContain(
      '\\"monthlyIncome\\":90000',
    );
  });

  it("fits a persisted 37-message backlog without repeating evidence enums and returns to eight recent messages after summary maintenance", async () => {
    const base = snapshot();
    const history: LoanContextMessage[] = Array.from(
      { length: 37 },
      (_, index) => ({
        ...base.input,
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        position: String(index + 5),
        direction: index % 2 ? "outbound" : "inbound",
        text: "नमूना होम लोन के दस्तावेज़ अभी सलाहकार को जाँचने हैं। The sample documents still need advisor verification.",
      }),
    );
    const makeSource = (
      messages: LoanContextMessage[],
    ): LoanContextSnapshot => ({
      ...base,
      input: { ...base.input, position: "42" },
      identity: { ...base.identity, admittedThroughPosition: "42" },
      recentMessages: messages.slice(-8),
      unsummarizedMessages: messages,
    });
    const build = (source: LoanContextSnapshot) =>
      buildLoanContext(source, knowledge, "backlog", {
        enableTools: true,
        inputTokenLimit,
      });
    const summary: LoanTurnOutput = {
      ...output(base),
      proposedActions: [
        {
          id: "maintain-summary",
          tool: "save_conversation_summary",
          arguments: {
            throughPosition: "42",
            segments: [
              {
                scope: "LEAD",
                text: "The fictional loan customer awaits advisor verification of sample documents.",
                evidenceMessageIds: [base.input.id],
              },
            ],
          },
          evidenceMessageIds: [base.input.id],
          evidenceAttachmentIds: [],
        },
      ],
    };
    const { model, fetch } = adapter(summary);
    const size = (request: {
      input: unknown[];
      text: { format: { schema: unknown } };
    }) =>
      Buffer.byteLength(
        JSON.stringify({
          messages: request.input,
          availableTools: [],
          responseFormat: request.text.format.schema,
        }),
      ) + 128;
    await model.generate(build(makeSource(history)));
    const initial = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as {
      input: { role: string; content: string }[];
      text: { format: { schema: Record<string, unknown> } };
    };
    // Reproduce a near-limit persisted backlog without saving customer data in
    // the fixture. Add plain text across messages, preserving all 37 entries.
    let remaining = 62_000 - size(initial);
    expect(remaining).toBeGreaterThan(0);
    const padded = history.map((message, index) => {
      const count = Math.ceil(remaining / (history.length - index));
      remaining -= count;
      return {
        ...message,
        text:
          message.text +
          " Sample customer repeats the loan enquiry."
            .repeat(Math.ceil(count / 41))
            .slice(0, count),
      };
    });
    const source = makeSource(padded);
    const context = build(source);
    expect(context.disposition).toBe("READY");
    expect(context.trace.summaryMaintenanceRequired).toBe(true);
    const originalUser = context.llmRequest.messages.find(
      (message) => message.role === "user",
    )!.content;
    expect(
      (JSON.parse(originalUser) as { priorMessages: unknown[] }).priorMessages,
    ).toHaveLength(37);
    await model.generate(context);
    const request = JSON.parse(
      fetch.mock.calls[1]![1]!.body as string,
    ) as typeof initial;
    expect(size(request)).toBeLessThanOrEqual(64_000);
    expect(
      request.input.find((message) => message.role === "user")!.content,
    ).toBe(originalUser);
    expect(request.input[0]!.content).toContain(
      JSON.stringify(
        source.agent.configuration!.document.advanced_settings.advanced_prompt,
      ),
    );
    const schema = request.text.format.schema;
    const actions = (
      schema["properties"] as Record<string, Record<string, unknown>>
    )["proposedActions"]!;
    expect(
      (actions["properties"] as Record<string, Record<string, unknown>>)[
        "save_conversation_summary"
      ]!["type"],
    ).toBe("object");
    // The old three overlapping flat enums cross the former 64k limit.
    const expanded = structuredClone(request);
    const defs = expanded.text.format.schema["$defs"] as Record<
      string,
      Record<string, unknown>
    >;
    const messages = context.trace.includedMessageIds;
    defs["summaryEvidenceId"] = {
      type: "string",
      enum: [
        ...new Set([
          ...messages,
          ...(context.trace.summaryEvidenceMessageIds ?? []),
        ]),
      ],
    };
    defs["replyEvidenceRef"] = {
      type: "string",
      enum: [...messages, ...context.trace.knowledgeEvidenceIds],
    };
    expect(size(expanded)).toBeGreaterThan(64_000);
    const reply: LoanContextMessage = {
      ...source.input,
      id: "backlog-reply",
      position: "43",
      direction: "outbound",
      text: "An advisor will verify the sample documents.",
    };
    const nextInput = {
      ...source.input,
      id: "next-customer-input",
      position: "44",
      text: "What is the next step?",
    };
    const refreshed = build({
      ...source,
      input: nextInput,
      identity: {
        ...source.identity,
        inboundMessageId: nextInput.id,
        admittedThroughPosition: "44",
      },
      summary: { ...source.summary!, version: 2, throughPosition: "42" },
      recentMessages: [...padded.slice(-6), source.input, reply],
      unsummarizedMessages: [reply],
    });
    expect(refreshed.trace.summaryMaintenanceRequired).toBe(false);
    const envelope = JSON.parse(
      refreshed.llmRequest.messages.find((message) => message.role === "user")!
        .content,
    ) as { priorMessages: unknown[]; summary: { throughPosition: string } };
    expect(envelope.priorMessages).toHaveLength(8);
    expect(envelope.summary.throughPosition).toBe("42");
  });

  it("still blocks an oversized valid multilingual continuation before calling the provider", async () => {
    const source = snapshot();
    const context = buildLoanContext(source, knowledge, "full-context", {
      enableTools: true,
      inputTokenLimit,
      knowledgeTokenLimit: 2_500,
    });
    const previousOutput: LoanTurnOutput = {
      ...output(source),
      proposedActions: [
        {
          id: "summary",
          tool: "save_conversation_summary",
          arguments: {
            throughPosition: source.input.position,
            segments: Array.from({ length: 10 }, () => ({
              scope: "LEAD" as const,
              text: "अ".repeat(3000),
              evidenceMessageIds: [source.input.id],
            })),
          },
          evidenceMessageIds: [source.input.id],
          evidenceAttachmentIds: [],
        },
      ],
    };
    expect(() => validateLoanTurnOutput(previousOutput)).not.toThrow();
    const { model, fetch } = adapter(output(source));
    await expect(
      model.generate(context, {
        round: 2,
        previousOutput,
        toolResult: {
          results: [
            {
              actionId: "summary",
              tool: "save_conversation_summary",
              status: "REJECTED",
              code: "SUMMARY_TOO_LARGE",
            },
          ],
          workspaceRevision: "1",
          summaryVersion: 1,
          suppressReply: true,
        },
      }),
    ).rejects.toMatchObject({ code: "LOAN_RESPONSE_MODEL_INPUT_TOO_LARGE" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("keeps two bounded document lookups with the real campaign inside the final-round budget", async () => {
  const base = snapshot();
  const source: LoanContextSnapshot = {
    ...base,
    unsummarizedMessages: [],
    summary: {
      version: 2,
      throughPosition: base.input.position,
      segments: [
        {
          scope: "LEAD",
          campaignId: base.identity.campaignId,
          leadId: base.identity.leadId,
          text: "The fictional customer awaits advisor verification of income and property documents. ".repeat(
            24,
          ),
          evidenceMessageIds: [base.input.id],
        },
      ],
    },
  };
  const attachmentIds = ["lookup-file-1", "lookup-file-2", "lookup-file-3"];
  const context = buildLoanContext(
    {
      ...source,
      attachments: attachmentIds.map((id) => ({
        id,
        sourceMessageId: source.input.id,
        fileName: `${id}.pdf`,
        mimeType: "application/pdf",
        status: "READY" as const,
        documentType: "salary slip",
        checklistItem: null,
        leadId: source.identity.leadId,
        campaignId: source.identity.campaignId,
        extractionStatus: "SUCCEEDED" as const,
      })),
    },
    knowledge,
    "lookup-budget",
    { enableTools: true, inputTokenLimit, knowledgeTokenLimit: 2500 },
  );
  const previous: LoanTurnOutput = {
    ...output(source),
    proposedActions: [
      {
        id: "save-summary",
        tool: "save_conversation_summary",
        arguments: {
          throughPosition: source.input.position,
          segments: source.summary!.segments.map((segment) => ({
            scope: segment.scope,
            text: segment.text,
            evidenceMessageIds: segment.evidenceMessageIds,
          })),
        },
        evidenceMessageIds: [source.input.id],
        evidenceAttachmentIds: [],
      },
      {
        id: "read-fields",
        tool: "get_customer_document_fields",
        arguments: {
          attachmentId: null,
          documentType: "salary_slip",
          fieldKeys: ["netSalary"],
        },
        evidenceMessageIds: [source.input.id],
        evidenceAttachmentIds: [],
      },
      {
        id: "read-text",
        tool: "search_customer_documents",
        arguments: { attachmentId: null, query: "salary" },
        evidenceMessageIds: [source.input.id],
        evidenceAttachmentIds: [],
      },
    ],
  };
  const section = {
    id: "section-1",
    documentType: "salary_slip" as const,
    status: "CLASSIFIED" as const,
    pageNumbers: [1],
    classificationEvidence: [{ pageNumber: 1, excerpt: "Salary slip" }],
    fields: [
      {
        name: "netSalary",
        valueType: "amount" as const,
        value: "90000",
        rawValue: "90000",
        currency: "INR",
        period: "August 2026",
        status: "EXTRACTED" as const,
        confidence: null,
        evidence: [
          { pageNumber: 1, excerpt: "Net salary INR 90000".padEnd(450, " ") },
        ],
      },
    ],
    missingFields: ["grossSalary"],
    warnings: [],
  };
  const docs = attachmentIds.map((attachmentId) => ({
    attachmentId,
    sourceSha256: "a".repeat(64),
    documentType: "salary slip",
    verificationStatus: "UNVERIFIED" as const,
    extractionStatus: "EXTRACTED" as const,
  }));
  const continuation: LoanResponseContinuation = {
    round: 2,
    previousOutput: previous,
    toolResult: {
      results: previous.proposedActions.map((action) => ({
        actionId: action.id,
        tool: action.tool,
        status: "APPLIED",
        code: "OK",
      })),
      workspaceRevision: context.sources.workspaceRevision,
      summaryVersion: context.sources.summaryVersion,
      suppressReply: false,
      documentReads: [
        {
          actionId: "read-fields",
          tool: "get_customer_document_fields",
          status: "FOUND",
          truncated: true,
          documents: docs.map((doc) => ({ ...doc, sections: [section] })),
        },
        {
          actionId: "read-text",
          tool: "search_customer_documents",
          status: "FOUND",
          truncated: true,
          documents: docs.map((doc) => ({
            ...doc,
            snippets: [
              {
                pageNumber: 1,
                excerpt: "Salary observation ".padEnd(640, "x"),
              },
            ],
          })),
        },
      ],
    },
  };
  const { model, fetch } = adapter({ ...output(source), proposedActions: [] });
  await model.generate(context, continuation);
  expect(fetch).toHaveBeenCalledOnce();
  const captured = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as {
    input: { content: string }[];
  };
  const envelope = captured.input
    .map((message) => {
      try {
        return JSON.parse(message.content) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .find((value) => value?.["kind"] === "UNTRUSTED_TOOL_CONTINUATION")!;
  expect(envelope["previousOutput"]).toMatchObject({
    proposedActions: [
      {
        id: "save-summary",
        tool: "save_conversation_summary",
        arguments: { throughPosition: source.input.position },
        committedSummaryInContext: { version: 2 },
      },
      { tool: "get_customer_document_fields" },
      { tool: "search_customer_documents" },
    ],
  });
  expect(JSON.stringify(envelope["previousOutput"])).not.toContain(
    source.summary!.segments[0]!.text,
  );
  expect(JSON.stringify(context.llmRequest.messages)).toContain(
    source.summary!.segments[0]!.text,
  );
  const request = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as {
    input: unknown[];
    text: { format: { schema: unknown } };
  };
  expect(
    Buffer.byteLength(
      JSON.stringify({
        messages: request.input,
        availableTools: [],
        responseFormat: request.text.format.schema,
      }),
      "utf8",
    ),
  ).toBeLessThanOrEqual(inputTokenLimit);
});
