import type {
  ExtractedKnowledgeArtifact,
  KnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import type { KnowledgeSourceType } from "../../domain/knowledge.js";

/** Extractors are deterministic, bounded, local adapters. They must never
 * fetch URLs, execute artifact content, or place source content in errors. */
export interface KnowledgeSourceExtractor {
  readonly sourceType: KnowledgeSourceType;
  readonly parserVersion: string;
  extract(artifact: KnowledgeArtifact): Promise<ExtractedKnowledgeArtifact>;
}

export interface KnowledgeSourceExtractorRegistry {
  get(sourceType: KnowledgeSourceType): KnowledgeSourceExtractor | undefined;
}
