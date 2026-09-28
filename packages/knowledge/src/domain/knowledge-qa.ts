import type {
  KnowledgeSourceLocation,
  ProcessedKnowledgeArtifact,
} from "./knowledge-ingestion.js";

export const KNOWLEDGE_QA_PROMPT_VERSION = "knowledge-grounded-qa-v1";
export const MAX_KNOWLEDGE_QA_ENTRIES = 128;
export const MAX_KNOWLEDGE_QA_QUESTION_CHARACTERS = 1_000;
export const MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS = 4_000;
export const MAX_KNOWLEDGE_QA_EVIDENCE = 8;
export const MAX_KNOWLEDGE_QA_AI_CHARACTERS = 128_000;

export interface KnowledgeQaEvidence {
  readonly chunkIndex: number;
  readonly quote: string;
  /** Copied from the extractor, never accepted from model output. */
  readonly locations: readonly KnowledgeSourceLocation[];
}

export interface GeneratedKnowledgeQaEntry {
  readonly question: string;
  readonly answer: string;
  readonly evidence: readonly KnowledgeQaEvidence[];
}

export interface KnowledgeQaGenerationMetadata {
  readonly mode: "EXTRACTIVE" | "AI" | "MANUAL";
  readonly provider: string;
  readonly model: string | null;
  readonly promptVersion: string;
}

/** Original normalized text/chunks remain the evidence record. None of these
 * entries are approved or searchable until a separate human publication. */
export interface GeneratedKnowledgeQaDocument {
  readonly processed: ProcessedKnowledgeArtifact;
  readonly generation: KnowledgeQaGenerationMetadata;
  readonly entries: readonly GeneratedKnowledgeQaEntry[];
}
