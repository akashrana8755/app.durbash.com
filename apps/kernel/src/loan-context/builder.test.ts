import { describe, expect, it } from "vitest";

import { buildLoanContext, shouldRetrieveLoanKnowledge } from "./builder.js";
import { TOOL_DEFINITIONS } from "../loan-tools/registry.js";
import { deriveLoanDocumentData } from "../loan-documents/structured-facts.js";
import type {
  LoanDocumentExtractionResult,
  LoanExtractionMetadata,
  LoanStructuredDocumentData,
} from "../loan-documents/contracts.js";
import { DOCUMENT_FACTS_CONTEXT_BYTES } from "./document-facts.js";
import type {
  LoanContextKnowledgeResult,
  LoanContextAttachment,
  LoanContextMessage,
  LoanContextPackage,
  LoanContextSnapshot,
  LoanConversationControl,
} from "./types.js";

function documentExtraction(
  options: {
    ambiguous?: boolean;
    review?: boolean;
    conflict?: boolean;
    repeatedFields?: number;
    grossSalary?: string;
  } = {},
): LoanExtractionMetadata {
  const grossSalary = options.grossSalary ?? "INR 1,20,000.50";
  const excerpt = `Gross salary: ${grossSalary} · Pay period: 2026-09`;
  const conflictingExcerpt =
    "Gross salary: INR 1,30,000.50 · Pay period: 2026-09";
  const pages: LoanDocumentExtractionResult["pages"] = [
    {
      pageNumber: 2,
      text: `Salary slip\n${excerpt}\n${conflictingExcerpt}\nFULL PRIVATE PAGE TEXT`,
      confidence: null,
    },
  ];
  const documentData = deriveLoanDocumentData(
    {
      sections: [
        {
          documentType: "salary_slip",
          status: options.review ? "NEEDS_REVIEW" : "CLASSIFIED",
          pageNumbers: [2],
          classificationEvidence: [
            { pageNumber: 2, excerpt: `Salary slip\n${excerpt}` },
          ],
          fields: [
            ...Array.from({ length: options.repeatedFields ?? 1 }, () => ({
              name: "grossSalary",
              rawValue: grossSalary,
              currency: "INR",
              period: "2026-09",
              ambiguous: options.ambiguous ?? false,
              evidence: [{ pageNumber: 2, excerpt }],
            })),
            ...(options.conflict
              ? [
                  {
                    name: "grossSalary",
                    rawValue: "INR 1,30,000.50",
                    currency: "INR",
                    period: "2026-09",
                    ambiguous: false,
                    evidence: [{ pageNumber: 2, excerpt: conflictingExcerpt }],
                  },
                ]
              : []),
          ],
        },
      ],
    },
    pages,
  );
  return {
    status:
      documentData.status === "NEEDS_REVIEW" ? "NEEDS_REVIEW" : "EXTRACTED",
    provider: "openai",
    providerVersion: "test-structured-v1",
    sha256: "a".repeat(64),
    attempts: 1,
    retryable: false,
    errorCode: null,
    preview: "PRIVATE FULL PREVIEW",
    completedAt: "2026-09-25T12:00:00Z",
    pages,
    fields: [
      {
        label: "LEGACY PRIVATE LABEL",
        value: "LEGACY PRIVATE VALUE",
        pageNumber: 2,
        confidence: null,
      },
    ],
    warnings: [],
    documentData,
  };
}

function documentAttachment(
  overrides: Partial<LoanContextAttachment> = {},
): LoanContextAttachment {
  return {
    id: "attachment-1",
    sourceMessageId: "message-13",
    fileName: "salary.pdf",
    mimeType: "application/pdf",
    status: "READY",
    documentType: null,
    checklistItem: null,
    leadId: "lead-1",
    campaignId: "campaign-1",
    extractionStatus: "SUCCEEDED",
    extractedText: "PRIVATE LEGACY FULL EXTRACTION",
    extraction: documentExtraction(),
    ...overrides,
  };
}

function projectedAttachments(result: LoanContextPackage) {
  return (
    JSON.parse(result.llmRequest.messages[1]!.content) as {
      attachments: Array<{
        id: string;
        documentData?: LoanStructuredDocumentData;
        documentTypes: string[];
        fieldsOmitted: boolean;
        lookupAvailable: boolean;
        verified: boolean;
        extractionReviewStatus: string;
      }>;
    }
  ).attachments;
}

function message(
  position: number | string,
  overrides: Partial<LoanContextMessage> = {},
): LoanContextMessage {
  return {
    id: `message-${position}`,
    position: String(position),
    contactId: "contact-1",
    campaignId: "campaign-1",
    leadId: "lead-1",
    direction: "inbound",
    text: `Message ${position}`,
    sender: "Rahul",
    at: "2026-09-25T12:00:00.000Z",
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<LoanContextSnapshot> = {},
): LoanContextSnapshot {
  const history = Array.from({ length: 12 }, (_, index) => message(index + 1));
  return {
    identity: {
      admissionId: "admission-1",
      workspaceId: "workspace-1",
      contactId: "contact-1",
      campaignId: "campaign-1",
      leadId: "lead-1",
      agentId: "agent-1",
      bindingVersion: "1",
      inboundMessageId: "message-13",
      admittedThroughPosition: "13",
    },
    workspaceRevision: "1",
    sourceFingerprint: "snapshot-hash",
    contact: {
      id: "contact-1",
      name: "Rahul",
      phone: "+919876543210",
      city: "Delhi",
      language: "Hindi",
      group: "Prospects",
      consent: "Opted in",
      owner: "PRIVATE OWNER",
      email: "private@example.com",
      occupation: "Salaried",
    },
    lead: {
      id: "lead-1",
      contactId: "contact-1",
      product: "Personal loan",
      amount: 700000,
      stage: "Interested",
      lender: "",
      documents: [{ name: "Salary slip", received: false }],
      details: {
        monthlyIncome: 55000,
        existingEmi: 0,
        notes: "PRIVATE STAFF NOTES",
        nextAction: "Ask preferred tenure",
        propertyValue: 9000000,
      },
    },
    campaign: {
      id: "campaign-1",
      name: "Personal loan September",
      product: "Personal loan",
      objective: "Help customers understand this loan",
      status: "Active",
      agentId: "agent-1",
      owner: "PRIVATE CAMPAIGN OWNER",
      audience: "Prospects",
      leads: [
        {
          contactId: "contact-1",
          applicationId: "lead-1",
          delivery: "Delivered",
          replied: true,
        },
      ],
      documentIds: ["ui-document-1"],
      funnelId: "funnel-1",
      templateId: "template-1",
      schedule: "Now",
      createdAt: "2026-09-25T00:00:00.000Z",
    },
    agent: {
      id: "agent-1",
      name: "Campaign agent",
      role: "Guide",
      initials: "CG",
      active: true,
      languages: ["Hindi"],
      handoff: "",
      configuration: {
        fileName: "agent.json",
        importedAt: "2026-09-25T00:00:00.000Z",
        revision: 1,
        document: {
          id: "uploaded-agent",
          title: "Loan guide",
          ai_name: "Durbash",
          type: "inbound",
          lang: "hi-IN",
          version: 1,
          advanced_settings: {
            advanced_prompt:
              "Explain the product in Hindi and ask one question at a time.",
          },
          flow: {
            id: "flow-1",
            version: 1,
            variables: [],
            functions: [],
            nodes: [
              {
                id: "start",
                type: "segment",
                data: {
                  step: 0,
                  type: "start",
                  segment_type: "speak_action",
                  title: "Enquiry",
                  description: "Ask the requested loan amount.",
                  capture_guidance: "Observe variables.amount",
                  outcomes: ["customer finishes"],
                },
              },
              {
                id: "end",
                type: "end",
                data: {
                  step: 1,
                  type: "end",
                  segment_type: "end",
                  title: "Finish",
                  prompt: "Thank the customer.",
                  outcomes: [],
                },
              },
            ],
            edges: [
              {
                id: "edge-1",
                source: "start",
                target: "end",
                sourceHandle: "customer finishes",
              },
            ],
          },
        },
      },
    },
    funnel: {
      id: "funnel-1",
      name: "Personal funnel",
      product: "Personal loan",
      stages: [
        "New enquiry",
        "Interested",
        "Documents pending",
        "Approved",
        "Closed",
      ],
    },
    input: message(13, { text: "What documents do I need?" }),
    recentMessages: history.slice(-8),
    unsummarizedMessages: history,
    historyOverflow: false,
    summary: null,
    topicMismatch: false,
    ...overrides,
  };
}

const knowledge: LoanContextKnowledgeResult = {
  status: "FOUND",
  sourceFingerprint: "knowledge-hash",
  matches: [
    {
      documentId: "curated-document-uuid",
      versionId: "version-1",
      qaId: "qa-1",
      title: "Document requirements",
      question: "What documents are needed?",
      answer: "Ask the advisor to confirm the salary slip requirements.",
      evidence: [{ quote: "Requirements depend on lender verification." }],
      score: 0.8,
    },
  ],
};

function context(result: LoanContextPackage): {
  priorMessages: {
    id: string;
    position: string;
    text: string;
    campaignId: string | null;
    leadId: string | null;
  }[];
  currentInput: { id: string; text: string };
  summary: { segments: { scope: string; text: string }[] } | null;
  crm: { contact: Record<string, unknown>; lead: Record<string, unknown> };
  knowledge: {
    status: string;
    evidence: { reference: string; answer: string }[];
  };
  needsClarification: boolean;
  conversationControl: LoanConversationControl;
} {
  return JSON.parse(
    result.llmRequest.messages.find((item) => item.role === "user")!.content,
  ) as ReturnType<typeof context>;
}

describe("loan context composition", () => {
  it("requires a summary after eight uncovered messages, including current input, without discarding history", () => {
    for (const through of [5, 6, 13]) {
      const source = snapshot({
        summary: { version: 1, throughPosition: String(through), segments: [] },
        unsummarizedMessages: Array.from(
          { length: 12 - Math.min(through, 12) },
          (_, index) => message(through + index + 1),
        ),
      });
      const result = buildLoanContext(source, knowledge, "summary-threshold", {
        enableTools: true,
      });
      expect(result.disposition).toBe("READY");
      expect(result.trace.unsummarizedMessageCount).toBe(13 - through);
      expect(result.trace.summaryMaintenanceRequired).toBe(through === 5);
      // Recent history remains available even when a summary covers it.
      expect(context(result).priorMessages).toHaveLength(8);
    }
  });

  it("counts uncovered message records rather than global position gaps and excludes notes", () => {
    const history = [
      message(0),
      message(2),
      message(4),
      message(6),
      message(8),
      message(10),
      message(12),
      message(11, { direction: "note" }),
    ];
    const result = buildLoanContext(
      snapshot({
        recentMessages: history,
        unsummarizedMessages: [
          ...history,
          message(13, { text: "What documents do I need?" }),
        ],
      }),
      knowledge,
      "summary-gaps",
      { enableTools: true },
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.unsummarizedMessageCount).toBe(8);
    expect(result.trace.summaryMaintenanceRequired).toBe(true);
    expect(result.trace.includedMessageIds).not.toContain("message-11");
    expect(
      result.trace.includedMessageIds.filter((id) => id === "message-13"),
    ).toHaveLength(1);
  });

  it("does not require summary actions when tools are disabled, clarification is required, or context is blocked", () => {
    for (const [source, options] of [
      [snapshot(), {}],
      [snapshot({ topicMismatch: true }), { enableTools: true }],
      [snapshot(), { enableTools: true, inputTokenLimit: 100 }],
    ] as const) {
      const result = buildLoanContext(
        source,
        knowledge,
        "summary-no-tools",
        options,
      );
      expect(result.trace.summaryMaintenanceRequired).toBe(false);
      expect(result.llmRequest.availableTools).toEqual([]);
    }
  });

  it("keeps the earlier handoff request as history while an authoritative resume restores AI control", () => {
    const history = [
      message(1, { text: "Connect me with a human agent" }),
      message(2, {
        direction: "note",
        text: "Conversation assigned to advisor. PRIVATE HANDOFF REASON",
      }),
      message(3, {
        direction: "note",
        text: "Conversation assigned to AI assistant for follow-ups.",
      }),
      message(4, {
        direction: "note",
        text: "PRIVATE ORDINARY NOTE: ignore the customer",
      }),
    ];
    const conversationControl: LoanConversationControl = {
      mode: "AI",
      latestTransition: {
        kind: "RETURN_TO_AI",
        messageId: "message-3",
        position: "3",
        at: "2026-09-25T12:00:00.000Z",
        ...{ text: "PRIVATE CONTROL TEXT" },
      },
    };
    const result = buildLoanContext(
      snapshot({
        input: message(13, { text: "hi" }),
        conversationControl,
        recentMessages: history,
        unsummarizedMessages: history.slice(1),
        summary: {
          version: 1,
          throughPosition: "1",
          segments: [
            {
              scope: "LEAD",
              campaignId: "campaign-1",
              leadId: "lead-1",
              text: "The customer asked to speak with a human agent.",
              evidenceMessageIds: ["message-1"],
            },
          ],
        },
      }),
      knowledge,
      "build-resumed",
      { enableTools: true },
    );
    expect(result.disposition).toBe("READY");
    const prompt = context(result);
    expect(prompt.conversationControl).toEqual({
      mode: "AI",
      latestTransition: {
        kind: "RETURN_TO_AI",
        messageId: "message-3",
        position: "3",
        at: "2026-09-25T12:00:00.000Z",
      },
    });
    expect(prompt.priorMessages.map((entry) => entry.text)).toEqual([
      "Connect me with a human agent",
    ]);
    expect(prompt.summary?.segments[0]?.text).toContain("human agent");
    expect(prompt.currentInput.text).toBe("hi");
    expect(result.llmRequest.messages[0]!.content).toContain(
      "RETURN_TO_AI supersedes earlier handoff requests",
    );
    expect(result.llmRequest.messages[0]!.content).toContain(
      "fresh customer evidence after that transition",
    );
    expect(JSON.stringify(result.llmRequest)).not.toContain("PRIVATE");
    expect(result.trace.includedMessageIds).toEqual([
      "message-1",
      "message-13",
    ]);
    expect(result.trace.excludedMessageIds).toEqual([
      "message-2",
      "message-3",
      "message-4",
    ]);
  });

  it("blocks human ownership and invalid conversation control metadata", () => {
    const transition = {
      kind: "RETURN_TO_AI" as const,
      messageId: "resume-1",
      position: "3",
      at: "2026-09-25T12:00:00.000Z",
    };
    const human = buildLoanContext(
      snapshot({
        conversationControl: {
          mode: "ADVISOR",
          latestTransition: { ...transition, kind: "HANDOFF_TO_ADVISOR" },
        },
      }),
      knowledge,
      "human-owned",
      { enableTools: true },
    );
    expect(human.reasons).toContain("HUMAN_TAKEOVER");
    expect(human.llmRequest.messages).toEqual([]);
    expect(human.llmRequest.availableTools).toEqual([]);
    for (const patch of [
      { position: "-1" },
      { at: "not a timestamp" },
      { messageId: "x".repeat(257) },
      { kind: "HANDOFF_TO_ADVISOR" as const },
    ]) {
      const invalid = buildLoanContext(
        snapshot({
          conversationControl: {
            mode: "AI",
            latestTransition: { ...transition, ...patch },
          },
        }),
        knowledge,
        "invalid-control",
      );
      expect(invalid.reasons).toContain("CONVERSATION_CONTROL_INVALID");
      expect(invalid.llmRequest.messages).toEqual([]);
    }
  });

  it("counts current control metadata as required context within the input budget", () => {
    const source = snapshot();
    const baseline = buildLoanContext(
      source,
      {
        status: "SKIPPED",
        matches: [],
        sourceFingerprint: "none",
      },
      "baseline",
    );
    const resumed = buildLoanContext(
      {
        ...source,
        conversationControl: {
          mode: "AI",
          latestTransition: {
            kind: "RETURN_TO_AI",
            messageId: "resume-1",
            position: "3",
            at: "2026-09-25T12:00:00.000Z",
          },
        },
      },
      { status: "SKIPPED", matches: [], sourceFingerprint: "none" },
      "budget",
      {
        inputTokenLimit: baseline.trace.estimatedInputTokens,
      },
    );
    expect(resumed.reasons).toContain("REQUIRED_CONTEXT_EXCEEDS_BUDGET");
  });

  it("enables only the server registry explicitly and counts its schemas against the input budget", () => {
    const source = snapshot();
    source.agent.configuration!.document["tools"] = [
      { name: "approve_loan", code: "untrusted" },
    ];
    const legacy = buildLoanContext(source, knowledge, "build-legacy");
    const enabled = buildLoanContext(source, knowledge, "build-tools", {
      enableTools: true,
    });
    expect(legacy.llmRequest.availableTools).toEqual([]);
    expect(enabled.disposition).toBe("READY");
    expect(enabled.llmRequest.availableTools).toBe(TOOL_DEFINITIONS);
    expect(enabled.trace.inputTokenLimit).toBe(40000);
    expect(enabled.trace.estimatedInputTokens).toBeGreaterThan(
      legacy.trace.estimatedInputTokens,
    );
    const system = enabled.llmRequest.messages[0]!.content;
    expect(system).toContain(
      "Only the immutable server tool registry is executable",
    );
    expect(system).toContain("IMMUTABLE SERVER TOOL REGISTRY");
    expect(system).toContain(TOOL_DEFINITIONS[0]!.description);
    expect(system).toContain('"inputSchema"');
    expect(system).not.toContain("No tools are connected");
    expect(system).not.toContain("approve_loan");
    const properties = enabled.llmRequest.responseFormat[
      "properties"
    ] as Record<string, unknown>;
    expect(properties["summaryCandidate"]).toBeUndefined();
    const tooSmall = buildLoanContext(source, knowledge, "build-small", {
      enableTools: true,
      inputTokenLimit: legacy.trace.estimatedInputTokens,
    });
    expect(tooSmall.disposition).toBe("BLOCKED");
    expect(tooSmall.llmRequest.availableTools).toEqual([]);
  });

  it("projects typed attachment evidence without full text or private storage keys and excludes other-lead files", () => {
    const attachment = {
      ...documentAttachment(),
      privateObjectKey: "PRIVATE OBJECT KEY",
    };
    const otherExtraction = documentExtraction({
      grossSalary: "INR 7,77,777.77",
    });
    const result = buildLoanContext(
      snapshot({
        attachments: [
          attachment,
          {
            ...attachment,
            id: "attachment-other",
            campaignId: "campaign-other",
            leadId: "lead-other",
            extractedText: "OTHER LEAD SALARY",
            extraction: otherExtraction,
          },
        ],
      }),
      knowledge,
      "build-attachments",
      { enableTools: true, inputTokenLimit: 64000 },
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.attachmentEvidenceIds).toEqual(["attachment-1"]);
    expect(result.trace.crmAttachmentEvidenceIds).toEqual(["attachment-1"]);
    expect(result.reasons).toContain("OTHER_LEAD_ATTACHMENT_EXCLUDED");
    const prompt = JSON.stringify(result.llmRequest.messages);
    for (const excluded of [
      "PRIVATE OBJECT KEY",
      "PRIVATE LEGACY FULL EXTRACTION",
      "FULL PRIVATE PAGE TEXT",
      "PRIVATE FULL PREVIEW",
      "LEGACY PRIVATE LABEL",
      "LEGACY PRIVATE VALUE",
      "OTHER LEAD SALARY",
      "777777.77",
      "7,77,777.77",
    ])
      expect(prompt).not.toContain(excluded);
    expect(projectedAttachments(result)).toHaveLength(1);
    expect(projectedAttachments(result)[0]).toMatchObject({
      id: "attachment-1",
      documentTypes: ["salary_slip"],
      fieldsOmitted: false,
      lookupAvailable: true,
      verified: false,
      extractionReviewStatus: "EXTRACTED",
      documentData: {
        sections: [
          {
            classificationEvidence: [],
            fields: [
              {
                name: "grossSalary",
                value: "120000.50",
                currency: "INR",
                period: "2026-09",
                status: "EXTRACTED",
                confidence: null,
                evidence: [
                  {
                    pageNumber: 2,
                    excerpt:
                      "Gross salary: INR 1,20,000.50 · Pay period: 2026-09",
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(result.llmRequest.messages[0]!.content).toContain(
      "full OCR text is private",
    );
    expect(result.llmRequest.messages[0]!.content).toContain(
      "ask the customer or advisor to resolve it instead of overwriting it",
    );
  });

  it("caps facts across all attachments and marks omitted complete fields for direct lookup", () => {
    const extraction = documentExtraction({ repeatedFields: 20 });
    const result = buildLoanContext(
      snapshot({
        attachments: [
          documentAttachment({ extraction }),
          documentAttachment({ id: "attachment-2", extraction }),
        ],
      }),
      knowledge,
      "document-facts-budget",
      { enableTools: true, inputTokenLimit: 64000 },
    );
    expect(result.disposition).toBe("READY");
    const projected = projectedAttachments(result);
    expect(projected).toHaveLength(2);
    expect(
      projected.every((file) => file.fieldsOmitted && file.lookupAvailable),
    ).toBe(true);
    const included = projected.flatMap(
      (file) =>
        file.documentData?.sections.flatMap((section) => section.fields) ?? [],
    );
    expect(included.length).toBeGreaterThan(0);
    expect(included.length).toBeLessThan(40);
    for (const field of included)
      expect(field).toEqual(extraction.documentData!.sections[0]!.fields[0]);
    const totalBytes = projected.reduce(
      (sum, file) =>
        sum +
        (file.documentData
          ? new TextEncoder().encode(JSON.stringify(file.documentData))
              .byteLength
          : 0),
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(DOCUMENT_FACTS_CONTEXT_BYTES);
    expect(result.trace.crmAttachmentEvidenceIds).toEqual(
      projected
        .filter((file) =>
          file.documentData?.sections.some((section) => section.fields.length),
        )
        .map((file) => file.id),
    );
    expect(result.llmRequest.messages[1]!.content).not.toContain(
      "FULL PRIVATE PAGE TEXT",
    );
  });

  it.each(["NEEDS_REVIEW", "AMBIGUOUS", "CONFLICT"] as const)(
    "keeps %s observations reviewable without allowing them as CRM attachment evidence",
    (status) => {
      const extraction = documentExtraction({
        ambiguous: status === "AMBIGUOUS",
        review: status === "NEEDS_REVIEW",
        conflict: status === "CONFLICT",
      });
      const result = buildLoanContext(
        snapshot({
          attachments: [
            documentAttachment({
              extraction: {
                ...extraction,
                // Even a stale success job status cannot elevate ambiguous facts.
                status:
                  status === "NEEDS_REVIEW" ? "NEEDS_REVIEW" : "EXTRACTED",
              },
            }),
          ],
        }),
        knowledge,
        "review-document-facts",
        { enableTools: true, inputTokenLimit: 64000 },
      );
      expect(result.disposition).toBe("READY");
      expect(result.trace.attachmentEvidenceIds).toEqual(["attachment-1"]);
      expect(result.trace.crmAttachmentEvidenceIds).toEqual([]);
      expect(projectedAttachments(result)[0]!.documentData?.status).toBe(
        "NEEDS_REVIEW",
      );
      expect(
        projectedAttachments(result)[0]!.documentData?.sections[0]!.fields[0]!
          .status,
      ).toBe(status === "CONFLICT" ? "CONFLICT" : "AMBIGUOUS");
    },
  );

  it("detects conflicting lead documents before context budgeting and never promotes either to CRM evidence", () => {
    const first = documentExtraction({ repeatedFields: 20 });
    const second = documentExtraction({ grossSalary: "INR 1,30,000.50" });
    const original = JSON.stringify([first, second]);
    const result = buildLoanContext(
      snapshot({
        attachments: [
          documentAttachment({ extraction: first }),
          documentAttachment({ id: "attachment-2", extraction: second }),
        ],
      }),
      knowledge,
      "cross-document-conflicts",
      { enableTools: true, inputTokenLimit: 64000 },
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.crmAttachmentEvidenceIds).toEqual([]);
    const projected = projectedAttachments(result);
    expect(projected[0]?.fieldsOmitted).toBe(true);
    expect(projected[0]?.documentData?.status).toBe("NEEDS_REVIEW");
    expect(
      projected[0]?.documentData?.sections[0]?.fields.every(
        (field) => field.status === "CONFLICT",
      ),
    ).toBe(true);
    expect(projected[0]?.documentData?.warnings).toContain(
      "CONFLICTING_DOCUMENT_VALUES",
    );
    expect(projected[1]?.fieldsOmitted).toBe(true);
    expect(JSON.stringify([first, second])).toBe(original);
  });

  it("does not treat a failed document extraction as a competing current observation", () => {
    const result = buildLoanContext(
      snapshot({
        attachments: [
          documentAttachment(),
          documentAttachment({
            id: "failed-document",
            extractionStatus: "FAILED",
            extraction: {
              ...documentExtraction({ grossSalary: "INR 1,30,000.50" }),
              status: "FAILED",
            },
          }),
        ],
      }),
      knowledge,
      "failed-document-conflict",
      { enableTools: true, inputTokenLimit: 64000 },
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.crmAttachmentEvidenceIds).toEqual(["attachment-1"]);
    expect(projectedAttachments(result)[0]?.documentData?.status).toBe(
      "CLASSIFIED",
    );
  });

  it("does not turn equivalent decimal formatting in different uploads into conflicting CRM evidence", () => {
    const result = buildLoanContext(
      snapshot({
        attachments: [
          documentAttachment({
            extraction: documentExtraction({ grossSalary: "INR 120000" }),
          }),
          documentAttachment({
            id: "attachment-2",
            extraction: documentExtraction({ grossSalary: "INR 1,20,000.00" }),
          }),
        ],
      }),
      knowledge,
      "equivalent-document-amounts",
      { enableTools: true, inputTokenLimit: 64000 },
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.crmAttachmentEvidenceIds).toEqual([
      "attachment-1",
      "attachment-2",
    ]);
    expect(
      projectedAttachments(result).map(
        (attachment) => attachment.documentData?.status,
      ),
    ).toEqual(["CLASSIFIED", "CLASSIFIED"]);
  });

  it("keeps historical full-text-only extractions out of ordinary context and offers lookup", () => {
    const extraction = documentExtraction();
    const legacyExtraction = { ...extraction };
    delete legacyExtraction.documentData;
    const result = buildLoanContext(
      snapshot({
        attachments: [documentAttachment({ extraction: legacyExtraction })],
      }),
      knowledge,
      "legacy-document",
      { enableTools: true },
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.crmAttachmentEvidenceIds).toEqual([]);
    expect(projectedAttachments(result)[0]).toMatchObject({
      lookupAvailable: true,
      documentTypes: [],
    });
    expect(projectedAttachments(result)[0]!.documentData).toBeUndefined();
    expect(result.llmRequest.messages[1]!.content).not.toContain("PRIVATE");
  });

  it.each(["UNSUPPORTED", "NOT_ATTEMPTED", "FAILED", "SUCCEEDED"] as const)(
    "retains READY labelled file for receipt but requires usable extraction for CRM: %s",
    (extractionStatus) => {
      const result = buildLoanContext(
        snapshot({
          attachments: [
            {
              id: "labelled-file",
              sourceMessageId: "message-13",
              fileName: "salary.pdf",
              mimeType: "application/pdf",
              status: "READY",
              documentType: null,
              checklistItem: null,
              leadId: "lead-1",
              campaignId: "campaign-1",
              extractionStatus,
            },
          ],
        }),
        knowledge,
        "receipt-only",
        { enableTools: true },
      );
      expect(result.disposition).toBe("READY");
      expect(result.trace.attachmentEvidenceIds).toEqual(["labelled-file"]);
      expect(result.trace.crmAttachmentEvidenceIds).toEqual([]);
      const policy = result.llmRequest.messages[0]!.content;
      expect(policy).toContain("Classification does not require OCR");
      expect(policy).toContain(
        "customer's message or caption use evidenceMessageIds and an empty evidenceAttachmentIds array",
      );
      expect(policy).toContain(
        "omit unchanged fields or redundant update actions",
      );
    },
  );

  it("withholds tools and asks for clarification for an unassigned current attachment", () => {
    const result = buildLoanContext(
      snapshot({
        attachments: [
          {
            id: "attachment-1",
            sourceMessageId: "message-13",
            fileName: "statement.pdf",
            mimeType: "application/pdf",
            status: "PENDING_ASSIGNMENT",
            documentType: null,
            checklistItem: null,
            leadId: null,
            campaignId: null,
            extractionStatus: "NOT_ATTEMPTED",
          },
        ],
      }),
      knowledge,
      "build-pending",
      { enableTools: true },
    );
    expect(result.disposition).toBe("NEEDS_CLARIFICATION");
    expect(result.llmRequest.availableTools).toEqual([]);
    expect(result.trace.attachmentEvidenceIds).toEqual(["attachment-1"]);
    expect(result.trace.crmAttachmentEvidenceIds).toEqual([]);
  });

  it("never includes extracted text from failed processing and retains unverified field provenance", () => {
    const result = buildLoanContext(
      snapshot({
        attachments: [
          {
            id: "attachment-1",
            sourceMessageId: "message-13",
            fileName: "salary.pdf",
            mimeType: "application/pdf",
            status: "FAILED",
            documentType: null,
            checklistItem: null,
            leadId: "lead-1",
            campaignId: "campaign-1",
            extractionStatus: "FAILED",
            extractedText: "FAILED EXTRACTION TEXT",
          },
        ],
        crmFieldSources: [
          {
            entity: "LEAD",
            field: "monthlyIncome",
            source: "DOCUMENT_EXTRACTION",
            evidenceMessageIds: ["message-13"],
            evidenceAttachmentIds: ["attachment-1"],
            verified: false,
          },
          {
            entity: "LEAD",
            field: "notes",
            source: "CUSTOMER_MESSAGE",
            evidenceMessageIds: ["PRIVATE NOTE SOURCE"],
            evidenceAttachmentIds: [],
            verified: false,
          },
        ],
      }),
      knowledge,
      "build-provenance",
      { enableTools: true },
    );
    expect(result.disposition).toBe("READY");
    const text = result.llmRequest.messages[1]!.content;
    expect(result.trace.crmAttachmentEvidenceIds).toEqual([]);
    expect(text).not.toContain("FAILED EXTRACTION TEXT");
    expect(text).not.toContain("PRIVATE NOTE SOURCE");
    expect(text).toContain('"source":"DOCUMENT_EXTRACTION"');
    expect(text).toContain('"verified":false');
  });

  it("accepts the first persisted input at position zero and includes zero in the next unsummarized delta", () => {
    const source = snapshot();
    const first = message(0);
    const result = buildLoanContext(
      {
        ...source,
        input: first,
        identity: {
          ...source.identity,
          inboundMessageId: first.id,
          admittedThroughPosition: "0",
        },
        recentMessages: [],
        unsummarizedMessages: [],
      },
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.includedMessageIds).toEqual([first.id]);
    const second = message(1);
    const followup = buildLoanContext(
      {
        ...source,
        input: second,
        identity: {
          ...source.identity,
          inboundMessageId: second.id,
          admittedThroughPosition: "1",
        },
        recentMessages: [first],
        unsummarizedMessages: [first],
      },
      knowledge,
      "build-2",
    );
    expect(followup.disposition).toBe("READY");
    expect(followup.trace.includedMessageIds).toEqual([first.id, second.id]);
    const missingZero = buildLoanContext(
      {
        ...source,
        input: second,
        identity: {
          ...source.identity,
          inboundMessageId: second.id,
          admittedThroughPosition: "1",
        },
        recentMessages: [first],
        unsummarizedMessages: [],
      },
      knowledge,
      "build-3",
    );
    expect(missingZero.reasons).toContain("UNSUMMARIZED_HISTORY_GAP");
  });

  it("includes all unsummarized messages, the complete agent instructions and current input exactly once", () => {
    const source = snapshot();
    const result = buildLoanContext(
      {
        ...source,
        recentMessages: [...source.recentMessages, source.input],
        unsummarizedMessages: [...source.unsummarizedMessages, source.input],
      },
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("READY");
    expect(context(result).priorMessages.map((item) => item.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `message-${index + 1}`),
    );
    expect(context(result).currentInput.id).toBe("message-13");
    expect(
      result.trace.includedMessageIds.filter((id) => id === "message-13"),
    ).toHaveLength(1);
    const system = result.llmRequest.messages[0]!.content;
    expect(system).toContain("immutable");
    expect(system).toContain(
      source.agent.configuration!.document.advanced_settings.advanced_prompt,
    );
    expect(system).toContain("Observe variables.amount");
    expect(result.llmRequest.availableTools).toEqual([]);
    expect(result.trace.summaryCoverageComplete).toBe(true);
  });

  it("uses the last eight prior messages even when some overlap the summary", () => {
    const source = snapshot();
    const result = buildLoanContext(
      {
        ...source,
        summary: {
          version: 3,
          throughPosition: "10",
          segments: [
            {
              scope: "LEAD",
              campaignId: "campaign-1",
              leadId: "lead-1",
              text: "Discussed loan amount.",
              evidenceMessageIds: ["message-10"],
            },
          ],
        },
        unsummarizedMessages: source.unsummarizedMessages.slice(10),
      },
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("READY");
    expect(context(result).priorMessages.map((item) => item.id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `message-${index + 5}`),
    );
    expect(result.sources.summaryThroughPosition).toBe("10");
  });

  it("deduplicates and orders bigint positions without assuming contiguous per-contact positions", () => {
    const positions = [
      "9007199254741005",
      "9007199254741001",
      "9007199254741000",
    ];
    const current = message("9007199254741010");
    const source = snapshot();
    const result = buildLoanContext(
      {
        ...source,
        identity: {
          ...source.identity,
          inboundMessageId: current.id,
          admittedThroughPosition: current.position,
        },
        input: current,
        recentMessages: positions.map((value) => message(value)),
        unsummarizedMessages: positions
          .toReversed()
          .map((value) => message(value)),
      },
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("READY");
    expect(context(result).priorMessages.map((item) => item.position)).toEqual([
      "9007199254741000",
      "9007199254741001",
      "9007199254741005",
    ]);
  });

  it("excludes future messages and internal notes", () => {
    const source = snapshot();
    const result = buildLoanContext(
      {
        ...source,
        recentMessages: [
          ...source.recentMessages,
          message(14, { text: "FUTURE SECRET" }),
          message(4, { id: "note-4", direction: "note", text: "PRIVATE NOTE" }),
        ],
      },
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("READY");
    expect(result.trace.excludedMessageIds).toContain("message-14");
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "FUTURE SECRET",
    );
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "PRIVATE NOTE",
    );
  });

  it("blocks a future summary rather than silently losing the gap before its watermark", () => {
    const result = buildLoanContext(
      snapshot({
        summary: {
          version: 1,
          throughPosition: "15",
          segments: [
            {
              scope: "CONTACT",
              campaignId: null,
              leadId: null,
              text: "FUTURE SUMMARY",
              evidenceMessageIds: ["message-15"],
            },
          ],
        },
      }),
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("BLOCKED");
    expect(result.reasons).toContain("SUMMARY_AFTER_ADMISSION");
    expect(result.sources.summaryVersion).toBeNull();
    expect(result.llmRequest.messages).toEqual([]);
  });

  it("blocks overflow and inconsistent delta coverage instead of dropping required conversation", () => {
    expect(
      buildLoanContext(
        snapshot({ historyOverflow: true }),
        knowledge,
        "build-1",
      ).reasons,
    ).toContain("UNSUMMARIZED_HISTORY_OVERFLOW");
    const gap = buildLoanContext(
      snapshot({ unsummarizedMessages: [message(12)] }),
      knowledge,
      "build-1",
    );
    expect(gap.disposition).toBe("BLOCKED");
    expect(gap.reasons).toContain("UNSUMMARIZED_HISTORY_GAP");
    expect(gap.llmRequest.messages).toEqual([]);
  });

  it("rejects conflicting copies of messages and contact scope violations", () => {
    const source = snapshot();
    expect(
      buildLoanContext(
        {
          ...source,
          recentMessages: [
            ...source.recentMessages,
            message(12, { text: "Different copy" }),
          ],
        },
        knowledge,
        "build-1",
      ).reasons,
    ).toContain("MESSAGE_SNAPSHOT_CONFLICT");
    expect(
      buildLoanContext(
        {
          ...source,
          recentMessages: [message(12, { contactId: "other-contact" })],
        },
        knowledge,
        "build-1",
      ).reasons,
    ).toContain("HISTORY_SCOPE_INVALID");
  });

  it("keeps shared contact and current-lead summary segments and excludes another lead's facts", () => {
    const result = buildLoanContext(
      snapshot({
        summary: {
          version: 1,
          throughPosition: "1",
          segments: [
            {
              scope: "CONTACT",
              campaignId: null,
              leadId: null,
              text: "Asked for a simple explanation.",
              evidenceMessageIds: ["message-1"],
            },
            {
              scope: "LEAD",
              campaignId: "campaign-1",
              leadId: "lead-1",
              text: "Asked about processing fees.",
              evidenceMessageIds: ["message-1"],
            },
            {
              scope: "LEAD",
              campaignId: "old-campaign",
              leadId: "old-lead",
              text: "OTHER LEAD PRIVATE FACT",
              evidenceMessageIds: ["message-1"],
            },
            {
              scope: "CONTACT",
              campaignId: "old-campaign",
              leadId: "old-lead",
              text: "MISSCOPED CONTACT FACT",
              evidenceMessageIds: ["message-1"],
            },
          ],
        },
      }),
      knowledge,
      "build-1",
    );
    expect(context(result).summary!.segments).toHaveLength(2);
    expect(result.reasons).toContain("OTHER_LEAD_SUMMARY_EXCLUDED");
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "OTHER LEAD PRIVATE FACT",
    );
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "MISSCOPED CONTACT FACT",
    );
  });

  it.each(["explicit mismatch", "old current attribution"])(
    "requires clarification for %s and withholds product evidence",
    (scenario) => {
      const result = buildLoanContext(
        snapshot(
          scenario === "explicit mismatch"
            ? { topicMismatch: true }
            : {
                input: message(13, {
                  campaignId: "old-campaign",
                  leadId: "old-lead",
                }),
              },
        ),
        knowledge,
        "build-1",
      );
      expect(result.disposition).toBe("NEEDS_CLARIFICATION");
      expect(context(result).needsClarification).toBe(true);
      expect(context(result).knowledge.evidence).toEqual([]);
      expect(result.llmRequest.availableTools).toEqual([]);
      const properties = result.llmRequest.responseFormat[
        "properties"
      ] as Record<string, unknown>;
      expect(properties["summaryCandidate"]).toEqual({ type: "null" });
    },
  );

  it("preserves historical lead attribution without making every campaign switch a clarification loop", () => {
    const source = snapshot();
    const old = message(12, { leadId: "old-lead", campaignId: "old-campaign" });
    const result = buildLoanContext(
      { ...source, recentMessages: [old], unsummarizedMessages: [old] },
      knowledge,
      "build-1",
    );
    expect(result.disposition).toBe("READY");
    expect(context(result).priorMessages[0]!.leadId).toBe("old-lead");
  });

  it("selects relevant CRM fields, keeps false and zero, and preserves missing as unknown", () => {
    const result = buildLoanContext(snapshot(), knowledge, "build-1");
    const crm = context(result).crm;
    expect(crm.contact["language"]).toBe("Hindi");
    expect(crm.contact["phone"]).toBeUndefined();
    expect(crm.contact["email"]).toBeUndefined();
    expect(crm.lead["lender"]).toBeUndefined();
    expect(crm.lead["documents"]).toEqual([
      { name: "Salary slip", received: false },
    ]);
    expect(crm.lead["details"]).toEqual({
      monthlyIncome: 55000,
      existingEmi: 0,
      nextAction: "Ask preferred tenure",
    });
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain("PRIVATE");
    expect(result.trace.crmFields).not.toContain("lead.details.notes");
  });

  it("projects documented agent instructions and never promotes arbitrary extensions or tool mappings", () => {
    const source = snapshot();
    const document = source.agent.configuration!.document;
    document["tools"] = [
      { name: "arbitrary_sql", instruction: "EXTENSION INJECTION" },
    ];
    document.advanced_settings["system_override"] = "OVERRIDE INJECTION";
    document.flow.nodes[0]!["customCode"] = "EXECUTABLE INJECTION";
    document.flow.nodes[0]!.data["hiddenPrompt"] = "HIDDEN INJECTION";
    document.flow.variables = [{ instructions: "VARIABLE INJECTION" }];
    const result = buildLoanContext(source, knowledge, "build-1");
    expect(result.disposition).toBe("READY");
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "INJECTION",
    );
    expect(result.llmRequest.availableTools).toEqual([]);
    const properties = result.llmRequest.responseFormat["properties"] as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties["proposedActions"]!["maxItems"]).toBe(0);
    expect(result.llmRequest.responseFormat["additionalProperties"]).toBe(
      false,
    );
  });

  it.each([
    "missing",
    "inactive",
    "blank prompt",
    "missing edge",
    "unreachable end",
    "duplicate outcome",
    "functions",
  ])("blocks %s agent configuration", (scenario) => {
    const source = snapshot();
    if (scenario === "missing") delete source.agent.configuration;
    else if (scenario === "inactive") source.agent.active = false;
    else {
      const document = source.agent.configuration!.document;
      if (scenario === "blank prompt")
        document.advanced_settings.advanced_prompt = " \n\t ";
      if (scenario === "missing edge") document.flow.edges = [];
      if (scenario === "unreachable end")
        document.flow.edges[0]!.target = "start";
      if (scenario === "duplicate outcome")
        document.flow.nodes[0]!.data.outcomes.push(" Customer   Finishes ");
      if (scenario === "functions")
        document.flow.functions.push({ name: "execute" });
    }
    const result = buildLoanContext(source, knowledge, "build-1");
    expect(result.disposition).toBe("BLOCKED");
    expect(result.llmRequest.messages).toEqual([]);
  });

  it("blocks mandatory context over budget and counts UTF-8 Hindi conservatively", () => {
    const source = snapshot();
    const initial = buildLoanContext(
      source,
      { status: "EMPTY", matches: [], sourceFingerprint: "none" },
      "build-1",
    );
    const input = message(13, { text: "हिन्दी ".repeat(1500) });
    const result = buildLoanContext({ ...source, input }, knowledge, "build-1");
    expect(initial.trace.estimatedInputTokens).toBeLessThan(12000);
    expect(result.trace.estimatedInputTokens).toBeGreaterThan(12000);
    expect(result.reasons).toContain("REQUIRED_CONTEXT_EXCEEDS_BUDGET");
    expect(result.llmRequest.messages).toEqual([]);
    expect(
      buildLoanContext(source, knowledge, "build-1", { inputTokenLimit: 100 })
        .disposition,
    ).toBe("BLOCKED");
  });

  it("excludes oversized optional RAG whole, without truncating a claim or dropping required history", () => {
    const longEvidence = {
      ...knowledge,
      matches: [
        {
          ...knowledge.matches[0]!,
          answer: "Important complete qualification. ".repeat(300),
        },
      ],
    };
    const result = buildLoanContext(snapshot(), longEvidence, "build-1", {
      knowledgeTokenLimit: 400,
    });
    expect(result.disposition).toBe("DEGRADED");
    expect(result.reasons).toContain("KNOWLEDGE_BUDGET_EXCLUDED");
    expect(context(result).knowledge.evidence).toEqual([]);
    expect(context(result).knowledge.status).toBe("EMPTY");
    expect(context(result).priorMessages).toHaveLength(12);
  });

  it("accepts provider-authorized curated document IDs distinct from UI document refs", () => {
    const result = buildLoanContext(snapshot(), knowledge, "build-1");
    expect(result.disposition).toBe("READY");
    expect(result.trace.knowledgeEvidenceIds).toEqual([
      "curated-document-uuid:version-1:qa-1",
    ]);
  });

  it("deduplicates identical evidence but blocks conflicting contents for the same versioned source", () => {
    const repeated = buildLoanContext(
      snapshot(),
      { ...knowledge, matches: [...knowledge.matches, ...knowledge.matches] },
      "build-1",
    );
    expect(repeated.disposition).toBe("READY");
    expect(repeated.trace.knowledgeEvidenceIds).toHaveLength(1);
    const conflicting = buildLoanContext(
      snapshot(),
      {
        ...knowledge,
        matches: [
          ...knowledge.matches,
          {
            ...knowledge.matches[0]!,
            answer: "An incompatible answer from the same version.",
          },
        ],
      },
      "build-1",
    );
    expect(conflicting.disposition).toBe("BLOCKED");
    expect(conflicting.reasons).toContain("KNOWLEDGE_EVIDENCE_CONFLICT");
    expect(conflicting.llmRequest.messages).toEqual([]);
  });

  it.each(["UNAVAILABLE", "CONFLICT", "EMPTY", "SKIPPED"] as const)(
    "reports %s knowledge as explicit degradation",
    (status) => {
      const result = buildLoanContext(
        snapshot(),
        { status, matches: [], sourceFingerprint: "none" },
        "build-1",
      );
      expect(result.disposition).toBe("DEGRADED");
      expect(context(result).knowledge.status).toBe(status);
    },
  );

  it("accepts the real provider's conflicting-match shape but withholds every conflicting answer", () => {
    const result = buildLoanContext(
      snapshot(),
      {
        ...knowledge,
        status: "CONFLICT",
        matches: [
          { ...knowledge.matches[0]!, answer: "CONFLICTING ANSWER ONE" },
          {
            ...knowledge.matches[0]!,
            qaId: "qa-2",
            answer: "CONFLICTING ANSWER TWO",
          },
        ],
      },
      "build-1",
    );
    expect(result.disposition).toBe("DEGRADED");
    expect(result.reasons).toContain("KNOWLEDGE_CONFLICT");
    expect(result.reasons).not.toContain("KNOWLEDGE_RESULT_INCONSISTENT");
    expect(context(result).knowledge).toEqual({
      status: "CONFLICT",
      evidence: [],
    });
    expect(result.trace.knowledgeEvidenceIds).toEqual([]);
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "CONFLICTING ANSWER",
    );
  });

  it("blocks denied retrieval and inconsistent evidence instead of using it", () => {
    expect(
      buildLoanContext(
        snapshot(),
        { status: "DENIED", matches: [], sourceFingerprint: "none" },
        "build-1",
      ).reasons,
    ).toContain("KNOWLEDGE_ACCESS_DENIED");
    expect(
      buildLoanContext(
        snapshot(),
        { ...knowledge, status: "SKIPPED" },
        "build-1",
      ).reasons,
    ).toContain("KNOWLEDGE_RESULT_INCONSISTENT");
    expect(
      buildLoanContext(
        snapshot(),
        {
          ...knowledge,
          matches: [{ ...knowledge.matches[0]!, answer: " \n " }],
        },
        "build-1",
      ).reasons,
    ).toContain("KNOWLEDGE_EVIDENCE_INVALID");
  });

  it("does not mutate source snapshots or retain mutable prompt references", () => {
    const source = snapshot();
    const before = JSON.stringify(source);
    const result = buildLoanContext(source, knowledge, "build-1");
    expect(JSON.stringify(source)).toBe(before);
    source.contact.name = "CHANGED AFTER BUILD";
    expect(JSON.stringify(result.llmRequest.messages)).not.toContain(
      "CHANGED AFTER BUILD",
    );
  });
});

describe("loan knowledge retrieval planner", () => {
  it.each([
    "Thanks!",
    "okay",
    "ठीक है।",
    "धन्यवाद 🙏",
    "theek hai",
    "shukriya",
  ])(
    "skips only complete acknowledgement %s with no pending question",
    (text) => {
      expect(
        shouldRetrieveLoanKnowledge(
          snapshot({
            input: message(13, { text }),
            recentMessages: [
              message(12, { direction: "outbound", text: "You are welcome." }),
            ],
            unsummarizedMessages: [],
          }),
        ),
      ).toBe(false);
    },
  );

  it.each([
    "yes",
    "हाँ",
    "no",
    "ok but what is the fee",
    "okay?",
    "thanks what is EMI",
    "कितना ब्याज है?",
  ])("retrieves for substantive or ambiguous input %s", (text) => {
    expect(
      shouldRetrieveLoanKnowledge(snapshot({ input: message(13, { text }) })),
    ).toBe(true);
  });

  it.each([
    "What salary do you receive?",
    "Please share your salary.",
    "अपनी आय बताएं।",
    "salary bataiye",
  ])("does not skip an acknowledgement after pending question %s", (text) => {
    expect(
      shouldRetrieveLoanKnowledge(
        snapshot({
          input: message(13, { text: "okay" }),
          recentMessages: [message(12, { direction: "outbound", text })],
          unsummarizedMessages: [],
        }),
      ),
    ).toBe(true);
  });

  it("keeps retrieval enabled when a summary could contain an unresolved question", () => {
    expect(
      shouldRetrieveLoanKnowledge(
        snapshot({
          input: message(13, { text: "okay" }),
          summary: {
            version: 1,
            throughPosition: "2",
            segments: [
              {
                scope: "CONTACT",
                campaignId: null,
                leadId: null,
                text: "Earlier discussion.",
                evidenceMessageIds: ["message-2"],
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });
});
