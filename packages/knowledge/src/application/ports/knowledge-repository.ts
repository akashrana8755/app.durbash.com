import type { TenantScope } from "@durbash/shared";

import type {
  KnowledgeChannelCandidate,
  KnowledgeEmbedding,
  KnowledgeEmbeddingFailureCode,
  KnowledgeRetrievalStrategy,
  KnowledgeSearchResult,
  ScoredKnowledgeChunk,
  SearchKnowledgeRequest,
} from "../../domain/knowledge.js";

export interface PermittedKnowledgeQuery {
  readonly agentId: SearchKnowledgeRequest["agentId"];
  readonly knowledgeBaseId: SearchKnowledgeRequest["knowledgeBaseId"];
  readonly query: string;
  readonly terms: readonly string[];
  readonly candidateLimit: number;
  readonly retrievalPolicyVersion: number;
  readonly queryEmbedding: KnowledgeEmbedding | null;
}

export type KnowledgeSemanticCandidateChannel =
  | { readonly kind: "NOT_REQUESTED" }
  | {
      readonly kind: "AVAILABLE";
      readonly candidates: readonly KnowledgeChannelCandidate[];
    }
  | {
      readonly kind: "UNAVAILABLE";
      readonly failureCode: KnowledgeEmbeddingFailureCode;
    };

export interface KnowledgeCandidateChannels {
  readonly lexicalCandidates: readonly KnowledgeChannelCandidate[];
  readonly semantic: KnowledgeSemanticCandidateChannel;
}

export interface KnowledgeRetrievalTrace {
  readonly request: SearchKnowledgeRequest;
  readonly retrievalStrategy: KnowledgeRetrievalStrategy;
  readonly pipelineVersion: string;
  readonly embeddingModelVersion: string | null;
  readonly embeddingDimensions: number | null;
  readonly queryEmbeddingHash: string | null;
  readonly embeddingFailureCode: KnowledgeEmbeddingFailureCode | null;
  readonly lexicalCandidateCount: number;
  readonly semanticCandidateCount: number;
  readonly mergedCandidateCount: number;
  readonly fusionVersion: string | null;
  readonly rerankerVersion: string;
  readonly candidates: readonly ScoredKnowledgeChunk[];
  readonly result: KnowledgeSearchResult;
}

export interface KnowledgeRepository {
  searchPermittedReadyChunks(
    scope: TenantScope,
    query: PermittedKnowledgeQuery,
  ): Promise<KnowledgeCandidateChannels>;
  recordRetrieval(
    scope: TenantScope,
    trace: KnowledgeRetrievalTrace,
  ): Promise<void>;
}
