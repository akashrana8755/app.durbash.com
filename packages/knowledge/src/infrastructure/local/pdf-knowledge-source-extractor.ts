import { isApplicationFailure } from "@durbash/shared";
import {
  getDocument,
  PasswordException,
  type PDFDocumentProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";

import type { KnowledgeSourceExtractor } from "../../application/ports/knowledge-source-extractor.js";
import {
  MAX_KNOWLEDGE_EXTRACTED_CHARACTERS,
  MAX_KNOWLEDGE_PDF_PAGES,
  PHASE_TEN_PDF_EXTRACTOR_VERSION,
  type ExtractedKnowledgeArtifact,
  type ExtractedKnowledgeSection,
  type KnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import {
  knowledgeIngestionFailure,
  normalizeKnowledgeText,
  validateKnowledgeArtifact,
} from "../../domain/knowledge-ingestion-rules.js";

export class PdfKnowledgeSourceExtractor implements KnowledgeSourceExtractor {
  readonly sourceType = "PDF" as const;
  readonly parserVersion = PHASE_TEN_PDF_EXTRACTOR_VERSION;

  async extract(
    artifact: KnowledgeArtifact,
  ): Promise<ExtractedKnowledgeArtifact> {
    validateKnowledgeArtifact(artifact);
    if (artifact.sourceType !== this.sourceType) throw wrongExtractor();
    if (!hasPdfHeader(artifact.bytes)) throw invalidPdf();

    // PDF.js may transfer ownership of its input, so retain the immutable
    // durable artifact and pass a defensive copy to the parser.
    const loadingTask = getDocument({
      data: Uint8Array.from(artifact.bytes),
      disableAutoFetch: true,
      disableFontFace: true,
      disableRange: true,
      disableStream: true,
      enableXfa: false,
      isImageDecoderSupported: false,
      isOffscreenCanvasSupported: false,
      maxImageSize: 1_000_000,
      stopAtErrors: true,
      useSystemFonts: false,
      useWasm: false,
      useWorkerFetch: false,
      // PDF.js diagnostics can include attacker-controlled source fragments.
      // Keep parser output out of stderr; callers receive only our typed,
      // content-safe failure taxonomy below.
      verbosity: 0,
    });
    let passwordRequested = false;
    let document: PDFDocumentProxy | undefined;
    loadingTask.onPassword = () => {
      passwordRequested = true;
      void loadingTask.destroy();
    };

    try {
      document = await loadingTask.promise;
      if (document.numPages > MAX_KNOWLEDGE_PDF_PAGES) {
        throw knowledgeIngestionFailure(
          "KNOWLEDGE_PDF_PAGE_LIMIT_EXCEEDED",
          "The PDF exceeds the allowed page count",
          { details: { maximumPages: MAX_KNOWLEDGE_PDF_PAGES } },
        );
      }
      const sections = await extractPages(document);
      if (sections.length === 0) {
        throw knowledgeIngestionFailure(
          "KNOWLEDGE_PDF_HAS_NO_EXTRACTABLE_TEXT",
          "The PDF contains no extractable text; OCR is not supported",
        );
      }
      return {
        sourceType: this.sourceType,
        parserVersion: this.parserVersion,
        sections,
      };
    } catch (error) {
      if (isApplicationFailure(error)) throw error;
      if (passwordRequested || error instanceof PasswordException) {
        throw knowledgeIngestionFailure(
          "KNOWLEDGE_PDF_ENCRYPTED",
          "Encrypted or password-protected PDFs are not supported",
        );
      }
      throw invalidPdf();
    } finally {
      await destroyPdf(document, loadingTask);
    }
  }
}

async function extractPages(
  document: PDFDocumentProxy,
): Promise<readonly ExtractedKnowledgeSection[]> {
  const sections: ExtractedKnowledgeSection[] = [];
  let extractedCharacterCount = 0;
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    try {
      const textContent = await page.getTextContent({
        disableNormalization: false,
        includeMarkedContent: false,
      });
      let pageText = "";
      for (const item of textContent.items) {
        if (!("str" in item) || typeof item.str !== "string") continue;
        if (
          extractedCharacterCount + pageText.length + item.str.length + 1 >
          MAX_KNOWLEDGE_EXTRACTED_CHARACTERS
        ) {
          throw extractedContentTooLarge();
        }
        if (pageText.length > 0 && !/\s$/u.test(pageText)) pageText += " ";
        pageText += item.str;
        pageText += item.hasEOL ? "\n" : " ";
        if (
          extractedCharacterCount + pageText.length >
          MAX_KNOWLEDGE_EXTRACTED_CHARACTERS
        ) {
          throw extractedContentTooLarge();
        }
      }
      const normalized = normalizeKnowledgeText(pageText);
      if (normalized.length === 0) continue;
      extractedCharacterCount += normalized.length;
      if (extractedCharacterCount > MAX_KNOWLEDGE_EXTRACTED_CHARACTERS) {
        throw extractedContentTooLarge();
      }
      sections.push({
        sectionIndex: sections.length,
        kind: "PAGE",
        content: normalized,
        location: { kind: "PDF", pageNumber },
      });
    } finally {
      page.cleanup();
    }
  }
  return sections;
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const prefix = bytes.subarray(0, Math.min(bytes.byteLength, 1_024));
  return new TextDecoder("latin1").decode(prefix).includes("%PDF-");
}

async function destroyPdf(
  document: PDFDocumentProxy | undefined,
  loadingTask: { readonly destroyed: boolean; destroy(): Promise<void> },
): Promise<void> {
  try {
    if (document !== undefined) await document.cleanup();
    if (!loadingTask.destroyed) {
      await loadingTask.destroy();
    }
  } catch {
    // Extraction already has a deterministic result; cleanup errors must not
    // leak parser internals or overwrite the safe failure classification.
  }
}

function invalidPdf(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_PDF_INVALID",
    "The PDF artifact is malformed or unsupported",
  );
}

function extractedContentTooLarge(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTED_CONTENT_TOO_LARGE",
    "The extracted Knowledge content exceeds the allowed size",
    {
      details: { maximumCharacters: MAX_KNOWLEDGE_EXTRACTED_CHARACTERS },
    },
  );
}

function wrongExtractor(): Error {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "The Knowledge extractor received the wrong source type",
    { category: "INTERNAL" },
  );
}
