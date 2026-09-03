import type {
  KnowledgeSourceExtractor,
  KnowledgeSourceExtractorRegistry,
} from "../../application/ports/knowledge-source-extractor.js";
import type { KnowledgeSourceType } from "../../domain/knowledge.js";
import { ManualFaqKnowledgeSourceExtractor } from "./manual-faq-knowledge-source-extractor.js";
import { MarkdownKnowledgeSourceExtractor } from "./markdown-knowledge-source-extractor.js";
import { PdfKnowledgeSourceExtractor } from "./pdf-knowledge-source-extractor.js";
import { TextKnowledgeSourceExtractor } from "./text-knowledge-source-extractor.js";

export class LocalKnowledgeSourceExtractorRegistry implements KnowledgeSourceExtractorRegistry {
  readonly #extractors: ReadonlyMap<
    KnowledgeSourceType,
    KnowledgeSourceExtractor
  >;

  constructor(
    extractors: readonly KnowledgeSourceExtractor[] = defaultExtractors(),
  ) {
    const entries = new Map<KnowledgeSourceType, KnowledgeSourceExtractor>();
    for (const extractor of extractors) {
      if (entries.has(extractor.sourceType)) {
        throw new TypeError(
          `A Knowledge extractor for ${extractor.sourceType} is already registered`,
        );
      }
      entries.set(extractor.sourceType, extractor);
    }
    this.#extractors = entries;
  }

  get(sourceType: KnowledgeSourceType): KnowledgeSourceExtractor | undefined {
    return this.#extractors.get(sourceType);
  }
}

function defaultExtractors(): readonly KnowledgeSourceExtractor[] {
  return [
    new TextKnowledgeSourceExtractor(),
    new MarkdownKnowledgeSourceExtractor(),
    new PdfKnowledgeSourceExtractor(),
    new ManualFaqKnowledgeSourceExtractor(),
  ];
}
