import {
  contactId,
  memoryId,
  messageId,
  workspaceId,
  type MemoryId,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  decideMemoryCandidate,
  MAX_CONVERSATION_SUMMARY_FACTS,
  mergeConversationSummary,
  removeConversationSummaryFacts,
  normalizedMemoryKey,
  selectActiveMemory,
  validateApplyMemoryCandidate,
  validateMemoryCandidate,
} from "./memory-rules.js";
import type {
  ApplyMemoryCandidateInput,
  MemoryRecord,
  ProposeMemoryCandidateInput,
} from "./memory.js";
import { agentRunId, conversationId, memoryCandidateId } from "@durbash/shared";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const NOW = new Date("2026-08-31T12:00:00.000Z");

function record(
  id: MemoryId,
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  return {
    workspaceId: WORKSPACE_ID,
    memoryId: id,
    contactId: CONTACT_ID,
    kind: "SEMANTIC_RELATIONSHIP",
    content: "Prefers properties near metro stations",
    semanticKey: "preference.location.transit",
    semanticValueHash: "a".repeat(64),
    status: "ACTIVE",
    confidence: 0.8,
    importance: 70,
    sensitivity: "INTERNAL",
    entityType: null,
    entityReference: null,
    evidence: [],
    sourceAgentRunId: null,
    supersedesMemoryId: null,
    reinforcementCount: 0,
    lastReinforcedAt: null,
    expiresAt: null,
    createdAt: new Date("2026-08-30T00:00:00.000Z"),
    updatedAt: new Date("2026-08-30T00:00:00.000Z"),
    ...overrides,
  };
}

function applyCandidateInput(): ApplyMemoryCandidateInput {
  return {
    ...candidateInput(),
    proposedContent: "Prefers homes close to metro stations",
    entityType: null,
    entityReference: null,
    semanticKey: "preference.location.transit",
    semanticValueHash: "a".repeat(64),
    importance: 70,
    durability: "LONG_TERM",
    sensitivity: "INTERNAL",
    extractionReason: "DIRECT_CUSTOMER_PREFERENCE",
    policyVersion: 1,
  };
}

function candidateInput(): ProposeMemoryCandidateInput {
  return {
    candidateId: memoryCandidateId("018f3d5e-7b8a-7000-8000-000000000003"),
    contactId: CONTACT_ID,
    conversationId: conversationId("018f3d5e-7b8a-7000-8000-000000000004"),
    sourceAgentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000005"),
    proposedKind: "SEMANTIC_RELATIONSHIP",
    proposedContent: "  Willing to stretch budget for metro proximity  ",
    confidence: 0.9,
    evidence: {
      type: "MESSAGE",
      id: "message:12",
      messageId: messageId("018f3d5e-7b8a-7000-8000-000000000006"),
    },
  };
}

describe("memory rules", () => {
  it("normalizes and validates a durable candidate", () => {
    const candidate = validateMemoryCandidate(candidateInput());
    expect(candidate.proposedContent).toBe(
      "Willing to stretch budget for metro proximity",
    );
    expect(candidate.normalizedKey).toBe(
      "SEMANTIC_RELATIONSHIP:willing to stretch budget for metro proximity",
    );
    expect(normalizedMemoryKey(candidate)).toBe(candidate.normalizedKey);
  });

  it("rejects conversational filler", () => {
    expect(() =>
      validateMemoryCandidate({
        ...candidateInput(),
        proposedContent: "Thanks",
      }),
    ).toThrowError(
      expect.objectContaining({ code: "MEMORY_NON_DURABLE_CONTENT" }),
    );
  });

  it("validates and normalizes a fully classified policy candidate", () => {
    const validated = validateApplyMemoryCandidate({
      ...applyCandidateInput(),
      proposedContent: "  Prefers homes close to metro stations  ",
      extractionReason: "  DIRECT_CUSTOMER_PREFERENCE  ",
    });

    expect(validated.proposedContent).toBe(
      "Prefers homes close to metro stations",
    );
    expect(validated.normalizedKey).toBe(
      `preference.location.transit:${"a".repeat(64)}`,
    );
    expect(validated.extractionReason).toBe("DIRECT_CUSTOMER_PREFERENCE");
  });

  it.each([
    [
      "semantic key",
      { semanticKey: "Preference With Spaces" },
      "MEMORY_INVALID_SEMANTIC_KEY",
    ],
    [
      "value hash",
      { semanticValueHash: "not-a-sha" },
      "MEMORY_INVALID_SEMANTIC_VALUE_HASH",
    ],
    ["importance", { importance: 101 }, "MEMORY_INVALID_IMPORTANCE"],
    ["confidence", { confidence: 1.1 }, "MEMORY_INVALID_SCORE"],
    ["policy", { policyVersion: 2 }, "MEMORY_UNSUPPORTED_POLICY_VERSION"],
  ])("rejects an invalid %s", (_label, overrides, code) => {
    expect(() =>
      validateApplyMemoryCandidate({
        ...applyCandidateInput(),
        ...overrides,
      }),
    ).toThrowError(expect.objectContaining({ code }));
  });

  it("applies deterministic creation, reinforcement and conflict decisions", () => {
    const base = {
      confidence: 0.9,
      durability: "LONG_TERM",
      sensitivity: "INTERNAL",
      semanticValueHash: "a".repeat(64),
    } as const;
    expect(
      decideMemoryCandidate(base, {
        activeMemory: null,
        hasIndependentEvidence: false,
        newerDirectEvidence: false,
      }),
    ).toBe("CREATED");
    expect(
      decideMemoryCandidate(base, {
        activeMemory: { semanticValueHash: "a".repeat(64) },
        hasIndependentEvidence: false,
        newerDirectEvidence: false,
      }),
    ).toBe("DUPLICATE");
    expect(
      decideMemoryCandidate(base, {
        activeMemory: { semanticValueHash: "a".repeat(64) },
        hasIndependentEvidence: true,
        newerDirectEvidence: false,
      }),
    ).toBe("REINFORCED");
    expect(
      decideMemoryCandidate(base, {
        activeMemory: { semanticValueHash: "b".repeat(64) },
        hasIndependentEvidence: false,
        newerDirectEvidence: true,
      }),
    ).toBe("SUPERSEDED");
    expect(
      decideMemoryCandidate(base, {
        activeMemory: { semanticValueHash: "b".repeat(64) },
        hasIndependentEvidence: false,
        newerDirectEvidence: false,
      }),
    ).toBe("CONFLICT");
  });

  it("rejects unsafe auto-promotion and low-confidence creation", () => {
    const context = {
      activeMemory: null,
      hasIndependentEvidence: false,
      newerDirectEvidence: false,
    } as const;
    const base = {
      confidence: 0.9,
      durability: "LONG_TERM",
      sensitivity: "INTERNAL",
      semanticValueHash: "a".repeat(64),
    } as const;
    expect(
      decideMemoryCandidate({ ...base, sensitivity: "RESTRICTED" }, context),
    ).toBe("REJECTED");
    expect(
      decideMemoryCandidate({ ...base, durability: "SESSION" }, context),
    ).toBe("REJECTED");
    expect(decideMemoryCandidate({ ...base, confidence: 0.74 }, context)).toBe(
      "REJECTED",
    );
    expect(
      decideMemoryCandidate(
        { ...base, confidence: 0.6 },
        {
          activeMemory: { semanticValueHash: "b".repeat(64) },
          hasIndependentEvidence: false,
          newerDirectEvidence: true,
        },
      ),
    ).toBe("REJECTED");
  });

  it("merges summaries incrementally, deterministically, and within bounds", () => {
    const once = mergeConversationSummary(
      "Customer selected WT-102. Viewing time is unresolved.",
      ["Viewing time is unresolved.", "Customer prefers Sunday morning."],
    );
    expect(once).toBe(
      "Customer selected WT-102. Viewing time is unresolved. Customer prefers Sunday morning.",
    );
    expect(
      mergeConversationSummary(once, ["Customer prefers Sunday morning."]),
    ).toBe(once);

    const bounded = mergeConversationSummary(
      Array.from({ length: 20 }, (_, index) => `Old fact ${index + 1}.`).join(
        " ",
      ),
      Array.from({ length: 16 }, (_, index) => `New fact ${index + 1}.`),
    );
    expect(bounded.split(". ")).toHaveLength(MAX_CONVERSATION_SUMMARY_FACTS);
    expect(bounded.length).toBeLessThanOrEqual(4_000);
  });

  it("removes only exact superseded summary facts", () => {
    expect(
      removeConversationSummaryFacts(
        "Prefers a home close to the metro. Metro viewing time is unresolved.",
        ["Prefers a home close to the metro."],
      ),
    ).toBe("Metro viewing time is unresolved.");
    expect(
      removeConversationSummaryFacts("Prefers a home close to the metro.", [
        "close to the metro",
      ]),
    ).toBe("Prefers a home close to the metro.");
    expect(
      removeConversationSummaryFacts("Prefers a home close to the metro.", [
        "Prefers a home close to the metro.",
      ]),
    ).toBeNull();
  });

  it("ranks exact entity references before generic memory", () => {
    const generic = record(memoryId("018f3d5e-7b8a-7000-8000-000000000010"), {
      importance: 100,
    });
    const property = record(memoryId("018f3d5e-7b8a-7000-8000-000000000011"), {
      kind: "EPISODIC",
      content: "Previously discussed property WT-102",
      entityType: "PROPERTY",
      entityReference: "WT-102",
      importance: 50,
    });
    const selected = selectActiveMemory([generic, property], {
      contactId: CONTACT_ID,
      entityReferences: ["wt 102"],
      limit: 2,
      now: NOW,
    });
    expect(selected.map((item) => item.memoryId)).toEqual([
      property.memoryId,
      generic.memoryId,
    ]);
  });

  it("filters by query overlap and ranks more relevant memory first", () => {
    const partial = record(memoryId("018f3d5e-7b8a-7000-8000-000000000012"), {
      content: "Prefers homes near the metro",
      importance: 100,
    });
    const stronger = record(memoryId("018f3d5e-7b8a-7000-8000-000000000013"), {
      content: "Previously selected a property near the metro",
      importance: 10,
    });
    const unrelated = record(memoryId("018f3d5e-7b8a-7000-8000-000000000014"), {
      content: "Purchase timeline is before December",
    });

    const selected = selectActiveMemory([partial, unrelated, stronger], {
      contactId: CONTACT_ID,
      entityReferences: [],
      query: "selected property near metro",
      limit: 10,
      now: NOW,
    });

    expect(selected.map((item) => item.memoryId)).toEqual([
      stronger.memoryId,
      partial.memoryId,
    ]);
  });

  it("returns no memory when a supplied query has no overlap", () => {
    const selected = selectActiveMemory(
      [record(memoryId("018f3d5e-7b8a-7000-8000-000000000015"))],
      {
        contactId: CONTACT_ID,
        entityReferences: [],
        query: "refund cancellation window",
        limit: 10,
        now: NOW,
      },
    );

    expect(selected).toEqual([]);
  });

  it("keeps an exact entity match ahead of query-only relevance", () => {
    const entity = record(memoryId("018f3d5e-7b8a-7000-8000-000000000016"), {
      content: "Customer asked for a follow-up",
      entityType: "PROPERTY",
      entityReference: "WT-102",
      importance: 1,
    });
    const queryOnly = record(memoryId("018f3d5e-7b8a-7000-8000-000000000017"), {
      content: "Selected property near metro with Sunday viewing",
      importance: 100,
    });

    const selected = selectActiveMemory([queryOnly, entity], {
      contactId: CONTACT_ID,
      entityReferences: ["wt 102"],
      query: "selected property Sunday viewing",
      limit: 10,
      now: NOW,
    });

    expect(selected.map((item) => item.memoryId)).toEqual([
      entity.memoryId,
      queryOnly.memoryId,
    ]);
  });

  it("uses the memory ID as a deterministic final tie-breaker", () => {
    const first = record(memoryId("018f3d5e-7b8a-7000-8000-000000000018"), {
      content: "Metro preference",
    });
    const second = record(memoryId("018f3d5e-7b8a-7000-8000-000000000019"), {
      content: "Metro preference",
    });
    const request = {
      contactId: CONTACT_ID,
      entityReferences: [],
      query: "metro preference",
      limit: 10,
      now: NOW,
    } as const;

    expect(
      selectActiveMemory([second, first], request).map((item) => item.memoryId),
    ).toEqual([first.memoryId, second.memoryId]);
    expect(
      selectActiveMemory([first, second], request).map((item) => item.memoryId),
    ).toEqual([first.memoryId, second.memoryId]);
  });

  it("rejects a query without searchable text", () => {
    expect(() =>
      selectActiveMemory([], {
        contactId: CONTACT_ID,
        entityReferences: [],
        query: "   --   ",
        limit: 10,
        now: NOW,
      }),
    ).toThrowError(expect.objectContaining({ code: "MEMORY_INVALID_QUERY" }));
  });

  it("excludes expired and superseded records", () => {
    const active = record(memoryId("018f3d5e-7b8a-7000-8000-000000000020"));
    const expired = record(memoryId("018f3d5e-7b8a-7000-8000-000000000021"), {
      expiresAt: new Date("2026-08-30T00:00:00.000Z"),
    });
    const superseded = record(
      memoryId("018f3d5e-7b8a-7000-8000-000000000022"),
      { status: "SUPERSEDED" },
    );
    expect(
      selectActiveMemory([expired, superseded, active], {
        contactId: CONTACT_ID,
        entityReferences: [],
        limit: 10,
        now: NOW,
      }),
    ).toEqual([active]);
  });
});
