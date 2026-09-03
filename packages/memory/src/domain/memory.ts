import type {
  AgentRunId,
  ContactId,
  ConversationId,
  MemoryCandidateId,
  MemoryId,
  MessageId,
  WorkspaceId,
} from "@durbash/shared";

export type MemoryKind = "SUMMARY" | "EPISODIC" | "SEMANTIC_RELATIONSHIP";
export type MemoryCandidateKind = Exclude<MemoryKind, "SUMMARY">;
export type MemoryStatus = "ACTIVE" | "SUPERSEDED" | "RETRACTED" | "EXPIRED";
export type MemorySensitivity =
  "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";
export type MemoryDurability = "SESSION" | "LONG_TERM";
export type MemoryCandidateDecisionCode =
  | "CREATED"
  | "DUPLICATE"
  | "REINFORCED"
  | "SUPERSEDED"
  | "CONFLICT"
  | "REJECTED"
  | "REPLAYED";

export interface MemoryEvidence {
  readonly type: string;
  readonly id: string;
  readonly messageId: MessageId | null;
}

export interface MemoryRecord {
  readonly workspaceId: WorkspaceId;
  readonly memoryId: MemoryId;
  readonly contactId: ContactId;
  readonly kind: MemoryKind;
  readonly content: string;
  /** Stable fact slot. Null only for records created before state policy 1. */
  readonly semanticKey: string | null;
  /** SHA-256 of the normalized semantic value. Null for legacy records. */
  readonly semanticValueHash: string | null;
  readonly status: MemoryStatus;
  readonly confidence: number;
  readonly importance: number;
  readonly sensitivity: MemorySensitivity;
  readonly entityType: string | null;
  readonly entityReference: string | null;
  readonly evidence: readonly MemoryEvidence[];
  readonly sourceAgentRunId: AgentRunId | null;
  readonly supersedesMemoryId: MemoryId | null;
  readonly reinforcementCount: number;
  readonly lastReinforcedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type MemoryCandidateStatus =
  "CANDIDATE" | "ACCEPTED" | "REJECTED" | "DUPLICATE" | "CONFLICT";

export interface MemoryCandidate {
  readonly workspaceId: WorkspaceId;
  readonly candidateId: MemoryCandidateId;
  readonly contactId: ContactId;
  readonly conversationId: ConversationId;
  readonly sourceAgentRunId: AgentRunId;
  readonly proposedKind: MemoryCandidateKind;
  readonly proposedContent: string;
  readonly entityType: string | null;
  readonly entityReference: string | null;
  readonly normalizedKey: string;
  readonly semanticKey: string;
  readonly semanticValueHash: string;
  readonly confidence: number;
  readonly importance: number;
  readonly durability: MemoryDurability;
  readonly sensitivity: MemorySensitivity;
  readonly extractionReason: string;
  readonly policyVersion: number;
  readonly evidence: MemoryEvidence;
  readonly status: MemoryCandidateStatus;
  /** Stable outcome code persisted in memory_candidates.decision_reason. */
  readonly decisionReason: MemoryCandidateDecisionCode | null;
  /** @deprecated Use decisionReason. Retained for the Phase 1 API contract. */
  readonly rejectionReason: string | null;
  readonly createdAt: Date;
}

export interface ConversationSummary {
  readonly workspaceId: WorkspaceId;
  readonly conversationId: ConversationId;
  readonly summary: string;
  readonly throughSequence: number;
  readonly version: number;
  readonly updatedAt: Date;
}

export interface MemorySelectionRequest {
  readonly contactId: ContactId;
  readonly entityReferences: readonly string[];
  readonly query?: string;
  readonly limit: number;
  readonly now: Date;
}

export interface ProposeMemoryCandidateInput {
  readonly candidateId: MemoryCandidateId;
  readonly contactId: ContactId;
  readonly conversationId: ConversationId;
  readonly sourceAgentRunId: AgentRunId;
  readonly proposedKind: MemoryCandidateKind;
  readonly proposedContent: string;
  readonly confidence: number;
  readonly evidence: MemoryEvidence;
  /** Optional Phase 3 metadata; legacy proposals receive deterministic defaults. */
  readonly semanticKey?: string;
  readonly semanticValueHash?: string;
  readonly importance?: number;
  readonly durability?: MemoryDurability;
  readonly sensitivity?: MemorySensitivity;
  readonly extractionReason?: string;
  readonly policyVersion?: number;
  readonly entityType?: string | null;
  readonly entityReference?: string | null;
}

/**
 * Fully classified state-policy candidate. Unlike the legacy proposal contract,
 * every policy and consolidation field is explicit and must be validated.
 */
export interface ApplyMemoryCandidateInput {
  readonly candidateId: MemoryCandidateId;
  readonly contactId: ContactId;
  readonly conversationId: ConversationId;
  readonly sourceAgentRunId: AgentRunId;
  readonly proposedKind: MemoryCandidateKind;
  readonly proposedContent: string;
  readonly entityType: string | null;
  readonly entityReference: string | null;
  readonly semanticKey: string;
  readonly semanticValueHash: string;
  readonly confidence: number;
  readonly importance: number;
  readonly durability: MemoryDurability;
  readonly sensitivity: MemorySensitivity;
  readonly extractionReason: string;
  readonly policyVersion: number;
  readonly evidence: MemoryEvidence;
}
