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
const inputTokenLimit = 64_000;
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
          content: [{ type: "output_text", text: JSON.stringify(value) }],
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
  it("keeps the real uploaded agent, eight messages, summary, RAG and every immutable tool within the local 64k bound", () => {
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
    const context = buildLoanContext(source, knowledge, "local-64k", {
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
            segments: Array.from({ length: 4 }, () => ({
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
