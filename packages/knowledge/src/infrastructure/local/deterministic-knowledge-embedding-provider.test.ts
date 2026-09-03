import { sha256 } from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  hashKnowledgeEmbedding,
  validateKnowledgeEmbedding,
} from "../../domain/knowledge-embedding-rules.js";
import {
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  type KnowledgeEmbedding,
} from "../../domain/knowledge.js";
import { DeterministicKnowledgeEmbeddingProvider } from "./deterministic-knowledge-embedding-provider.js";

describe("DeterministicKnowledgeEmbeddingProvider", () => {
  it("returns a stable, strict, L2-normalized 96-dimension embedding", async () => {
    const provider = new DeterministicKnowledgeEmbeddingProvider();
    const first = await provider.embed({
      purpose: "QUERY",
      text: "Sunday viewing availability",
    });
    const replay = await provider.embed({
      purpose: "QUERY",
      text: "Sunday viewing availability",
    });

    expect(first.kind).toBe("AVAILABLE");
    expect(replay).toEqual(first);
    if (first.kind !== "AVAILABLE") return;
    expect(first.embedding).toMatchObject({
      purpose: "QUERY",
      modelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      dimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
      contentHash: sha256("Sunday viewing availability"),
    });
    expect(first.embedding.values).toHaveLength(96);
    expect(
      Math.sqrt(
        first.embedding.values.reduce(
          (total, value) => total + value * value,
          0,
        ),
      ),
    ).toBeCloseTo(1, 9);
    expect(hashKnowledgeEmbedding(first.embedding)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("carries QUERY and CHUNK purpose without splitting their vector space", async () => {
    const provider = new DeterministicKnowledgeEmbeddingProvider();
    const query = await provider.embed({
      purpose: "QUERY",
      text: "confirmed property tour",
    });
    const chunk = await provider.embed({
      purpose: "CHUNK",
      text: "confirmed property tour",
    });
    expect(query.kind).toBe("AVAILABLE");
    expect(chunk.kind).toBe("AVAILABLE");
    if (query.kind !== "AVAILABLE" || chunk.kind !== "AVAILABLE") return;
    expect(query.embedding.values).toEqual(chunk.embedding.values);
    expect(query.embedding.contentHash).toBe(chunk.embedding.contentHash);
    expect(hashKnowledgeEmbedding(query.embedding)).not.toBe(
      hashKnowledgeEmbedding(chunk.embedding),
    );
  });

  it("gives related text more cosine support than unrelated text", async () => {
    const provider = new DeterministicKnowledgeEmbeddingProvider();
    const query = await available(
      provider.embed({ purpose: "QUERY", text: "Sunday property viewing" }),
    );
    const related = await available(
      provider.embed({
        purpose: "CHUNK",
        text: "Property viewings on Sunday require confirmation",
      }),
    );
    const unrelated = await available(
      provider.embed({
        purpose: "CHUNK",
        text: "Quarterly invoice retention and tax records",
      }),
    );
    expect(cosine(query.values, related.values)).toBeGreaterThan(
      cosine(query.values, unrelated.values),
    );
  });

  it("rejects empty input and malformed provider embeddings", async () => {
    const provider = new DeterministicKnowledgeEmbeddingProvider();
    await expect(
      provider.embed({ purpose: "CHUNK", text: "  \n " }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_INVALID_EMBEDDING_INPUT" });

    const valid = await available(
      provider.embed({ purpose: "QUERY", text: "Sunday viewing" }),
    );
    const invalidCases: KnowledgeEmbedding[] = [
      { ...valid, modelVersion: "another-model" },
      { ...valid, dimensions: 95 },
      { ...valid, values: [...valid.values.slice(0, 95)] },
      {
        ...valid,
        values: valid.values.map((value, index) =>
          index === 0 ? Number.NaN : value,
        ),
      },
      { ...valid, values: valid.values.map((value) => value * 2) },
      { ...valid, contentHash: "not-a-hash" },
      { ...valid, purpose: "CHUNK" },
    ];
    for (const invalid of invalidCases) {
      expect(() => validateKnowledgeEmbedding(invalid, "QUERY")).toThrowError(
        /Knowledge embedding/i,
      );
    }
    expect(() =>
      validateKnowledgeEmbedding(valid, "QUERY", "different input"),
    ).toThrowError(/content hash does not match/i);
  });
});

async function available(
  result: ReturnType<DeterministicKnowledgeEmbeddingProvider["embed"]>,
): Promise<KnowledgeEmbedding> {
  const resolved = await result;
  if (resolved.kind !== "AVAILABLE") {
    throw new Error(
      `Expected an available embedding, got ${resolved.failureCode}`,
    );
  }
  return resolved.embedding;
}

function cosine(left: readonly number[], right: readonly number[]): number {
  return left.reduce(
    (total, value, index) => total + value * (right[index] ?? 0),
    0,
  );
}
