import {
  agentId,
  agentRunId,
  createTenantScope,
  knowledgeBaseId,
  knowledgeChunkId,
  knowledgeSourceId,
  knowledgeVersionId,
  principalId,
  retrievalRunId,
  sha256,
  workspaceId,
  type KnowledgeChunkId,
  type TenantScope,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  LEGACY_KNOWLEDGE_PIPELINE_VERSION,
  LEGACY_KNOWLEDGE_RERANKER_VERSION,
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_NINE_FUSION_VERSION,
  PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_NINE_RERANKER_VERSION,
  type KnowledgeChunk,
  type KnowledgeEmbeddingRequest,
  type KnowledgeEmbeddingResult,
  type SearchKnowledgeRequest,
} from "../domain/knowledge.js";
import type { KnowledgeEmbeddingProvider } from "./ports/knowledge-embedding-provider.js";
import type {
  KnowledgeCandidateChannels,
  KnowledgeRepository,
  KnowledgeRetrievalTrace,
  PermittedKnowledgeQuery,
} from "./ports/knowledge-repository.js";
import { SearchKnowledge } from "./search-knowledge.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000101");
const BASE_ID = knowledgeBaseId("018f3d5e-7b8a-7000-8000-000000000102");
const SOURCE_ID = knowledgeSourceId("018f3d5e-7b8a-7000-8000-000000000103");
const VERSION_ID = knowledgeVersionId("018f3d5e-7b8a-7000-8000-000000000104");
const SCOPE = createTenantScope({
  workspaceId: WORKSPACE_ID,
  principalId: principalId("018f3d5e-7b8a-7000-8000-000000000105"),
});

class FakeKnowledgeRepository implements KnowledgeRepository {
  channels: KnowledgeCandidateChannels = {
    lexicalCandidates: [],
    semantic: { kind: "NOT_REQUESTED" },
  };
  readonly queries: PermittedKnowledgeQuery[] = [];
  readonly traces: KnowledgeRetrievalTrace[] = [];

  async searchPermittedReadyChunks(
    _scope: TenantScope,
    query: PermittedKnowledgeQuery,
  ): Promise<KnowledgeCandidateChannels> {
    this.queries.push(query);
    return this.channels;
  }

  async recordRetrieval(
    _scope: TenantScope,
    trace: KnowledgeRetrievalTrace,
  ): Promise<void> {
    this.traces.push(trace);
  }
}

class FakeEmbeddingProvider implements KnowledgeEmbeddingProvider {
  readonly requests: KnowledgeEmbeddingRequest[] = [];

  constructor(readonly result: KnowledgeEmbeddingResult) {}

  async embed(
    request: KnowledgeEmbeddingRequest,
  ): Promise<KnowledgeEmbeddingResult> {
    this.requests.push(request);
    return this.result;
  }
}

class ThrowingEmbeddingProvider implements KnowledgeEmbeddingProvider {
  readonly requests: KnowledgeEmbeddingRequest[] = [];

  async embed(
    request: KnowledgeEmbeddingRequest,
  ): Promise<KnowledgeEmbeddingResult> {
    this.requests.push(request);
    throw new Error("simulated embedding provider failure");
  }
}

function request(
  overrides: Partial<SearchKnowledgeRequest> = {},
): SearchKnowledgeRequest {
  return {
    retrievalRunId: retrievalRunId("018f3d5e-7b8a-7000-8000-000000000106"),
    agentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000107"),
    agentId: agentId("018f3d5e-7b8a-7000-8000-000000000108"),
    knowledgeBaseId: BASE_ID,
    retrievalPolicyVersion: 2,
    query: "Sunday viewing policy",
    limit: 3,
    minimumScore: 0.5,
    ...overrides,
  };
}

function chunk(
  id: KnowledgeChunkId,
  content: string,
  chunkIndex = 0,
): KnowledgeChunk {
  return {
    workspaceId: WORKSPACE_ID,
    chunkId: id,
    knowledgeBaseId: BASE_ID,
    sourceId: SOURCE_ID,
    versionId: VERSION_ID,
    sourceTitle: "Viewing policy",
    chunkIndex,
    content,
    authority: "APPROVED",
    sensitivity: "INTERNAL",
    claimKey: null,
    claimValue: null,
  };
}

describe("SearchKnowledge", () => {
  it("preserves policy 1 lexical behavior without invoking embeddings", async () => {
    const repository = new FakeKnowledgeRepository();
    const lexical = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000110"),
      "Sunday viewing policy permits confirmed appointments.",
    );
    repository.channels = {
      lexicalCandidates: [{ chunk: lexical, score: 0.01 }],
      semantic: { kind: "NOT_REQUESTED" },
    };
    const provider = new FakeEmbeddingProvider({
      kind: "UNAVAILABLE",
      failureCode: "EMBEDDING_FAILED",
    });
    const result = await new SearchKnowledge(repository, provider).execute(
      SCOPE,
      request({ retrievalPolicyVersion: 1 }),
    );

    expect(result.kind).toBe("FOUND");
    if (result.kind === "FOUND") {
      expect(result.evidence[0]?.sensitivity).toBe("INTERNAL");
    }
    expect(provider.requests).toEqual([]);
    expect(repository.queries[0]?.queryEmbedding).toBeNull();
    expect(repository.traces[0]).toMatchObject({
      retrievalStrategy: "LEXICAL",
      pipelineVersion: LEGACY_KNOWLEDGE_PIPELINE_VERSION,
      embeddingModelVersion: null,
      embeddingDimensions: null,
      queryEmbeddingHash: null,
      embeddingFailureCode: null,
      lexicalCandidateCount: 1,
      semanticCandidateCount: 0,
      mergedCandidateCount: 1,
      fusionVersion: null,
      rerankerVersion: LEGACY_KNOWLEDGE_RERANKER_VERSION,
    });
    expect(repository.traces[0]?.candidates[0]).toMatchObject({
      lexicalRank: 1,
      semanticRank: null,
      fusionScore: 0,
    });
  });

  it("executes and traces both channels for policy 2", async () => {
    const repository = new FakeKnowledgeRepository();
    const lexical = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000111"),
      "Sunday viewing policy permits appointments.",
    );
    const semantic = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000112"),
      "A property tour can be scheduled after confirmation.",
      1,
    );
    repository.channels = {
      lexicalCandidates: [{ chunk: lexical, score: 0.6 }],
      semantic: {
        kind: "AVAILABLE",
        candidates: [
          { chunk: semantic, score: 0.82 },
          { chunk: lexical, score: 0.7 },
        ],
      },
    };
    const result = await new SearchKnowledge(
      repository,
      availableQueryProvider("Sunday viewing policy"),
    ).execute(SCOPE, request());

    expect(result.kind).toBe("FOUND");
    expect(repository.queries[0]?.queryEmbedding).toMatchObject({
      purpose: "QUERY",
      modelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      dimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
      contentHash: sha256("Sunday viewing policy"),
    });
    expect(repository.traces[0]).toMatchObject({
      retrievalStrategy: "HYBRID",
      pipelineVersion: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
      embeddingModelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      embeddingDimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
      embeddingFailureCode: null,
      lexicalCandidateCount: 1,
      semanticCandidateCount: 2,
      mergedCandidateCount: 2,
      fusionVersion: PHASE_NINE_FUSION_VERSION,
      rerankerVersion: PHASE_NINE_RERANKER_VERSION,
    });
    expect(repository.traces[0]?.queryEmbeddingHash).toMatch(/^[0-9a-f]{64}$/);
    expect(repository.traces[0]?.candidates[0]).toMatchObject({
      chunk: { chunkId: lexical.chunkId },
      lexicalRank: 1,
      semanticRank: 2,
    });
  });

  it("records an explicit lexical fallback when no provider is composed", async () => {
    const repository = new FakeKnowledgeRepository();
    const lexical = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000113"),
      "Sunday viewing policy permits appointments.",
    );
    repository.channels = {
      lexicalCandidates: [{ chunk: lexical, score: 0.2 }],
      semantic: { kind: "NOT_REQUESTED" },
    };
    const result = await new SearchKnowledge(repository).execute(
      SCOPE,
      request(),
    );

    expect(result.kind).toBe("FOUND");
    expect(repository.traces[0]).toMatchObject({
      retrievalStrategy: "LEXICAL_FALLBACK",
      pipelineVersion: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
      embeddingModelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      embeddingDimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
      queryEmbeddingHash: null,
      embeddingFailureCode: "EMBEDDING_DISABLED",
      semanticCandidateCount: 0,
      fusionVersion: null,
      rerankerVersion: LEGACY_KNOWLEDGE_RERANKER_VERSION,
    });
  });

  it("records provider and index failures rather than silently claiming hybrid", async () => {
    const lexical = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000114"),
      "Sunday viewing policy permits appointments.",
    );
    const providerFailureRepository = new FakeKnowledgeRepository();
    providerFailureRepository.channels = {
      lexicalCandidates: [{ chunk: lexical, score: 0.2 }],
      semantic: { kind: "NOT_REQUESTED" },
    };
    const failedProvider = new FakeEmbeddingProvider({
      kind: "UNAVAILABLE",
      failureCode: "EMBEDDING_FAILED",
    });
    await new SearchKnowledge(
      providerFailureRepository,
      failedProvider,
    ).execute(SCOPE, request());
    expect(providerFailureRepository.traces[0]).toMatchObject({
      retrievalStrategy: "LEXICAL_FALLBACK",
      embeddingFailureCode: "EMBEDDING_FAILED",
      queryEmbeddingHash: null,
    });

    const missingIndexRepository = new FakeKnowledgeRepository();
    missingIndexRepository.channels = {
      lexicalCandidates: [{ chunk: lexical, score: 0.2 }],
      semantic: {
        kind: "UNAVAILABLE",
        failureCode: "EMBEDDING_INDEX_UNAVAILABLE",
      },
    };
    await new SearchKnowledge(
      missingIndexRepository,
      availableQueryProvider("Sunday viewing policy"),
    ).execute(SCOPE, request());
    expect(missingIndexRepository.traces[0]).toMatchObject({
      retrievalStrategy: "LEXICAL_FALLBACK",
      embeddingFailureCode: "EMBEDDING_INDEX_UNAVAILABLE",
      semanticCandidateCount: 0,
    });
    expect(missingIndexRepository.traces[0]?.queryEmbeddingHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("converts a thrown provider failure into a traced lexical fallback", async () => {
    const repository = new FakeKnowledgeRepository();
    const lexical = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000115"),
      "Sunday viewing policy permits appointments.",
    );
    repository.channels = {
      lexicalCandidates: [{ chunk: lexical, score: 0.2 }],
      semantic: { kind: "NOT_REQUESTED" },
    };
    const provider = new ThrowingEmbeddingProvider();

    const result = await new SearchKnowledge(repository, provider).execute(
      SCOPE,
      request(),
    );

    expect(result.kind).toBe("FOUND");
    expect(provider.requests).toEqual([
      { purpose: "QUERY", text: "Sunday viewing policy" },
    ]);
    expect(repository.queries[0]?.queryEmbedding).toBeNull();
    expect(repository.traces[0]).toMatchObject({
      retrievalStrategy: "LEXICAL_FALLBACK",
      embeddingFailureCode: "EMBEDDING_FAILED",
      queryEmbeddingHash: null,
      semanticCandidateCount: 0,
      fusionVersion: null,
      rerankerVersion: LEGACY_KNOWLEDGE_RERANKER_VERSION,
    });
  });

  it("rejects an embedding contract violation before querying persistence", async () => {
    const repository = new FakeKnowledgeRepository();
    const provider = new FakeEmbeddingProvider({
      kind: "AVAILABLE",
      embedding: {
        purpose: "QUERY",
        modelVersion: "wrong-model",
        dimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
        contentHash: sha256("Sunday viewing policy"),
        values: [1, ...new Array<number>(95).fill(0)],
      },
    });
    await expect(
      new SearchKnowledge(repository, provider).execute(SCOPE, request()),
    ).rejects.toMatchObject({
      code: "KNOWLEDGE_EMBEDDING_CONTRACT_VIOLATION",
    });
    expect(repository.queries).toEqual([]);
    expect(repository.traces).toEqual([]);
  });
});

function availableQueryProvider(text: string): FakeEmbeddingProvider {
  return new FakeEmbeddingProvider({
    kind: "AVAILABLE",
    embedding: {
      purpose: "QUERY",
      modelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      dimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
      contentHash: sha256(text),
      values: [1, ...new Array<number>(95).fill(0)],
    },
  });
}
