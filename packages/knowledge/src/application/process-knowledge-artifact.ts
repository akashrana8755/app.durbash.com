import { validateKnowledgeEmbedding } from "../domain/knowledge-embedding-rules.js";
import {
  PHASE_TEN_KNOWLEDGE_CHUNKER_VERSION,
  PHASE_TEN_KNOWLEDGE_NORMALIZER_VERSION,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  type ExtractedKnowledgeArtifact,
  type KnowledgeArtifact,
  type ProcessedKnowledgeArtifact,
  type ProcessedKnowledgeChunk,
} from "../domain/knowledge-ingestion.js";
import {
  chunkKnowledgeSections,
  hashKnowledgeArtifact,
  hashProcessedKnowledgeContent,
  joinKnowledgeSections,
  knowledgeIngestionFailure,
  normalizeExtractedKnowledgeArtifact,
  validateExtractedKnowledgeArtifact,
  validateKnowledgeArtifact,
} from "../domain/knowledge-ingestion-rules.js";
import type { KnowledgeEmbeddingProvider } from "./ports/knowledge-embedding-provider.js";
import type { KnowledgeSourceExtractorRegistry } from "./ports/knowledge-source-extractor.js";

export interface ProcessKnowledgeArtifactDependencies {
  readonly embeddingProvider: KnowledgeEmbeddingProvider;
  readonly extractorRegistry: KnowledgeSourceExtractorRegistry;
}

export class KnowledgeArtifactProcessor {
  constructor(
    private readonly dependencies: ProcessKnowledgeArtifactDependencies,
  ) {}

  async process(
    artifact: KnowledgeArtifact,
  ): Promise<ProcessedKnowledgeArtifact> {
    return processKnowledgeArtifact(artifact, this.dependencies);
  }
}

export async function processKnowledgeArtifact(
  artifact: KnowledgeArtifact,
  dependencies: ProcessKnowledgeArtifactDependencies,
): Promise<ProcessedKnowledgeArtifact> {
  validateKnowledgeArtifact(artifact);
  const extractor = dependencies.extractorRegistry.get(artifact.sourceType);
  if (extractor === undefined) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_EXTRACTOR_NOT_CONFIGURED",
      "A Knowledge extractor is not configured for this source type",
      { category: "INTERNAL" },
    );
  }
  if (extractor.sourceType !== artifact.sourceType) {
    throw extractorContractFailure();
  }

  let extracted: ExtractedKnowledgeArtifact;
  try {
    extracted = await extractor.extract(artifact);
  } catch (error) {
    // Extractors are responsible for mapping input/parser errors to the typed
    // safe ingestion taxonomy. Preserve those; hide unexpected internals.
    if (isSafeIngestionFailure(error)) throw error;
    throw extractorContractFailure();
  }
  validateExtractedKnowledgeArtifact(extracted, artifact.sourceType);
  if (extracted.parserVersion !== extractor.parserVersion) {
    throw extractorContractFailure();
  }
  const normalized = normalizeExtractedKnowledgeArtifact(extracted);
  const drafts = chunkKnowledgeSections(normalized.sections);
  const chunks: ProcessedKnowledgeChunk[] = [];

  for (const draft of drafts) {
    let result;
    try {
      result = await dependencies.embeddingProvider.embed({
        purpose: "CHUNK",
        text: draft.content,
      });
    } catch {
      throw knowledgeIngestionFailure(
        "KNOWLEDGE_INGESTION_EMBEDDING_FAILED",
        "Knowledge chunk embedding generation failed",
        { category: "DEPENDENCY", retryable: true },
      );
    }
    if (result.kind === "UNAVAILABLE") {
      throw knowledgeIngestionFailure(
        "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
        "Knowledge chunk embedding generation is unavailable",
        {
          category: "DEPENDENCY",
          retryable: result.failureCode !== "EMBEDDING_DISABLED",
          details: { failureCode: result.failureCode },
        },
      );
    }
    try {
      validateKnowledgeEmbedding(result.embedding, "CHUNK", draft.content);
    } catch {
      throw knowledgeIngestionFailure(
        "KNOWLEDGE_INGESTION_EMBEDDING_FAILED",
        "Knowledge chunk embedding generation returned an invalid result",
        { category: "INTERNAL" },
      );
    }
    chunks.push({ ...draft, embedding: result.embedding });
  }

  const normalizedContent = joinKnowledgeSections(normalized.sections);
  return {
    sourceType: artifact.sourceType,
    artifactHash: hashKnowledgeArtifact(artifact.bytes),
    processedContentHash: hashProcessedKnowledgeContent(normalized.sections),
    pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
    parserVersion: normalized.parserVersion,
    normalizerVersion: PHASE_TEN_KNOWLEDGE_NORMALIZER_VERSION,
    chunkerVersion: PHASE_TEN_KNOWLEDGE_CHUNKER_VERSION,
    normalizedContent,
    chunks,
    diagnostics: {
      artifactByteCount: artifact.bytes.byteLength,
      extractedCharacterCount: normalizedContent.length,
      sectionCount: normalized.sections.length,
      chunkCount: chunks.length,
      instructionLikeContentCount: chunks.reduce(
        (total, chunk) => total + chunk.instructionLikeContentCount,
        0,
      ),
    },
  };
}

function isSafeIngestionFailure(error: unknown): error is Error & {
  readonly code: string;
} {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("KNOWLEDGE_")
  );
}

function extractorContractFailure(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "The Knowledge extractor returned an invalid result",
    { category: "INTERNAL" },
  );
}
