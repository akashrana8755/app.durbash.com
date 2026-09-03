import type { KnowledgeSourceExtractor } from "../../application/ports/knowledge-source-extractor.js";
import {
  PHASE_TEN_TEXT_EXTRACTOR_VERSION,
  type ExtractedKnowledgeArtifact,
  type ExtractedKnowledgeSection,
  type KnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import {
  decodeKnowledgeUtf8,
  knowledgeIngestionFailure,
  validateKnowledgeArtifact,
} from "../../domain/knowledge-ingestion-rules.js";

export class TextKnowledgeSourceExtractor implements KnowledgeSourceExtractor {
  readonly sourceType = "TEXT" as const;
  readonly parserVersion = PHASE_TEN_TEXT_EXTRACTOR_VERSION;

  async extract(
    artifact: KnowledgeArtifact,
  ): Promise<ExtractedKnowledgeArtifact> {
    validateKnowledgeArtifact(artifact);
    if (artifact.sourceType !== this.sourceType) throw wrongExtractor();
    const sections = paragraphSections(decodeKnowledgeUtf8(artifact.bytes));
    return {
      sourceType: this.sourceType,
      parserVersion: this.parserVersion,
      sections,
    };
  }
}

function paragraphSections(
  value: string,
): readonly ExtractedKnowledgeSection[] {
  const lines = value.replace(/\r\n?/gu, "\n").split("\n");
  const sections: ExtractedKnowledgeSection[] = [];
  let content: string[] = [];
  let startLine = 1;

  const flush = (endLine: number): void => {
    if (content.length === 0) return;
    sections.push({
      sectionIndex: sections.length,
      kind: "PARAGRAPH",
      content: content.join("\n"),
      location: { kind: "TEXT", startLine, endLine },
    });
    content = [];
  };

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (line.trim().length === 0) {
      flush(lineNumber - 1);
      continue;
    }
    if (content.length === 0) startLine = lineNumber;
    content.push(line);
  }
  flush(lines.length);
  return sections;
}

function wrongExtractor(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "The Knowledge extractor received the wrong source type",
    { category: "INTERNAL" },
  );
}
