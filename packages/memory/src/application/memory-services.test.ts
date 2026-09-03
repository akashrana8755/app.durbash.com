import {
  agentRunId,
  contactId,
  conversationId,
  createTenantScope,
  memoryCandidateId,
  messageId,
  principalId,
  workspaceId,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import type {
  ApplyMemoryCandidateInput,
  MemoryCandidate,
} from "../domain/memory.js";
import { ApplyMemoryCandidate } from "./memory-services.js";
import type { MemoryRepository } from "./ports/memory-repository.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const NOW = new Date("2026-09-01T12:00:00.000Z");
const SCOPE = createTenantScope({
  workspaceId: WORKSPACE_ID,
  principalId: principalId("018f3d5e-7b8a-7000-8000-000000000002"),
});

function input(
  overrides: Partial<ApplyMemoryCandidateInput> = {},
): ApplyMemoryCandidateInput {
  const evidenceMessageId = messageId("018f3d5e-7b8a-7000-8000-000000000008");
  return {
    candidateId: memoryCandidateId("018f3d5e-7b8a-7000-8000-000000000003"),
    contactId: contactId("018f3d5e-7b8a-7000-8000-000000000004"),
    conversationId: conversationId("018f3d5e-7b8a-7000-8000-000000000005"),
    sourceAgentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000006"),
    proposedKind: "SEMANTIC_RELATIONSHIP",
    proposedContent: "Customer prefers a quiet neighborhood",
    entityType: null,
    entityReference: null,
    semanticKey: "preference.location.noise",
    semanticValueHash: "a".repeat(64),
    confidence: 0.95,
    importance: 65,
    durability: "LONG_TERM",
    sensitivity: "RESTRICTED",
    extractionReason: "DIRECT_CUSTOMER_PREFERENCE",
    policyVersion: 1,
    evidence: {
      type: "MESSAGE",
      id: evidenceMessageId,
      messageId: evidenceMessageId,
    },
    ...overrides,
  };
}

function fakeRepository(applied: MemoryCandidate[]): MemoryRepository {
  return {
    listActive: async () => [],
    listCandidates: async () => [],
    findEquivalent: async () => null,
    createCandidate: async (_scope, candidate) => ({
      kind: "CREATED",
      candidate,
    }),
    applyCandidate: async (_scope, candidate) => {
      applied.push(candidate);
      const rejected: MemoryCandidate = {
        ...candidate,
        status: "REJECTED",
        decisionReason: "REJECTED",
        rejectionReason: "REJECTED",
      };
      return {
        outcome: "REJECTED",
        candidate: rejected,
        memory: null,
        supersededMemoryId: null,
        supersededMemory: null,
      };
    },
    getConversationSummary: async () => null,
    upsertConversationSummary: async () => ({
      kind: "VERSION_CONFLICT",
      actualVersion: 0,
    }),
  };
}

describe("ApplyMemoryCandidate", () => {
  it("validates, normalizes, and delegates policy decisions transactionally", async () => {
    const applied: MemoryCandidate[] = [];
    const service = new ApplyMemoryCandidate(
      fakeRepository(applied),
      () => NOW,
    );

    const result = await service.execute(SCOPE, {
      ...input(),
      proposedContent: "  Customer prefers a quiet neighborhood  ",
    });

    expect(result.outcome).toBe("REJECTED");
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      proposedContent: "Customer prefers a quiet neighborhood",
      normalizedKey: `preference.location.noise:${"a".repeat(64)}`,
      status: "CANDIDATE",
      decisionReason: null,
      createdAt: NOW,
    });
  });

  it("does not reach persistence for structurally invalid input", async () => {
    const applied: MemoryCandidate[] = [];
    const service = new ApplyMemoryCandidate(
      fakeRepository(applied),
      () => NOW,
    );

    expect(() =>
      service.execute(SCOPE, input({ semanticKey: "not stable" })),
    ).toThrowError(
      expect.objectContaining({ code: "MEMORY_INVALID_SEMANTIC_KEY" }),
    );
    expect(applied).toEqual([]);
  });
});
