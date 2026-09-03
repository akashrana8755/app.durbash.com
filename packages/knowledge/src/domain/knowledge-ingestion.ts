import type { KnowledgeEmbedding, KnowledgeSourceType } from "./knowledge.js";

export const PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION =
  "phase10-governed-ingestion-v1";
export const PHASE_TEN_KNOWLEDGE_NORMALIZER_VERSION =
  "phase10-nfkc-normalizer-v1";
export const PHASE_TEN_KNOWLEDGE_CHUNKER_VERSION =
  "phase10-structural-chunker-v1";

export const PHASE_TEN_TEXT_EXTRACTOR_VERSION = "phase10-text-extractor-v1";
export const PHASE_TEN_MARKDOWN_EXTRACTOR_VERSION =
  "phase10-markdown-extractor-v1";
export const PHASE_TEN_PDF_EXTRACTOR_VERSION = "pdfjs-6.3.289-v1";
export const PHASE_TEN_MANUAL_FAQ_EXTRACTOR_VERSION =
  "phase10-manual-faq-extractor-v1";

/** The HTTP request ceiling is 1 MiB; 512 KiB leaves bounded room for base64
 * and the rest of the admission envelope. */
export const MAX_KNOWLEDGE_ARTIFACT_BYTES = 512 * 1_024;
export const MAX_KNOWLEDGE_EXTRACTED_CHARACTERS = 1_024 * 1_024;
export const MAX_KNOWLEDGE_PDF_PAGES = 100;
export const MAX_KNOWLEDGE_SECTIONS = 4_096;
export const MAX_KNOWLEDGE_CHUNKS = 512;
export const DEFAULT_KNOWLEDGE_CHUNK_CHARACTERS = 1_200;
export const MIN_KNOWLEDGE_CHUNK_CHARACTERS = 200;
export const MAX_KNOWLEDGE_CHUNK_CHARACTERS = 4_000;
export const MAX_KNOWLEDGE_FAQ_ENTRIES = 256;
export const MAX_KNOWLEDGE_FAQ_QUESTION_CHARACTERS = 1_000;
export const MAX_KNOWLEDGE_FAQ_ANSWER_CHARACTERS = 20_000;

export type KnowledgeArtifactMediaType =
  "text/plain" | "text/markdown" | "application/pdf" | "application/json";

/** The durable artifact boundary. Callers must persist these bytes before
 * enqueueing work; a job payload should carry only artifact identity. */
export interface KnowledgeArtifact {
  readonly sourceType: KnowledgeSourceType;
  readonly mediaType: KnowledgeArtifactMediaType;
  readonly bytes: Uint8Array;
}

export interface ManualFaqEntry {
  readonly question: string;
  readonly answer: string;
}

export type KnowledgeSectionKind =
  "HEADING" | "PARAGRAPH" | "LIST" | "CODE" | "PAGE" | "FAQ";

/** Location metadata is deliberately structured so retrieval can cite an
 * immutable source version without guessing positions from content. */
export type KnowledgeSourceLocation =
  | {
      readonly kind: "TEXT";
      readonly startLine: number;
      readonly endLine: number;
    }
  | {
      readonly kind: "MARKDOWN";
      readonly startLine: number;
      readonly endLine: number;
      readonly headingPath: readonly string[];
    }
  | {
      readonly kind: "PDF";
      readonly pageNumber: number;
    }
  | {
      readonly kind: "MANUAL_FAQ";
      readonly entryNumber: number;
    };

export interface ExtractedKnowledgeSection {
  readonly sectionIndex: number;
  readonly kind: KnowledgeSectionKind;
  readonly content: string;
  readonly location: KnowledgeSourceLocation;
}

export interface ExtractedKnowledgeArtifact {
  readonly sourceType: KnowledgeSourceType;
  readonly parserVersion: string;
  readonly sections: readonly ExtractedKnowledgeSection[];
}

export interface KnowledgeIngestionChunkDraft {
  readonly chunkIndex: number;
  readonly content: string;
  readonly contentHash: string;
  /** Deterministic MVP estimate: ceil(Unicode code points / 4). */
  readonly tokenCount: number;
  readonly locations: readonly KnowledgeSourceLocation[];
  /** A diagnostic only. Content remains untrusted and is never interpreted as
   * policy, authorization, or executable instructions. */
  readonly instructionLikeContentCount: number;
}

export interface ProcessedKnowledgeChunk extends KnowledgeIngestionChunkDraft {
  readonly embedding: KnowledgeEmbedding;
}

/** Counts and version identifiers are safe to log. Raw artifact, extracted
 * text, chunk text, headings, and FAQ values must never be copied here. */
export interface KnowledgeIngestionDiagnostics {
  readonly artifactByteCount: number;
  readonly extractedCharacterCount: number;
  readonly sectionCount: number;
  readonly chunkCount: number;
  readonly instructionLikeContentCount: number;
}

export interface ProcessedKnowledgeArtifact {
  readonly sourceType: KnowledgeSourceType;
  readonly artifactHash: string;
  readonly processedContentHash: string;
  readonly pipelineVersion: typeof PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION;
  readonly parserVersion: string;
  readonly normalizerVersion: typeof PHASE_TEN_KNOWLEDGE_NORMALIZER_VERSION;
  readonly chunkerVersion: typeof PHASE_TEN_KNOWLEDGE_CHUNKER_VERSION;
  readonly normalizedContent: string;
  readonly chunks: readonly ProcessedKnowledgeChunk[];
  readonly diagnostics: KnowledgeIngestionDiagnostics;
}

export type KnowledgeIngestionFailureCode =
  | "KNOWLEDGE_ARTIFACT_EMPTY"
  | "KNOWLEDGE_ARTIFACT_TOO_LARGE"
  | "KNOWLEDGE_ARTIFACT_MEDIA_TYPE_MISMATCH"
  | "KNOWLEDGE_ARTIFACT_INVALID_UTF8"
  | "KNOWLEDGE_MANUAL_FAQ_INVALID"
  | "KNOWLEDGE_MANUAL_FAQ_LIMIT_EXCEEDED"
  | "KNOWLEDGE_PDF_INVALID"
  | "KNOWLEDGE_PDF_ENCRYPTED"
  | "KNOWLEDGE_PDF_PAGE_LIMIT_EXCEEDED"
  | "KNOWLEDGE_PDF_HAS_NO_EXTRACTABLE_TEXT"
  | "KNOWLEDGE_EXTRACTED_CONTENT_EMPTY"
  | "KNOWLEDGE_EXTRACTED_CONTENT_TOO_LARGE"
  | "KNOWLEDGE_SECTION_LIMIT_EXCEEDED"
  | "KNOWLEDGE_CHUNK_LIMIT_EXCEEDED"
  | "KNOWLEDGE_INVALID_CHUNK_SIZE"
  | "KNOWLEDGE_EXTRACTOR_NOT_CONFIGURED"
  | "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION"
  | "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE"
  | "KNOWLEDGE_INGESTION_EMBEDDING_FAILED";
