import type { KnowledgeArtifact } from "../../domain/knowledge-ingestion.js";
import type { GeneratedKnowledgeQaDocument } from "../../domain/knowledge-qa.js";

export interface KnowledgeQaGenerator {
  generate(request: {
    readonly artifact: KnowledgeArtifact;
    readonly signal?: AbortSignal;
  }): Promise<GeneratedKnowledgeQaDocument>;
}

export interface KnowledgeQaModelPassage {
  readonly chunkIndex: number;
  readonly content: string;
}

/** The application validates unknown output independently of provider schema
 * enforcement. Adapters must not log source text, output, or credentials. */
export interface KnowledgeQaModel {
  readonly provider: string;
  readonly model: string;
  generate(request: {
    readonly passages: readonly KnowledgeQaModelPassage[];
    readonly maxEntries: number;
    readonly signal: AbortSignal;
  }): Promise<unknown>;
}
