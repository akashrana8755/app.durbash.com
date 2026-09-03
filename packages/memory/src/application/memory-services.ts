import {
  applicationFailure,
  type ContactId,
  type ConversationId,
  type TenantScope,
} from "@durbash/shared";

import {
  selectActiveMemory,
  validateApplyMemoryCandidate,
  validateMemorySelectionRequest,
  validateConversationSummary,
  validateMemoryCandidate,
} from "../domain/memory-rules.js";
import type {
  ApplyMemoryCandidateInput,
  ConversationSummary,
  MemoryCandidate,
  MemoryRecord,
  MemorySelectionRequest,
  ProposeMemoryCandidateInput,
} from "../domain/memory.js";
import type {
  ApplyMemoryCandidateResult,
  MemoryRepository,
  UpsertConversationSummaryInput,
} from "./ports/memory-repository.js";

export class SelectActiveMemory {
  constructor(private readonly repository: MemoryRepository) {}

  async execute(
    scope: TenantScope,
    request: MemorySelectionRequest,
  ): Promise<readonly MemoryRecord[]> {
    const validated = validateMemorySelectionRequest(request);
    const entityReferences =
      validated.entityReferences.map(canonicalSearchText);
    const queryTerms =
      validated.query === undefined ? [] : tokenizeSearchText(validated.query);
    const records = await this.repository.listActive(scope, {
      contactId: validated.contactId,
      now: validated.now,
      entityReferences,
      queryTerms,
      candidateLimit: Math.min(Math.max(validated.limit * 5, 20), 100),
    });
    return selectActiveMemory(records, validated);
  }
}

function tokenizeSearchText(value: string): readonly string[] {
  return [
    ...new Set(
      value
        .normalize("NFKC")
        .toLocaleLowerCase("en-US")
        .match(/[\p{L}\p{N}]+/gu) ?? [],
    ),
  ];
}

function canonicalSearchText(value: string): string {
  return tokenizeSearchText(value).join(" ");
}

export class ListMemoryCandidates {
  constructor(private readonly repository: MemoryRepository) {}

  execute(
    scope: TenantScope,
    contactId: ContactId,
    limit: number,
  ): Promise<readonly MemoryCandidate[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw applicationFailure({
        code: "MEMORY_INVALID_LIMIT",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The candidate list limit must be between 1 and 100",
      });
    }
    return this.repository.listCandidates(scope, contactId, limit);
  }
}

export class ProposeMemoryCandidate {
  constructor(
    private readonly repository: MemoryRepository,
    private readonly now: () => Date,
  ) {}

  async execute(
    scope: TenantScope,
    input: ProposeMemoryCandidateInput,
  ): Promise<{
    readonly outcome: "CREATED" | "DUPLICATE";
    readonly candidate: MemoryCandidate;
  }> {
    const validated = validateMemoryCandidate(input);
    const existing = await this.repository.findEquivalent(
      scope,
      input.contactId,
      validated.normalizedKey,
    );
    if (existing !== null) {
      if ("candidateId" in existing) {
        return { outcome: "DUPLICATE", candidate: existing };
      }
      throw applicationFailure({
        code: "MEMORY_ALREADY_CURATED",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "Equivalent relationship context is already active",
        details: { memoryId: existing.memoryId },
      });
    }

    const candidate: MemoryCandidate = {
      workspaceId: scope.workspaceId,
      candidateId: validated.candidateId,
      contactId: validated.contactId,
      conversationId: validated.conversationId,
      sourceAgentRunId: validated.sourceAgentRunId,
      proposedKind: validated.proposedKind,
      proposedContent: validated.proposedContent,
      entityType: validated.entityType,
      entityReference: validated.entityReference,
      normalizedKey: validated.normalizedKey,
      semanticKey: validated.semanticKey,
      semanticValueHash: validated.semanticValueHash,
      confidence: validated.confidence,
      importance: validated.importance,
      durability: validated.durability,
      sensitivity: validated.sensitivity,
      extractionReason: validated.extractionReason,
      policyVersion: validated.policyVersion,
      evidence: validated.evidence,
      status: "CANDIDATE",
      decisionReason: null,
      rejectionReason: null,
      createdAt: this.now(),
    };
    const result = await this.repository.createCandidate(scope, candidate);
    return {
      outcome: result.kind === "CREATED" ? "CREATED" : "DUPLICATE",
      candidate: result.candidate,
    };
  }
}

export class ApplyMemoryCandidate {
  constructor(
    private readonly repository: MemoryRepository,
    private readonly now: () => Date,
  ) {}

  execute(
    scope: TenantScope,
    input: ApplyMemoryCandidateInput,
  ): Promise<ApplyMemoryCandidateResult> {
    const validated = validateApplyMemoryCandidate(input);
    const createdAt = this.now();
    if (Number.isNaN(createdAt.getTime())) {
      throw applicationFailure({
        code: "MEMORY_INVALID_TIMESTAMP",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The memory candidate timestamp is invalid",
      });
    }
    const candidate: MemoryCandidate = {
      workspaceId: scope.workspaceId,
      candidateId: validated.candidateId,
      contactId: validated.contactId,
      conversationId: validated.conversationId,
      sourceAgentRunId: validated.sourceAgentRunId,
      proposedKind: validated.proposedKind,
      proposedContent: validated.proposedContent,
      entityType: validated.entityType,
      entityReference: validated.entityReference,
      normalizedKey: validated.normalizedKey,
      semanticKey: validated.semanticKey,
      semanticValueHash: validated.semanticValueHash,
      confidence: validated.confidence,
      importance: validated.importance,
      durability: validated.durability,
      sensitivity: validated.sensitivity,
      extractionReason: validated.extractionReason,
      policyVersion: validated.policyVersion,
      evidence: validated.evidence,
      status: "CANDIDATE",
      decisionReason: null,
      rejectionReason: null,
      createdAt,
    };
    return this.repository.applyCandidate(scope, candidate);
  }
}

export class GetConversationSummary {
  constructor(private readonly repository: MemoryRepository) {}

  execute(
    scope: TenantScope,
    conversationId: ConversationId,
  ): Promise<ConversationSummary | null> {
    return this.repository.getConversationSummary(scope, conversationId);
  }
}

export class UpsertConversationSummary {
  constructor(private readonly repository: MemoryRepository) {}

  execute(
    scope: TenantScope,
    input: UpsertConversationSummaryInput,
  ): Promise<ConversationSummary> {
    const summary = validateConversationSummary(
      input.summary,
      input.throughSequence,
    );
    return this.repository
      .upsertConversationSummary(scope, { ...input, summary })
      .then((result) => {
        if (result.kind === "VERSION_CONFLICT") {
          throw applicationFailure({
            code: "MEMORY_SUMMARY_VERSION_CONFLICT",
            category: "CONFLICT",
            retryable: false,
            safeMessage:
              "The conversation summary changed before it could be updated",
            details: { actualVersion: result.actualVersion },
          });
        }
        return result.summary;
      });
  }
}
