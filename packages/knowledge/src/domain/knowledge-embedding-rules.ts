import { applicationFailure, sha256 } from "@durbash/shared";

import {
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  type KnowledgeEmbedding,
  type KnowledgeEmbeddingPurpose,
} from "./knowledge.js";

const UNIT_VECTOR_TOLERANCE = 1e-9;

export function validateKnowledgeEmbedding(
  embedding: KnowledgeEmbedding,
  expectedPurpose: KnowledgeEmbeddingPurpose,
  expectedInput?: string,
): void {
  if (embedding.purpose !== expectedPurpose) {
    contractFailure("The Knowledge embedding purpose is invalid");
  }
  if (embedding.modelVersion !== PHASE_NINE_EMBEDDING_MODEL_VERSION) {
    contractFailure("The Knowledge embedding model version is invalid");
  }
  if (
    embedding.dimensions !== PHASE_NINE_EMBEDDING_DIMENSIONS ||
    embedding.values.length !== PHASE_NINE_EMBEDDING_DIMENSIONS
  ) {
    contractFailure("The Knowledge embedding dimensions are invalid");
  }
  if (!/^[0-9a-f]{64}$/.test(embedding.contentHash)) {
    contractFailure("The Knowledge embedding content hash is invalid");
  }
  if (
    expectedInput !== undefined &&
    embedding.contentHash !== sha256(expectedInput)
  ) {
    contractFailure(
      "The Knowledge embedding content hash does not match its input",
    );
  }
  if (embedding.values.some((value) => !Number.isFinite(value))) {
    contractFailure("The Knowledge embedding contains a non-finite value");
  }
  const squaredNorm = embedding.values.reduce(
    (total, value) => total + value * value,
    0,
  );
  if (Math.abs(squaredNorm - 1) > UNIT_VECTOR_TOLERANCE) {
    contractFailure("The Knowledge embedding is not L2-normalized");
  }
}

/** Content-free digest suitable for a retrieval trace. It commits to the
 * versioned descriptor and normalized vector, never to the raw query. */
export function hashKnowledgeEmbedding(embedding: KnowledgeEmbedding): string {
  validateKnowledgeEmbedding(embedding, embedding.purpose);
  return sha256({
    dimensions: embedding.dimensions,
    modelVersion: embedding.modelVersion,
    normalization: "L2",
    purpose: embedding.purpose,
    values: embedding.values.map((value) => (Object.is(value, -0) ? 0 : value)),
  });
}

function contractFailure(safeMessage: string): never {
  throw applicationFailure({
    code: "KNOWLEDGE_EMBEDDING_CONTRACT_VIOLATION",
    category: "INTERNAL",
    retryable: false,
    safeMessage,
  });
}
