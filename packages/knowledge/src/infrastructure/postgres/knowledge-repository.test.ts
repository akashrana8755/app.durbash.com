import { describe, expect, it } from "vitest";

import {
  agentId,
  agentRunId,
  knowledgeBaseId,
  knowledgeChunkId,
  knowledgeSourceId,
  knowledgeVersionId,
  retrievalRunId,
  workspaceId,
} from "@durbash/shared";

import type { KnowledgeRetrievalTrace } from "../../application/ports/knowledge-repository.js";
import {
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_NINE_FUSION_VERSION,
  PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_NINE_RERANKER_VERSION,
} from "../../domain/knowledge.js";
import {
  assertIdempotentTrace,
  parseKnowledgeSensitivity,
} from "./knowledge-repository.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000301");
const CHUNK_ID = knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000302");

function trace(): KnowledgeRetrievalTrace {
  const request = {
    retrievalRunId: retrievalRunId("018f3d5e-7b8a-7000-8000-000000000303"),
    agentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000304"),
    agentId: agentId("018f3d5e-7b8a-7000-8000-000000000305"),
    knowledgeBaseId: knowledgeBaseId("018f3d5e-7b8a-7000-8000-000000000306"),
    retrievalPolicyVersion: 2,
    query: "  semantic   replay  ",
    limit: 1,
    minimumScore: 0.7,
  } as const;
  return {
    request,
    retrievalStrategy: "HYBRID",
    pipelineVersion: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
    embeddingModelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
    embeddingDimensions: 96,
    queryEmbeddingHash: "a".repeat(64),
    embeddingFailureCode: null,
    lexicalCandidateCount: 0,
    semanticCandidateCount: 1,
    mergedCandidateCount: 1,
    fusionVersion: PHASE_NINE_FUSION_VERSION,
    rerankerVersion: PHASE_NINE_RERANKER_VERSION,
    candidates: [
      {
        chunk: {
          workspaceId: WORKSPACE_ID,
          chunkId: CHUNK_ID,
          knowledgeBaseId: request.knowledgeBaseId,
          sourceId: knowledgeSourceId("018f3d5e-7b8a-7000-8000-000000000307"),
          versionId: knowledgeVersionId("018f3d5e-7b8a-7000-8000-000000000308"),
          sourceTitle: "Replay evidence",
          chunkIndex: 0,
          content: "Semantic replay evidence.",
          authority: "APPROVED",
          sensitivity: "INTERNAL",
          claimKey: null,
          claimValue: null,
        },
        lexicalRank: null,
        lexicalScore: null,
        semanticRank: 1,
        semanticScore: 0.8,
        fusionScore: 0.016393442623,
        score: 0.6,
        matchedTerms: [],
      },
    ],
    result: {
      kind: "NO_RELIABLE_EVIDENCE",
      retrievalRunId: request.retrievalRunId,
    },
  };
}

function existingRun() {
  const value = trace();
  return {
    agent_run_id: value.request.agentRunId,
    agent_id: value.request.agentId,
    knowledge_base_id: value.request.knowledgeBaseId,
    query_text: value.request.query,
    normalized_query: "semantic replay",
    retrieval_policy_version: 2,
    retrieval_strategy: value.retrievalStrategy,
    pipeline_version: value.pipelineVersion,
    embedding_model_version: value.embeddingModelVersion,
    embedding_dimensions: value.embeddingDimensions,
    query_embedding_hash: value.queryEmbeddingHash,
    embedding_failure_code: value.embeddingFailureCode,
    minimum_score: value.request.minimumScore,
    lexical_candidate_count: value.lexicalCandidateCount,
    semantic_candidate_count: value.semanticCandidateCount,
    merged_candidate_count: value.mergedCandidateCount,
    fusion_version: value.fusionVersion,
    reranker_version: value.rerankerVersion,
    status: value.result.kind,
    max_results: value.request.limit,
    result_count: 0,
  };
}

function existingCandidate() {
  const candidate = trace().candidates[0]!;
  return {
    chunk_id: candidate.chunk.chunkId,
    rank: 1,
    lexical_rank: candidate.lexicalRank,
    lexical_score: candidate.lexicalScore,
    semantic_rank: candidate.semanticRank,
    semantic_score: candidate.semanticScore,
    fusion_score: candidate.fusionScore,
    score: candidate.score,
    selected: false,
    exclusion_reason: "BELOW_MINIMUM_SCORE",
  };
}

describe("PostgresKnowledgeRepository retrieval replay integrity", () => {
  it("accepts only the closed persisted Knowledge sensitivity vocabulary", () => {
    expect(
      ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"].map((value) =>
        parseKnowledgeSensitivity(value),
      ),
    ).toEqual(["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"]);

    for (const value of ["TOP_SECRET", "restricted", "", null, 1]) {
      expect(() => parseKnowledgeSensitivity(value)).toThrowError(
        expect.objectContaining({
          code: "KNOWLEDGE_INVALID_PERSISTED_SENSITIVITY",
          retryable: false,
        }),
      );
    }
  });

  it("accepts an exact run and candidate replay", () => {
    expect(() =>
      assertIdempotentTrace(existingRun(), [existingCandidate()], trace()),
    ).not.toThrow();
  });

  it("rejects a same-count replay whose candidate evidence changed", () => {
    expect(() =>
      assertIdempotentTrace(
        existingRun(),
        [
          {
            ...existingCandidate(),
            chunk_id: "018f3d5e-7b8a-7000-8000-000000000399",
          },
        ],
        trace(),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "KNOWLEDGE_RETRIEVAL_IDEMPOTENCY_CONFLICT",
      }),
    );
  });

  it("rejects a replay with a different result limit or candidate score", () => {
    expect(() =>
      assertIdempotentTrace(
        { ...existingRun(), max_results: 2 },
        [existingCandidate()],
        trace(),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "KNOWLEDGE_RETRIEVAL_IDEMPOTENCY_CONFLICT",
      }),
    );
    expect(() =>
      assertIdempotentTrace(
        existingRun(),
        [{ ...existingCandidate(), score: 0.61 }],
        trace(),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "KNOWLEDGE_RETRIEVAL_IDEMPOTENCY_CONFLICT",
      }),
    );
  });

  it("rejects a replay with a different persisted minimum score", () => {
    expect(() =>
      assertIdempotentTrace(
        { ...existingRun(), minimum_score: 0.71 },
        [existingCandidate()],
        trace(),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "KNOWLEDGE_RETRIEVAL_IDEMPOTENCY_CONFLICT",
      }),
    );
  });
});
