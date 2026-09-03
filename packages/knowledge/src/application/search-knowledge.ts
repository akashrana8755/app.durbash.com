import type { TenantScope } from "@durbash/shared";

import {
  fuseKnowledgeCandidateChannels,
  scoreKnowledgeChunks,
  selectKnowledgeEvidence,
  validateKnowledgeSearchRequest,
} from "../domain/knowledge-rules.js";
import {
  LEGACY_KNOWLEDGE_PIPELINE_VERSION,
  LEGACY_KNOWLEDGE_RERANKER_VERSION,
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_NINE_FUSION_VERSION,
  PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_NINE_RERANKER_VERSION,
  PHASE_NINE_RETRIEVAL_POLICY_VERSION,
} from "../domain/knowledge.js";
import {
  hashKnowledgeEmbedding,
  validateKnowledgeEmbedding,
} from "../domain/knowledge-embedding-rules.js";
import type {
  KnowledgeEmbedding,
  KnowledgeEmbeddingFailureCode,
  KnowledgeRetrievalStrategy,
  KnowledgeSearchResult,
  ScoredKnowledgeChunk,
  SearchKnowledgeRequest,
} from "../domain/knowledge.js";
import type { KnowledgeEmbeddingProvider } from "./ports/knowledge-embedding-provider.js";
import type {
  KnowledgeCandidateChannels,
  KnowledgeRepository,
} from "./ports/knowledge-repository.js";

interface RetrievalExecution {
  readonly strategy: KnowledgeRetrievalStrategy;
  readonly candidates: readonly ScoredKnowledgeChunk[];
  readonly embeddingFailureCode: KnowledgeEmbeddingFailureCode | null;
  readonly semanticCandidateCount: number;
  readonly fusionVersion: string | null;
  readonly rerankerVersion: string;
}

export class SearchKnowledge {
  constructor(
    private readonly repository: KnowledgeRepository,
    private readonly embeddingProvider?: KnowledgeEmbeddingProvider,
  ) {}

  async execute(
    scope: TenantScope,
    request: SearchKnowledgeRequest,
  ): Promise<KnowledgeSearchResult> {
    const terms = validateKnowledgeSearchRequest(request);
    const candidateLimit = Math.min(Math.max(request.limit * 5, 20), 100);
    const phaseNine =
      request.retrievalPolicyVersion === PHASE_NINE_RETRIEVAL_POLICY_VERSION;
    const embeddingResult = phaseNine
      ? await this.createQueryEmbedding(request.query.trim())
      : null;
    const queryEmbedding =
      embeddingResult?.kind === "AVAILABLE" ? embeddingResult.embedding : null;
    if (queryEmbedding !== null) {
      validateKnowledgeEmbedding(queryEmbedding, "QUERY", request.query.trim());
    }
    const channels = await this.repository.searchPermittedReadyChunks(scope, {
      agentId: request.agentId,
      knowledgeBaseId: request.knowledgeBaseId,
      query: request.query.trim(),
      terms,
      candidateLimit,
      retrievalPolicyVersion: request.retrievalPolicyVersion,
      queryEmbedding,
    });
    const execution = resolveRetrievalExecution(
      request,
      channels,
      embeddingResult,
      candidateLimit,
    );
    const result = selectKnowledgeEvidence(request, execution.candidates);
    await this.repository.recordRetrieval(scope, {
      request,
      retrievalStrategy: execution.strategy,
      pipelineVersion: phaseNine
        ? PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION
        : LEGACY_KNOWLEDGE_PIPELINE_VERSION,
      embeddingModelVersion: phaseNine
        ? PHASE_NINE_EMBEDDING_MODEL_VERSION
        : null,
      embeddingDimensions: phaseNine ? PHASE_NINE_EMBEDDING_DIMENSIONS : null,
      queryEmbeddingHash:
        queryEmbedding === null ? null : hashKnowledgeEmbedding(queryEmbedding),
      embeddingFailureCode: execution.embeddingFailureCode,
      lexicalCandidateCount: channels.lexicalCandidates.length,
      semanticCandidateCount: execution.semanticCandidateCount,
      mergedCandidateCount: execution.candidates.length,
      fusionVersion: execution.fusionVersion,
      rerankerVersion: execution.rerankerVersion,
      candidates: execution.candidates,
      result,
    });
    return result;
  }

  private async createQueryEmbedding(query: string): Promise<
    | Awaited<ReturnType<KnowledgeEmbeddingProvider["embed"]>>
    | {
        readonly kind: "UNAVAILABLE";
        readonly failureCode: "EMBEDDING_DISABLED";
      }
  > {
    if (this.embeddingProvider === undefined) {
      return { kind: "UNAVAILABLE", failureCode: "EMBEDDING_DISABLED" };
    }
    try {
      return await this.embeddingProvider.embed({
        purpose: "QUERY",
        text: query,
      });
    } catch {
      return { kind: "UNAVAILABLE", failureCode: "EMBEDDING_FAILED" };
    }
  }
}

function resolveRetrievalExecution(
  request: SearchKnowledgeRequest,
  channels: KnowledgeCandidateChannels,
  embeddingResult:
    | { readonly kind: "AVAILABLE"; readonly embedding: KnowledgeEmbedding }
    | {
        readonly kind: "UNAVAILABLE";
        readonly failureCode: KnowledgeEmbeddingFailureCode;
      }
    | null,
  candidateLimit: number,
): RetrievalExecution {
  if (request.retrievalPolicyVersion < PHASE_NINE_RETRIEVAL_POLICY_VERSION) {
    return lexicalExecution(request, channels, "LEXICAL", null);
  }
  if (embeddingResult === null || embeddingResult.kind === "UNAVAILABLE") {
    return lexicalExecution(
      request,
      channels,
      "LEXICAL_FALLBACK",
      embeddingResult?.failureCode ?? "EMBEDDING_DISABLED",
    );
  }
  if (channels.semantic.kind !== "AVAILABLE") {
    return lexicalExecution(
      request,
      channels,
      "LEXICAL_FALLBACK",
      channels.semantic.kind === "UNAVAILABLE"
        ? channels.semantic.failureCode
        : "EMBEDDING_INDEX_UNAVAILABLE",
    );
  }
  const candidates = fuseKnowledgeCandidateChannels(
    request.query,
    channels.lexicalCandidates,
    channels.semantic.candidates,
    candidateLimit,
  );
  return {
    strategy: "HYBRID",
    candidates,
    embeddingFailureCode: null,
    semanticCandidateCount: channels.semantic.candidates.length,
    fusionVersion: PHASE_NINE_FUSION_VERSION,
    rerankerVersion: PHASE_NINE_RERANKER_VERSION,
  };
}

function lexicalExecution(
  request: SearchKnowledgeRequest,
  channels: KnowledgeCandidateChannels,
  strategy: "LEXICAL" | "LEXICAL_FALLBACK",
  embeddingFailureCode: KnowledgeEmbeddingFailureCode | null,
): RetrievalExecution {
  return {
    strategy,
    candidates: scoreKnowledgeChunks(
      channels.lexicalCandidates.map((candidate) => candidate.chunk),
      request.query,
    ),
    embeddingFailureCode,
    semanticCandidateCount:
      channels.semantic.kind === "AVAILABLE"
        ? channels.semantic.candidates.length
        : 0,
    fusionVersion: null,
    rerankerVersion: LEGACY_KNOWLEDGE_RERANKER_VERSION,
  };
}
