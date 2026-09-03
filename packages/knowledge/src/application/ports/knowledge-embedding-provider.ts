import type {
  KnowledgeEmbeddingRequest,
  KnowledgeEmbeddingResult,
} from "../../domain/knowledge.js";

/** Provider-neutral boundary. Implementations must return embeddings in the
 * exact versioned Phase 9 space or an explicit, safe unavailability result. */
export interface KnowledgeEmbeddingProvider {
  embed(request: KnowledgeEmbeddingRequest): Promise<KnowledgeEmbeddingResult>;
}
