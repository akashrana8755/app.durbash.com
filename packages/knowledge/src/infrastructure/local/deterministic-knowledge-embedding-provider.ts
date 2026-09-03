import { applicationFailure, sha256 } from "@durbash/shared";

import type { KnowledgeEmbeddingProvider } from "../../application/ports/knowledge-embedding-provider.js";
import { validateKnowledgeEmbedding } from "../../domain/knowledge-embedding-rules.js";
import {
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  type KnowledgeEmbedding,
  type KnowledgeEmbeddingRequest,
  type KnowledgeEmbeddingResult,
} from "../../domain/knowledge.js";

interface WeightedFeature {
  readonly value: string;
  readonly weight: number;
}

/** A dependency-free local embedding used to exercise the complete semantic
 * retrieval contract deterministically. It is not a production-quality
 * language embedding model. */
export class DeterministicKnowledgeEmbeddingProvider implements KnowledgeEmbeddingProvider {
  async embed(
    request: KnowledgeEmbeddingRequest,
  ): Promise<KnowledgeEmbeddingResult> {
    if (request.purpose !== "QUERY" && request.purpose !== "CHUNK") {
      throw applicationFailure({
        code: "KNOWLEDGE_INVALID_EMBEDDING_PURPOSE",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The Knowledge embedding purpose is invalid",
      });
    }
    const normalized = normalizeInput(request.text);
    if (normalized.length === 0) {
      throw applicationFailure({
        code: "KNOWLEDGE_INVALID_EMBEDDING_INPUT",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The Knowledge embedding input must not be empty",
      });
    }

    const values = new Array<number>(PHASE_NINE_EMBEDDING_DIMENSIONS).fill(0);
    const counts = aggregateFeatures(features(normalized));
    for (const [feature, weight] of counts) {
      const index = hash32(`index\u0000${feature}`) % values.length;
      const sign = (hash32(`sign\u0000${feature}`) & 1) === 0 ? 1 : -1;
      values[index] = (values[index] ?? 0) + sign * weight;
    }

    const norm = Math.sqrt(
      values.reduce((total, value) => total + value * value, 0),
    );
    if (!Number.isFinite(norm) || norm === 0) {
      throw applicationFailure({
        code: "KNOWLEDGE_EMBEDDING_GENERATION_FAILED",
        category: "INTERNAL",
        retryable: false,
        safeMessage: "The local Knowledge embedding could not be generated",
      });
    }
    const embedding: KnowledgeEmbedding = {
      purpose: request.purpose,
      modelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      dimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
      contentHash: sha256(request.text),
      values: values.map((value) => roundEmbeddingValue(value / norm)),
    };
    validateKnowledgeEmbedding(embedding, request.purpose, request.text);
    return { kind: "AVAILABLE", embedding };
  }
}

function normalizeInput(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/\s+/gu, " ")
    .trim();
}

function features(value: string): readonly WeightedFeature[] {
  const tokens = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length === 0) return [{ value: `raw:${value}`, weight: 1 }];

  const result: WeightedFeature[] = [];
  for (const token of tokens) {
    result.push({ value: `word:${token}`, weight: 1 });
    const padded = `^${token}$`;
    if (padded.length < 3) {
      result.push({ value: `character:${padded}`, weight: 0.35 });
      continue;
    }
    for (let index = 0; index <= padded.length - 3; index += 1) {
      result.push({
        value: `character:${padded.slice(index, index + 3)}`,
        weight: 0.35,
      });
    }
  }
  for (let index = 0; index < tokens.length - 1; index += 1) {
    result.push({
      value: `bigram:${tokens[index] ?? ""}:${tokens[index + 1] ?? ""}`,
      weight: 0.65,
    });
  }
  return result;
}

function aggregateFeatures(
  source: readonly WeightedFeature[],
): ReadonlyMap<string, number> {
  const result = new Map<string, number>();
  for (const feature of source) {
    result.set(
      feature.value,
      (result.get(feature.value) ?? 0) + feature.weight,
    );
  }
  for (const [feature, weight] of result) {
    result.set(feature, Math.min(weight, 8));
  }
  return result;
}

function roundEmbeddingValue(value: number): number {
  const rounded = Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function hash32(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
