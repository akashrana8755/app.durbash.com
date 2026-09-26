import { applicationFailure } from "@durbash/shared";

import type { ProcessedKnowledgeChunk } from "./knowledge-ingestion.js";
import {
  MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS,
  MAX_KNOWLEDGE_QA_ENTRIES,
  MAX_KNOWLEDGE_QA_EVIDENCE,
  MAX_KNOWLEDGE_QA_QUESTION_CHARACTERS,
  type GeneratedKnowledgeQaEntry,
  type KnowledgeQaEvidence,
} from "./knowledge-qa.js";

export function knowledgeQaFailure(
  code: string,
  safeMessage: string,
  retryable = false,
) {
  return applicationFailure({
    code,
    safeMessage,
    category: retryable ? "DEPENDENCY" : "VALIDATION",
    retryable,
  });
}

/** AI answers are intentionally extractive in this MVP. A fluent model
 * paraphrase cannot prove financial facts; every answer must be a contiguous
 * excerpt in its cited evidence. Reviewers can edit it before approval. */
export function validateGeneratedKnowledgeQaEntries(
  output: unknown,
  chunks: readonly ProcessedKnowledgeChunk[],
  maxEntries = MAX_KNOWLEDGE_QA_ENTRIES,
): readonly GeneratedKnowledgeQaEntry[] {
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0 ||
    maxEntries > MAX_KNOWLEDGE_QA_ENTRIES ||
    !record(output) ||
    !exactKeys(output, ["entries"]) ||
    !Array.isArray(output["entries"]) ||
    output["entries"].length > maxEntries
  ) {
    throw invalidOutput();
  }
  const chunkByIndex = new Map(
    chunks.map((chunk) => [chunk.chunkIndex, chunk]),
  );
  const result: GeneratedKnowledgeQaEntry[] = [];
  for (const raw of output["entries"] as unknown[]) {
    if (
      !record(raw) ||
      !exactKeys(raw, ["question", "answer", "evidence"]) ||
      !boundedText(raw["question"], MAX_KNOWLEDGE_QA_QUESTION_CHARACTERS) ||
      !boundedText(raw["answer"], MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS) ||
      !Array.isArray(raw["evidence"]) ||
      raw["evidence"].length < 1 ||
      raw["evidence"].length > MAX_KNOWLEDGE_QA_EVIDENCE
    ) {
      throw invalidOutput();
    }
    const evidence: KnowledgeQaEvidence[] = [];
    for (const citation of raw["evidence"] as unknown[]) {
      if (
        !record(citation) ||
        !exactKeys(citation, ["chunkIndex", "quote"]) ||
        typeof citation["chunkIndex"] !== "number" ||
        !Number.isSafeInteger(citation["chunkIndex"]) ||
        !boundedText(citation["quote"], MAX_KNOWLEDGE_QA_ANSWER_CHARACTERS)
      ) {
        throw invalidOutput();
      }
      const chunk = chunkByIndex.get(citation["chunkIndex"]);
      const quote = citation["quote"].trim();
      if (chunk === undefined || !chunk.content.includes(quote))
        throw invalidOutput();
      evidence.push({
        chunkIndex: chunk.chunkIndex,
        quote,
        locations: chunk.locations,
      });
    }
    const answer = raw["answer"].trim();
    if (!evidence.some(({ quote }) => quote.includes(answer)))
      throw invalidOutput();
    result.push({
      question: raw["question"].trim(),
      answer,
      // The complete source remains available in the review document. Its
      // unrelated statements must not become this answer's cited evidence.
      evidence: evidence
        .filter(({ quote }) => quote.includes(answer))
        .map((citation) => ({ ...citation, quote: answer })),
    });
  }
  return deduplicateKnowledgeQaEntries(result);
}

export function deduplicateKnowledgeQaEntries(
  entries: readonly GeneratedKnowledgeQaEntry[],
): readonly GeneratedKnowledgeQaEntry[] {
  const seen = new Set<string>();
  return entries.filter(({ question, answer }) => {
    // Question casing is stylistic. Answer casing can distinguish product
    // identifiers, URLs, or other factual values and must remain significant.
    const key = `${canonical(question).toLowerCase()}\u0000${canonical(answer)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function canonical(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function boundedText(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= limit
  );
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidOutput() {
  return knowledgeQaFailure(
    "KNOWLEDGE_QA_INVALID_OUTPUT",
    "Generated Q&A did not match its source evidence. Retry generation or add a manual answer.",
  );
}
