import type {
  AgentRunId,
  ContactId,
  ConversationId,
  TenantScope,
} from "@durbash/shared";

import type {
  ConversationSummary,
  MemoryCandidate,
  MemoryCandidateDecisionCode,
  MemoryRecord,
} from "../../domain/memory.js";

export interface ActiveMemoryQuery {
  readonly contactId: ContactId;
  readonly now: Date;
  /** Canonical entity references used by the database relevance prefilter. */
  readonly entityReferences: readonly string[];
  /** Normalized alphanumeric terms used by the database relevance prefilter. */
  readonly queryTerms: readonly string[];
  /** Hard upper bound on rows returned to the in-memory deterministic ranker. */
  readonly candidateLimit: number;
}

export type CreateMemoryCandidateResult =
  | { readonly kind: "CREATED"; readonly candidate: MemoryCandidate }
  | { readonly kind: "DUPLICATE"; readonly candidate: MemoryCandidate };

export type ApplyMemoryCandidateOutcome = MemoryCandidateDecisionCode;

export interface ApplyMemoryCandidateResult {
  readonly outcome: ApplyMemoryCandidateOutcome;
  readonly candidate: MemoryCandidate;
  /** Accepted or already represented active record, when one exists. */
  readonly memory: MemoryRecord | null;
  /** Previous record ID for a SUPERSEDED result. */
  readonly supersededMemoryId: MemoryRecord["memoryId"] | null;
  /**
   * Previous record for a SUPERSEDED result. This remains an application-only
   * value so summary consolidation can remove the exact obsolete fact without
   * exposing its content in traces or events.
   */
  readonly supersededMemory: MemoryRecord | null;
}

export interface UpsertConversationSummaryInput {
  readonly conversationId: ConversationId;
  readonly summary: string;
  readonly throughSequence: number;
  readonly expectedVersion: number | null;
  readonly sourceAgentRunId: AgentRunId | null;
}

export type UpsertConversationSummaryResult =
  | { readonly kind: "APPLIED"; readonly summary: ConversationSummary }
  | { readonly kind: "VERSION_CONFLICT"; readonly actualVersion: number };

export interface MemoryRepository {
  listActive(
    scope: TenantScope,
    query: ActiveMemoryQuery,
  ): Promise<readonly MemoryRecord[]>;
  listCandidates(
    scope: TenantScope,
    contactId: ContactId,
    limit: number,
  ): Promise<readonly MemoryCandidate[]>;
  findEquivalent(
    scope: TenantScope,
    contactId: ContactId,
    normalizedKey: string,
  ): Promise<MemoryRecord | MemoryCandidate | null>;
  createCandidate(
    scope: TenantScope,
    candidate: MemoryCandidate,
  ): Promise<CreateMemoryCandidateResult>;
  /**
   * Atomically appends and decides a Phase 3 candidate. The implementation is
   * the transaction boundary for idempotency, semantic-key serialization,
   * record lifecycle, and evidence lineage.
   */
  applyCandidate(
    scope: TenantScope,
    candidate: MemoryCandidate,
  ): Promise<ApplyMemoryCandidateResult>;
  getConversationSummary(
    scope: TenantScope,
    conversationId: ConversationId,
  ): Promise<ConversationSummary | null>;
  upsertConversationSummary(
    scope: TenantScope,
    input: UpsertConversationSummaryInput,
  ): Promise<UpsertConversationSummaryResult>;
}
