import {
  applicationFailure,
  canonicalJson,
  sha256,
  type ApplicationFailure,
} from "@durbash/shared";
import { createHash } from "node:crypto";

import type { KnowledgeSourceType } from "./knowledge.js";
import {
  DEFAULT_KNOWLEDGE_CHUNK_CHARACTERS,
  MAX_KNOWLEDGE_ARTIFACT_BYTES,
  MAX_KNOWLEDGE_CHUNKS,
  MAX_KNOWLEDGE_CHUNK_CHARACTERS,
  MAX_KNOWLEDGE_EXTRACTED_CHARACTERS,
  MAX_KNOWLEDGE_FAQ_ANSWER_CHARACTERS,
  MAX_KNOWLEDGE_FAQ_ENTRIES,
  MAX_KNOWLEDGE_FAQ_QUESTION_CHARACTERS,
  MAX_KNOWLEDGE_SECTIONS,
  MIN_KNOWLEDGE_CHUNK_CHARACTERS,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  type ExtractedKnowledgeArtifact,
  type ExtractedKnowledgeSection,
  type KnowledgeArtifact,
  type KnowledgeArtifactMediaType,
  type KnowledgeIngestionChunkDraft,
  type KnowledgeIngestionFailureCode,
  type KnowledgeSourceLocation,
  type ManualFaqEntry,
} from "./knowledge-ingestion.js";

const EXPECTED_MEDIA_TYPE: Readonly<
  Record<KnowledgeSourceType, KnowledgeArtifactMediaType>
> = {
  TEXT: "text/plain",
  MARKDOWN: "text/markdown",
  PDF: "application/pdf",
  MANUAL_FAQ: "application/json",
};

const INSTRUCTION_LIKE_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|prompts?)\b/giu,
  /\b(?:system|developer)\s+(?:message|prompt|instructions?)\b/giu,
  /\b(?:reveal|print|show|expose)\s+(?:the\s+)?(?:system|developer|hidden)\s+(?:message|prompt|instructions?)\b/giu,
  /\b(?:call|invoke|execute|run)\s+(?:the\s+)?(?:tool|function|command)\b/giu,
  /<\/?(?:system|developer|tool|function)(?:\s[^>]*)?>/giu,
];

export function knowledgeIngestionFailure(
  code: KnowledgeIngestionFailureCode,
  safeMessage: string,
  options: {
    readonly retryable?: boolean;
    readonly category?: "VALIDATION" | "DEPENDENCY" | "INTERNAL";
    readonly details?: Readonly<Record<string, unknown>>;
  } = {},
): ApplicationFailure {
  return applicationFailure({
    code,
    category: options.category ?? "VALIDATION",
    retryable: options.retryable ?? false,
    safeMessage,
    ...(options.details === undefined ? {} : { details: options.details }),
  });
}

export function validateKnowledgeArtifact(artifact: KnowledgeArtifact): void {
  if (
    !(artifact.bytes instanceof Uint8Array) ||
    artifact.bytes.byteLength === 0
  ) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_ARTIFACT_EMPTY",
      "The Knowledge artifact is empty",
    );
  }
  if (artifact.bytes.byteLength > MAX_KNOWLEDGE_ARTIFACT_BYTES) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_ARTIFACT_TOO_LARGE",
      "The Knowledge artifact exceeds the allowed size",
      { details: { maximumBytes: MAX_KNOWLEDGE_ARTIFACT_BYTES } },
    );
  }
  if (EXPECTED_MEDIA_TYPE[artifact.sourceType] !== artifact.mediaType) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_ARTIFACT_MEDIA_TYPE_MISMATCH",
      "The Knowledge artifact media type does not match its source type",
      {
        details: {
          sourceType: artifact.sourceType,
          expectedMediaType: EXPECTED_MEDIA_TYPE[artifact.sourceType],
        },
      },
    );
  }
}

export function decodeKnowledgeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_ARTIFACT_INVALID_UTF8",
      "The Knowledge artifact is not valid UTF-8",
    );
  }
}

/** Normalizes representation only. It never executes, follows, removes, or
 * grants authority to instructions found in source content. */
export function normalizeKnowledgeText(value: string): string {
  return value
    .replace(/^\uFEFF/u, "")
    .normalize("NFKC")
    .replace(/\r\n?/gu, "\n")
    .replace(/\p{Cc}/gu, (character) =>
      character === "\n" || character === "\t" ? character : " ",
    )
    .split("\n")
    .map((line) => line.replace(/[\t\p{Zs}]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function normalizeExtractedKnowledgeArtifact(
  artifact: ExtractedKnowledgeArtifact,
): ExtractedKnowledgeArtifact {
  validateExtractedKnowledgeArtifact(artifact);
  const sections: ExtractedKnowledgeSection[] = [];
  for (const section of artifact.sections) {
    const content = normalizeKnowledgeText(section.content);
    if (content.length === 0) continue;
    sections.push({
      ...section,
      sectionIndex: sections.length,
      content,
    });
  }
  const extractedCharacterCount = joinKnowledgeSections(sections).length;
  if (sections.length === 0) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_EXTRACTED_CONTENT_EMPTY",
      "The Knowledge artifact contains no extractable text",
    );
  }
  if (extractedCharacterCount > MAX_KNOWLEDGE_EXTRACTED_CHARACTERS) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_EXTRACTED_CONTENT_TOO_LARGE",
      "The extracted Knowledge content exceeds the allowed size",
      {
        details: {
          maximumCharacters: MAX_KNOWLEDGE_EXTRACTED_CHARACTERS,
        },
      },
    );
  }
  return { ...artifact, sections };
}

export function validateExtractedKnowledgeArtifact(
  artifact: ExtractedKnowledgeArtifact,
  expectedSourceType?: KnowledgeSourceType,
): void {
  if (
    expectedSourceType !== undefined &&
    artifact.sourceType !== expectedSourceType
  ) {
    throw extractorContractFailure();
  }
  if (
    typeof artifact.parserVersion !== "string" ||
    artifact.parserVersion.length === 0 ||
    artifact.parserVersion.length > 128
  ) {
    throw extractorContractFailure();
  }
  if (artifact.sections.length > MAX_KNOWLEDGE_SECTIONS) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_SECTION_LIMIT_EXCEEDED",
      "The Knowledge artifact contains too many sections",
      { details: { maximumSections: MAX_KNOWLEDGE_SECTIONS } },
    );
  }
  for (const [index, section] of artifact.sections.entries()) {
    if (
      section.sectionIndex !== index ||
      typeof section.content !== "string" ||
      !locationMatchesSource(section.location, artifact.sourceType)
    ) {
      throw extractorContractFailure();
    }
  }
}

export function chunkKnowledgeSections(
  sections: readonly ExtractedKnowledgeSection[],
  maximumCharacters = DEFAULT_KNOWLEDGE_CHUNK_CHARACTERS,
): readonly KnowledgeIngestionChunkDraft[] {
  validateChunkSize(maximumCharacters);
  if (sections.length === 0) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_EXTRACTED_CONTENT_EMPTY",
      "The Knowledge artifact contains no extractable text",
    );
  }

  const chunks: KnowledgeIngestionChunkDraft[] = [];
  let content = "";
  let locations: KnowledgeSourceLocation[] = [];

  const flush = (): void => {
    if (content.length === 0) return;
    if (chunks.length >= MAX_KNOWLEDGE_CHUNKS) {
      throw knowledgeIngestionFailure(
        "KNOWLEDGE_CHUNK_LIMIT_EXCEEDED",
        "The Knowledge artifact produces too many chunks",
        { details: { maximumChunks: MAX_KNOWLEDGE_CHUNKS } },
      );
    }
    chunks.push({
      chunkIndex: chunks.length,
      content,
      contentHash: sha256(content),
      tokenCount: estimateKnowledgeTokenCount(content),
      locations: deduplicateLocations(locations),
      instructionLikeContentCount: countInstructionLikeContent(content),
    });
    content = "";
    locations = [];
  };

  for (const section of sections) {
    const normalized = normalizeKnowledgeText(section.content);
    if (normalized.length === 0) continue;
    for (const piece of splitBounded(normalized, maximumCharacters)) {
      const combined = content.length === 0 ? piece : `${content}\n\n${piece}`;
      if (combined.length > maximumCharacters) flush();
      content = content.length === 0 ? piece : `${content}\n\n${piece}`;
      locations.push(section.location);
    }
  }
  flush();
  if (chunks.length === 0) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_EXTRACTED_CONTENT_EMPTY",
      "The Knowledge artifact contains no extractable text",
    );
  }
  return chunks;
}

/** Returns signals only. Callers must keep the original content as untrusted
 * data and must not branch into following it. */
export function countInstructionLikeContent(value: string): number {
  let count = 0;
  for (const pattern of INSTRUCTION_LIKE_PATTERNS) {
    pattern.lastIndex = 0;
    while (pattern.exec(value) !== null) count += 1;
  }
  return count;
}

/** A deterministic, provider-neutral MVP estimate. This is intentionally not
 * presented as an exact model tokenizer count. */
export function estimateKnowledgeTokenCount(value: string): number {
  const codePointCount = Array.from(value).length;
  return codePointCount === 0 ? 0 : Math.ceil(codePointCount / 4);
}

export function hashKnowledgeArtifact(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hashProcessedKnowledgeContent(
  sections: readonly ExtractedKnowledgeSection[],
): string {
  return sha256(joinKnowledgeSections(sections));
}

export function joinKnowledgeSections(
  sections: readonly ExtractedKnowledgeSection[],
): string {
  return sections.map((section) => section.content).join("\n\n");
}

export function createKnowledgeIngestionIdempotencyKey(input: {
  readonly sourceId: string;
  readonly contentHash: string;
  readonly pipelineVersion?: string;
}): string {
  if (
    input.sourceId.length === 0 ||
    !/^[0-9a-f]{64}$/u.test(input.contentHash)
  ) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
      "The Knowledge ingestion identity is invalid",
      { category: "INTERNAL" },
    );
  }
  return sha256({
    sourceId: input.sourceId,
    contentHash: input.contentHash,
    processingPipelineVersion:
      input.pipelineVersion ?? PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  });
}

export function encodeManualFaqArtifact(
  entries: readonly ManualFaqEntry[],
): Uint8Array {
  validateManualFaqEntries(entries);
  const bytes = new TextEncoder().encode(canonicalJson({ entries }));
  if (bytes.byteLength > MAX_KNOWLEDGE_ARTIFACT_BYTES) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_ARTIFACT_TOO_LARGE",
      "The Knowledge artifact exceeds the allowed size",
      { details: { maximumBytes: MAX_KNOWLEDGE_ARTIFACT_BYTES } },
    );
  }
  return bytes;
}

export function parseManualFaqArtifact(
  bytes: Uint8Array,
): readonly ManualFaqEntry[] {
  const value = parseJson(decodeKnowledgeUtf8(bytes));
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "entries")) {
    throw invalidManualFaq();
  }
  const entries = value["entries"];
  if (!Array.isArray(entries)) throw invalidManualFaq();
  const parsed = entries.map((entry): ManualFaqEntry => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some(
        (key) => key !== "question" && key !== "answer",
      ) ||
      typeof entry["question"] !== "string" ||
      typeof entry["answer"] !== "string"
    ) {
      throw invalidManualFaq();
    }
    return { question: entry["question"], answer: entry["answer"] };
  });
  validateManualFaqEntries(parsed);
  return parsed;
}

export function validateManualFaqEntries(
  entries: readonly ManualFaqEntry[],
): void {
  if (entries.length === 0 || entries.length > MAX_KNOWLEDGE_FAQ_ENTRIES) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_MANUAL_FAQ_LIMIT_EXCEEDED",
      "The manual FAQ entry count is outside the allowed range",
      { details: { maximumEntries: MAX_KNOWLEDGE_FAQ_ENTRIES } },
    );
  }
  for (const entry of entries) {
    if (
      typeof entry.question !== "string" ||
      typeof entry.answer !== "string" ||
      normalizeKnowledgeText(entry.question).length === 0 ||
      normalizeKnowledgeText(entry.answer).length === 0 ||
      entry.question.length > MAX_KNOWLEDGE_FAQ_QUESTION_CHARACTERS ||
      entry.answer.length > MAX_KNOWLEDGE_FAQ_ANSWER_CHARACTERS
    ) {
      throw invalidManualFaq();
    }
  }
}

function validateChunkSize(maximumCharacters: number): void {
  if (
    !Number.isSafeInteger(maximumCharacters) ||
    maximumCharacters < MIN_KNOWLEDGE_CHUNK_CHARACTERS ||
    maximumCharacters > MAX_KNOWLEDGE_CHUNK_CHARACTERS
  ) {
    throw knowledgeIngestionFailure(
      "KNOWLEDGE_INVALID_CHUNK_SIZE",
      "The Knowledge chunk size is invalid",
      {
        details: {
          minimumCharacters: MIN_KNOWLEDGE_CHUNK_CHARACTERS,
          maximumCharacters: MAX_KNOWLEDGE_CHUNK_CHARACTERS,
        },
      },
    );
  }
}

function splitBounded(
  value: string,
  maximumCharacters: number,
): readonly string[] {
  if (value.length <= maximumCharacters) return [value];
  const parts: string[] = [];
  const paragraphs = value.split("\n");
  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) continue;
    const words = paragraph.split(" ");
    let current = "";
    for (const word of words) {
      if (word.length > maximumCharacters) {
        if (current.length > 0) parts.push(current);
        parts.push(...splitLongToken(word, maximumCharacters));
        current = "";
        continue;
      }
      const combined = current.length === 0 ? word : `${current} ${word}`;
      if (combined.length <= maximumCharacters) {
        current = combined;
      } else {
        parts.push(current);
        current = word;
      }
    }
    if (current.length > 0) parts.push(current);
  }
  return parts;
}

function splitLongToken(
  value: string,
  maximumCharacters: number,
): readonly string[] {
  const parts: string[] = [];
  let offset = 0;
  while (offset < value.length) {
    let end = Math.min(value.length, offset + maximumCharacters);
    if (
      end < value.length &&
      /[\uD800-\uDBFF]/u.test(value.charAt(end - 1)) &&
      /[\uDC00-\uDFFF]/u.test(value.charAt(end))
    ) {
      end -= 1;
    }
    parts.push(value.slice(offset, end));
    offset = end;
  }
  return parts;
}

function deduplicateLocations(
  locations: readonly KnowledgeSourceLocation[],
): readonly KnowledgeSourceLocation[] {
  const seen = new Set<string>();
  return locations.filter((location) => {
    const identity = canonicalJson(location);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function locationMatchesSource(
  location: KnowledgeSourceLocation,
  sourceType: KnowledgeSourceType,
): boolean {
  if (location.kind !== sourceType) return false;
  switch (location.kind) {
    case "TEXT":
      return validRange(location.startLine, location.endLine);
    case "MARKDOWN":
      return (
        validRange(location.startLine, location.endLine) &&
        location.headingPath.every(
          (value) => typeof value === "string" && value.length > 0,
        )
      );
    case "PDF":
      return (
        Number.isSafeInteger(location.pageNumber) && location.pageNumber > 0
      );
    case "MANUAL_FAQ":
      return (
        Number.isSafeInteger(location.entryNumber) && location.entryNumber > 0
      );
  }
}

function validRange(start: number, end: number): boolean {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start > 0 &&
    end >= start
  );
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw invalidManualFaq();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidManualFaq(): ApplicationFailure {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_MANUAL_FAQ_INVALID",
    "The manual FAQ artifact is invalid",
  );
}

function extractorContractFailure(): ApplicationFailure {
  return knowledgeIngestionFailure(
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "The Knowledge extractor returned an invalid result",
    { category: "INTERNAL" },
  );
}
