import type { KnowledgeSourceExtractor } from "../../application/ports/knowledge-source-extractor.js";
import {
  PHASE_TEN_MANUAL_FAQ_EXTRACTOR_VERSION,
  type ExtractedKnowledgeArtifact,
  type KnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import {
  knowledgeIngestionFailure,
  parseManualFaqArtifact,
  validateKnowledgeArtifact,
} from "../../domain/knowledge-ingestion-rules.js";

export class ManualFaqKnowledgeSourceExtractor implements KnowledgeSourceExtractor {
  readonly sourceType = "MANUAL_FAQ" as const;
  readonly parserVersion = PHASE_TEN_MANUAL_FAQ_EXTRACTOR_VERSION;

  async extract(
    artifact: KnowledgeArtifact,
  ): Promise<ExtractedKnowledgeArtifact> {
    validateKnowledgeArtifact(artifact);
    if (artifact.sourceType !== this.sourceType) throw wrongExtractor();
    const entries = parseManualFaqArtifact(artifact.bytes);
    return {
      sourceType: this.sourceType,
      parserVersion: this.parserVersion,
      sections: entries.map((entry, index) => ({
        sectionIndex: index,
        kind: "FAQ",
        content: `Question: ${entry.question}\nAnswer: ${entry.answer}`,
        location: { kind: "MANUAL_FAQ", entryNumber: index + 1 },
      })),
    };
  }
}

function wrongExtractor(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "The Knowledge extractor received the wrong source type",
    { category: "INTERNAL" },
  );
}
