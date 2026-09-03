import type { KnowledgeSourceExtractor } from "../../application/ports/knowledge-source-extractor.js";
import {
  PHASE_TEN_MARKDOWN_EXTRACTOR_VERSION,
  type ExtractedKnowledgeArtifact,
  type ExtractedKnowledgeSection,
  type KnowledgeArtifact,
  type KnowledgeSectionKind,
} from "../../domain/knowledge-ingestion.js";
import {
  decodeKnowledgeUtf8,
  knowledgeIngestionFailure,
  normalizeKnowledgeText,
  validateKnowledgeArtifact,
} from "../../domain/knowledge-ingestion-rules.js";

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const LIST_ITEM = /^\s*(?:[-+*]|\d+[.)])\s+/u;
const FENCE = /^\s*(`{3,}|~{3,})/u;

export class MarkdownKnowledgeSourceExtractor implements KnowledgeSourceExtractor {
  readonly sourceType = "MARKDOWN" as const;
  readonly parserVersion = PHASE_TEN_MARKDOWN_EXTRACTOR_VERSION;

  async extract(
    artifact: KnowledgeArtifact,
  ): Promise<ExtractedKnowledgeArtifact> {
    validateKnowledgeArtifact(artifact);
    if (artifact.sourceType !== this.sourceType) throw wrongExtractor();
    return {
      sourceType: this.sourceType,
      parserVersion: this.parserVersion,
      sections: markdownSections(decodeKnowledgeUtf8(artifact.bytes)),
    };
  }
}

function markdownSections(value: string): readonly ExtractedKnowledgeSection[] {
  const lines = value.replace(/\r\n?/gu, "\n").split("\n");
  const sections: ExtractedKnowledgeSection[] = [];
  const headingPath: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      const hashes = heading[1] ?? "#";
      const title = normalizeKnowledgeText(heading[2] ?? "");
      if (title.length > 0) {
        headingPath.length = Math.min(headingPath.length, hashes.length - 1);
        headingPath.push(title);
        sections.push(
          section(
            sections.length,
            "HEADING",
            title,
            index + 1,
            index + 1,
            headingPath,
          ),
        );
      }
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      const startLine = index + 1;
      const code: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index] ?? "";
        if (
          new RegExp(
            `^\\s*${escapeRegExp(marker.charAt(0))}{${String(marker.length)},}\\s*$`,
            "u",
          ).test(candidate)
        ) {
          index += 1;
          break;
        }
        code.push(candidate);
        index += 1;
      }
      sections.push(
        section(
          sections.length,
          "CODE",
          code.join("\n"),
          startLine,
          Math.max(startLine, index),
          headingPath,
        ),
      );
      continue;
    }

    const isList = LIST_ITEM.test(line);
    const startLine = index + 1;
    const block: string[] = [];
    while (index < lines.length) {
      const candidate = lines[index] ?? "";
      if (candidate.trim().length === 0) break;
      if (HEADING.test(candidate) || FENCE.test(candidate)) break;
      if (block.length > 0 && LIST_ITEM.test(candidate) !== isList) break;
      block.push(candidate);
      index += 1;
    }
    sections.push(
      section(
        sections.length,
        isList ? "LIST" : "PARAGRAPH",
        block.join("\n"),
        startLine,
        index,
        headingPath,
      ),
    );
  }
  return sections;
}

function section(
  sectionIndex: number,
  kind: KnowledgeSectionKind,
  content: string,
  startLine: number,
  endLine: number,
  headingPath: readonly string[],
): ExtractedKnowledgeSection {
  return {
    sectionIndex,
    kind,
    content,
    location: {
      kind: "MARKDOWN",
      startLine,
      endLine,
      headingPath: [...headingPath],
    },
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function wrongExtractor(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "The Knowledge extractor received the wrong source type",
    { category: "INTERNAL" },
  );
}
