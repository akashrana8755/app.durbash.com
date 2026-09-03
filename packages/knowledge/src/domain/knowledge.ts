import type {
  AgentId,
  AgentRunId,
  KnowledgeBaseId,
  KnowledgeChunkId,
  KnowledgeSourceId,
  KnowledgeVersionId,
  RetrievalRunId,
  WorkspaceId,
} from "@durbash/shared";

export const PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION =
  "phase9-hybrid-retrieval-v2";
export const PHASE_NINE_EMBEDDING_MODEL_VERSION =
  "durbash-local-hash-embedding-v1";
export const PHASE_NINE_FUSION_VERSION = "rrf-k60-v1";
export const PHASE_NINE_RERANKER_VERSION = "phase9-evidence-reranker-v1";
export const PHASE_NINE_EMBEDDING_DIMENSIONS = 96;
export const PHASE_NINE_RETRIEVAL_POLICY_VERSION = 2;

export const LEGACY_KNOWLEDGE_PIPELINE_VERSION = "phase1-knowledge-pipeline-v1";
export const LEGACY_KNOWLEDGE_RERANKER_VERSION =
  "phase1-approved-lexical-reranker-v1";

export type KnowledgeSourceType = "TEXT" | "MARKDOWN" | "PDF" | "MANUAL_FAQ";
export type KnowledgeSourceStatus = "ACTIVE" | "ARCHIVED";
export type KnowledgeSensitivity =
  "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";
export type KnowledgeDocumentStatus =
  "DRAFT" | "PROCESSING" | "READY" | "FAILED" | "ARCHIVED";
export type KnowledgeAuthority = "APPROVED" | "INTERNAL_REFERENCE";
export type KnowledgeRetrievalStrategy =
  "LEXICAL" | "HYBRID" | "LEXICAL_FALLBACK";
export type KnowledgeEmbeddingFailureCode =
  "EMBEDDING_DISABLED" | "EMBEDDING_FAILED" | "EMBEDDING_INDEX_UNAVAILABLE";
export type KnowledgeEmbeddingPurpose = "QUERY" | "CHUNK";

export interface KnowledgeBase {
  readonly workspaceId: WorkspaceId;
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly name: string;
  readonly status: "ACTIVE" | "ARCHIVED";
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface KnowledgeSource {
  readonly workspaceId: WorkspaceId;
  readonly sourceId: KnowledgeSourceId;
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly sourceType: KnowledgeSourceType;
  readonly title: string;
  readonly status: KnowledgeSourceStatus;
  readonly sensitivity: KnowledgeSensitivity;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface KnowledgeDocumentVersion {
  readonly workspaceId: WorkspaceId;
  readonly versionId: KnowledgeVersionId;
  readonly sourceId: KnowledgeSourceId;
  readonly ordinal: number;
  readonly contentHash: string;
  readonly status: KnowledgeDocumentStatus;
  readonly createdAt: Date;
}

export interface KnowledgeChunk {
  readonly workspaceId: WorkspaceId;
  readonly chunkId: KnowledgeChunkId;
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly sourceId: KnowledgeSourceId;
  readonly versionId: KnowledgeVersionId;
  readonly sourceTitle: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly authority: KnowledgeAuthority;
  readonly sensitivity: KnowledgeSensitivity;
  readonly claimKey: string | null;
  readonly claimValue: string | null;
}

export interface ScoredKnowledgeChunk {
  readonly chunk: KnowledgeChunk;
  readonly lexicalRank: number | null;
  readonly lexicalScore: number | null;
  readonly semanticRank: number | null;
  readonly semanticScore: number | null;
  readonly fusionScore: number;
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

export interface KnowledgeChannelCandidate {
  readonly chunk: KnowledgeChunk;
  readonly score: number;
}

export interface KnowledgeEmbedding {
  readonly purpose: KnowledgeEmbeddingPurpose;
  readonly modelVersion: string;
  readonly dimensions: number;
  /** SHA-256 of the unmodified input string using @durbash/shared canonical JSON. */
  readonly contentHash: string;
  readonly values: readonly number[];
}

export interface KnowledgeEmbeddingRequest {
  readonly purpose: KnowledgeEmbeddingPurpose;
  readonly text: string;
}

export type KnowledgeEmbeddingResult =
  | {
      readonly kind: "AVAILABLE";
      readonly embedding: KnowledgeEmbedding;
    }
  | {
      readonly kind: "UNAVAILABLE";
      readonly failureCode: KnowledgeEmbeddingFailureCode;
    };

export interface KnowledgeEvidence {
  readonly chunkId: KnowledgeChunkId;
  readonly sourceId: KnowledgeSourceId;
  readonly versionId: KnowledgeVersionId;
  readonly sourceTitle: string;
  readonly chunkIndex: number;
  readonly excerpt: string;
  readonly score: number;
  readonly lexicalRank: number | null;
  readonly lexicalScore: number | null;
  readonly semanticRank: number | null;
  readonly semanticScore: number | null;
  readonly fusionScore: number;
  readonly authority: KnowledgeAuthority;
  readonly sensitivity: KnowledgeSensitivity;
  /** Structured claim metadata is propagated so downstream context can
   * preserve and gate on conflicts without parsing evidence text. */
  readonly claimKey: string | null;
  readonly claimValue: string | null;
}

export type KnowledgeSearchResult =
  | {
      readonly kind: "FOUND";
      readonly retrievalRunId: RetrievalRunId;
      readonly evidence: readonly KnowledgeEvidence[];
    }
  | {
      readonly kind: "NO_RELIABLE_EVIDENCE";
      readonly retrievalRunId: RetrievalRunId;
    }
  | {
      readonly kind: "KNOWLEDGE_CONFLICT";
      readonly retrievalRunId: RetrievalRunId;
      readonly evidence: readonly KnowledgeEvidence[];
      readonly conflictKeys: readonly string[];
    };

export interface SearchKnowledgeRequest {
  readonly retrievalRunId: RetrievalRunId;
  readonly agentRunId: AgentRunId;
  readonly agentId: AgentId;
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly retrievalPolicyVersion: number;
  readonly query: string;
  readonly limit: number;
  readonly minimumScore: number;
}

export interface ChunkDraft {
  readonly chunkIndex: number;
  readonly content: string;
}
