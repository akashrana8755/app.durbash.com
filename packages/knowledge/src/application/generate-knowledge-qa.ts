import { isApplicationFailure } from "@durbash/shared";

import type {
  KnowledgeArtifact,
  ProcessedKnowledgeArtifact,
} from "../domain/knowledge-ingestion.js";
import {
  normalizeKnowledgeText,
  parseManualFaqArtifact,
} from "../domain/knowledge-ingestion-rules.js";
import {
  KNOWLEDGE_QA_PROMPT_VERSION,
  MAX_KNOWLEDGE_QA_AI_CHARACTERS,
  MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS,
  MAX_KNOWLEDGE_QA_ENTRIES,
  MAX_KNOWLEDGE_QA_QUESTION_CHARACTERS,
  type GeneratedKnowledgeQaDocument,
  type GeneratedKnowledgeQaEntry,
  type KnowledgeQaEvidence,
} from "../domain/knowledge-qa.js";
import {
  deduplicateKnowledgeQaEntries,
  knowledgeQaFailure,
  validateGeneratedKnowledgeQaEntries,
} from "../domain/knowledge-qa-rules.js";
import type {
  KnowledgeQaGenerator,
  KnowledgeQaModel,
} from "./ports/knowledge-qa-generator.js";
import type { KnowledgeArtifactProcessor } from "./process-knowledge-artifact.js";

export interface GroundedKnowledgeQaGeneratorOptions {
  readonly processor: Pick<KnowledgeArtifactProcessor, "process">;
  /** Omission deliberately selects extractive drafts, never simulated AI. */
  readonly model?: KnowledgeQaModel;
  readonly timeoutMs?: number;
}

/** Extraction is shared with governed ingestion. Generating drafts does not
 * modify a corpus or approve answers. A failure never silently downgrades AI
 * generation to the local mode. */
export class GroundedKnowledgeQaGenerator implements KnowledgeQaGenerator {
  readonly #timeoutMs: number;

  constructor(private readonly options: GroundedKnowledgeQaGeneratorOptions) {
    this.#timeoutMs = options.timeoutMs ?? 120_000;
    if (
      !Number.isSafeInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1 ||
      this.#timeoutMs > 180_000
    ) {
      throw new RangeError(
        "Knowledge Q&A timeout must be between 1 and 180000 milliseconds",
      );
    }
  }

  async generate(request: {
    readonly artifact: KnowledgeArtifact;
    readonly signal?: AbortSignal;
  }): Promise<GeneratedKnowledgeQaDocument> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted === true) controller.abort();
    const timeout = setTimeout(abort, this.#timeoutMs);
    try {
      return await deadline(
        this.#generate(request.artifact, controller.signal),
        controller.signal,
      );
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abort);
    }
  }

  async #generate(
    artifact: KnowledgeArtifact,
    signal: AbortSignal,
  ): Promise<GeneratedKnowledgeQaDocument> {
    checkAbort(signal);
    const processed = await this.options.processor.process(artifact);
    checkAbort(signal);
    if (artifact.sourceType === "MANUAL_FAQ") {
      const entries = manualEntries(artifact, processed);
      return {
        processed,
        entries,
        generation: {
          mode: "MANUAL",
          provider: "manual",
          model: null,
          promptVersion: KNOWLEDGE_QA_PROMPT_VERSION,
        },
      };
    }

    const model = this.options.model;
    if (model === undefined) {
      const entries = extractiveEntries(processed);
      return {
        processed,
        entries,
        generation: {
          mode: "EXTRACTIVE",
          provider: "local",
          model: null,
          promptVersion: KNOWLEDGE_QA_PROMPT_VERSION,
        },
      };
    }
    if (processed.normalizedContent.length > MAX_KNOWLEDGE_QA_AI_CHARACTERS) {
      throw knowledgeQaFailure(
        "KNOWLEDGE_QA_GENERATION_LIMIT",
        "AI generation supports up to 128,000 extracted characters per document. Split this document into smaller sources.",
      );
    }
    const entries: GeneratedKnowledgeQaEntry[] = [];
    // Every original passage is covered; oversized documents fail explicitly.
    // Never truncate the source silently or return a partially generated draft.
    for (let offset = 0; offset < processed.chunks.length; offset += 12) {
      checkAbort(signal);
      const batch = processed.chunks.slice(offset, offset + 12);
      const remaining = MAX_KNOWLEDGE_QA_ENTRIES - entries.length;
      if (remaining <= 0) throw generationLimit();
      let output: unknown;
      try {
        output = await model.generate({
          passages: batch,
          maxEntries: remaining,
          signal,
        });
      } catch (error) {
        checkAbort(signal);
        if (
          isApplicationFailure(error) &&
          error.code.startsWith("KNOWLEDGE_QA_")
        )
          throw error;
        throw knowledgeQaFailure(
          "KNOWLEDGE_QA_PROVIDER_FAILED",
          "Q&A generation is unavailable. Retry the source when the provider is available.",
          true,
        );
      }
      checkAbort(signal);
      entries.push(
        ...validateGeneratedKnowledgeQaEntries(output, batch, remaining),
      );
    }
    return {
      processed,
      entries: deduplicateKnowledgeQaEntries(entries),
      generation: {
        mode: "AI",
        provider: model.provider,
        model: model.model,
        promptVersion: KNOWLEDGE_QA_PROMPT_VERSION,
      },
    };
  }
}

function manualEntries(
  artifact: KnowledgeArtifact,
  processed: ProcessedKnowledgeArtifact,
): readonly GeneratedKnowledgeQaEntry[] {
  const entries = parseManualFaqArtifact(artifact.bytes);
  if (entries.length > MAX_KNOWLEDGE_QA_ENTRIES) throw generationLimit();
  return deduplicateKnowledgeQaEntries(
    entries.map((entry, index) => {
      const answer = normalizeKnowledgeText(entry.answer);
      const question = normalizeKnowledgeText(entry.question);
      if (
        answer.length > MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS ||
        question.length > MAX_KNOWLEDGE_QA_QUESTION_CHARACTERS
      ) {
        throw knowledgeQaFailure(
          "KNOWLEDGE_QA_ANSWER_TOO_LONG",
          "Each reviewed answer supports up to 4,000 characters. Split longer answers into separate questions.",
        );
      }
      const chunks = processed.chunks.filter((chunk) =>
        chunk.locations.some(
          (location) =>
            location.kind === "MANUAL_FAQ" &&
            location.entryNumber === index + 1,
        ),
      );
      if (chunks.length === 0) {
        throw knowledgeQaFailure(
          "KNOWLEDGE_QA_MISSING_EVIDENCE",
          "A manual answer could not be linked to its source passage.",
        );
      }
      const evidence: KnowledgeQaEvidence[] = [];
      let remaining = answer;
      for (const chunk of chunks) {
        // One ingestion chunk can contain several FAQ entries. Persist only
        // this answer's excerpt, never its unreviewed neighbouring answers.
        remaining = remaining.trimStart();
        const quote = longestContainedPrefix(remaining, chunk.content);
        if (quote.length === 0) continue;
        evidence.push({
          chunkIndex: chunk.chunkIndex,
          quote,
          locations: chunk.locations.filter(
            (location) =>
              location.kind === "MANUAL_FAQ" &&
              location.entryNumber === index + 1,
          ),
        });
        remaining = remaining.slice(quote.length);
      }
      if (remaining.trim().length > 0 || evidence.length === 0) {
        throw knowledgeQaFailure(
          "KNOWLEDGE_QA_MISSING_EVIDENCE",
          "A manual answer could not be linked to its source passage.",
        );
      }
      return {
        question,
        answer,
        evidence,
      };
    }),
  );
}

function longestContainedPrefix(value: string, passage: string): string {
  let low = 0;
  let high = Math.min(value.length, passage.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (passage.includes(value.slice(0, middle))) low = middle;
    else high = middle - 1;
  }
  return value.slice(0, low);
}

function extractiveEntries(
  processed: ProcessedKnowledgeArtifact,
): readonly GeneratedKnowledgeQaEntry[] {
  const entries: GeneratedKnowledgeQaEntry[] = [];
  for (const chunk of processed.chunks) {
    const markdownLocations = chunk.locations.filter(
      (location) => location.kind === "MARKDOWN",
    );
    let topic = markdownLocations[0]?.headingPath.at(-1);
    // Paragraph-sized answers retain qualifiers and conditions. We never
    // synthesize amounts, eligibility decisions, or missing explanations.
    for (const paragraph of chunk.content.split(/\n\s*\n/gu)) {
      const answer = paragraph.trim();
      if (answer.length === 0 || /^#{1,6}\s+[^\n]+$/u.test(answer)) continue;
      // Markdown extraction strips the # markers; use its heading provenance
      // to avoid treating a section title alone as a factual answer.
      const matchingHeading = markdownLocations.find(
        (location) => location.headingPath.at(-1) === answer,
      );
      if (matchingHeading !== undefined) {
        topic = matchingHeading.headingPath.at(-1);
        continue;
      }
      if (answer.length > MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS)
        throw generationLimit();
      entries.push({
        question: extractiveQuestion(answer, topic, entries.length + 1),
        answer,
        evidence: [
          {
            chunkIndex: chunk.chunkIndex,
            quote: answer,
            locations: chunk.locations,
          },
        ],
      });
    }
  }
  const unique = deduplicateKnowledgeQaEntries(entries);
  if (unique.length > MAX_KNOWLEDGE_QA_ENTRIES) throw generationLimit();
  return unique;
}

function extractiveQuestion(
  answer: string,
  heading: string | undefined,
  number: number,
): string {
  const questionLine = answer.split("\n")[0]?.trim();
  if (
    questionLine !== undefined &&
    /\?$/u.test(questionLine) &&
    questionLine.length < 300
  )
    return questionLine;
  const label = /^(?:[-*]\s*)?([\p{L}\p{N}][\p{L}\p{N} /&()-]{2,90}):\s/u.exec(
    answer,
  )?.[1];
  const topic = heading ?? label;
  if (topic !== undefined)
    return `What does the document say about ${topic.slice(0, 180)}?`;
  const topics: readonly [RegExp, string][] = [
    [
      /\beligib|\bapplicants?\b/iu,
      "What eligibility conditions does the document describe?",
    ],
    [
      /\binterest\s+rate|\bAPR\b/iu,
      "What interest-rate information does the document provide?",
    ],
    [
      /\bdocuments?\s+(?:required|needed)|\bKYC\b/iu,
      "What documents are required according to this source?",
    ],
    [
      /\bprocessing\s+fee|\bcharges?\b/iu,
      "What fees or charges does the document describe?",
    ],
    [
      /\btenure|\brepayment\b/iu,
      "What repayment or tenure terms does the document describe?",
    ],
    [
      /\bprepay|\bforeclos/iu,
      "What prepayment or foreclosure terms does the document describe?",
    ],
  ];
  return (
    topics.find(([pattern]) => pattern.test(answer))?.[1] ??
    `What information is provided in source passage ${number}?`
  );
}

function generationLimit() {
  return knowledgeQaFailure(
    "KNOWLEDGE_QA_GENERATION_LIMIT",
    "A document supports up to 128 Q&A drafts. Split this document into smaller sources.",
  );
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted)
    throw knowledgeQaFailure(
      "KNOWLEDGE_QA_TIMEOUT",
      "Q&A generation timed out or was cancelled. Retry the source.",
      true,
    );
}

async function deadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () =>
      reject(
        knowledgeQaFailure(
          "KNOWLEDGE_QA_TIMEOUT",
          "Q&A generation timed out or was cancelled. Retry the source.",
          true,
        ),
      );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    if (abort !== undefined) signal.removeEventListener("abort", abort);
  }
}
