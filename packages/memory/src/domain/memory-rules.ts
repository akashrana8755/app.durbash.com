import { applicationFailure, sha256 } from "@durbash/shared";

import type {
  ApplyMemoryCandidateInput,
  MemoryCandidate,
  MemoryCandidateDecisionCode,
  MemoryRecord,
  MemorySelectionRequest,
  ProposeMemoryCandidateInput,
} from "./memory.js";

export const MAX_MEMORY_CONTENT_LENGTH = 1_000;
export const MAX_MEMORY_SELECTION = 20;
export const MAX_MEMORY_QUERY_LENGTH = 512;
export const MAX_MEMORY_SEMANTIC_KEY_LENGTH = 128;
export const MAX_MEMORY_EXTRACTION_REASON_LENGTH = 256;
export const MAX_CONVERSATION_SUMMARY_LENGTH = 4_000;
export const MAX_CONVERSATION_SUMMARY_FACTS = 32;
export const MAX_SUMMARY_MERGE_ADDITIONS = 16;

const SEMANTIC_KEY_PATTERN = /^[a-z][a-z0-9._:-]*$/u;
const SHA_256_PATTERN = /^[a-f0-9]{64}$/u;

const FILLER_PATTERNS = new Set([
  "ok",
  "okay",
  "thanks",
  "thank you",
  "great",
  "sounds good",
  "yes",
  "no",
]);

export function normalizeMemoryContent(content: string): string {
  const normalized = content.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_MEMORY_CONTENT_LENGTH
  ) {
    throw applicationFailure({
      code: "MEMORY_INVALID_CONTENT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Memory content must contain between 1 and ${MAX_MEMORY_CONTENT_LENGTH} characters`,
    });
  }
  return normalized;
}

export function normalizedMemoryKey(
  input: Pick<ProposeMemoryCandidateInput, "proposedKind" | "proposedContent">,
): string {
  return [
    input.proposedKind,
    canonicalize(normalizeMemoryContent(input.proposedContent)),
  ].join(":");
}

export function semanticMemoryValueHash(value: string): string {
  return sha256(canonicalize(normalizeMemoryContent(value)));
}

export function semanticCandidateDedupeKey(
  semanticKey: string,
  semanticValueHash: string,
): string {
  return `${semanticKey}:${semanticValueHash}`;
}

type ValidatedLegacyCandidate = Omit<
  ProposeMemoryCandidateInput,
  | "semanticKey"
  | "semanticValueHash"
  | "importance"
  | "durability"
  | "sensitivity"
  | "extractionReason"
  | "policyVersion"
  | "entityType"
  | "entityReference"
> & {
  readonly normalizedKey: string;
  readonly semanticKey: string;
  readonly semanticValueHash: string;
  readonly importance: number;
  readonly durability: "SESSION" | "LONG_TERM";
  readonly sensitivity: "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";
  readonly extractionReason: string;
  readonly policyVersion: number;
  readonly entityType: string | null;
  readonly entityReference: string | null;
};

export function validateMemoryCandidate(
  input: ProposeMemoryCandidateInput,
): ValidatedLegacyCandidate {
  const proposedContent = normalizeMemoryContent(input.proposedContent);
  assertDurableContent(proposedContent);
  assertUnitInterval(input.confidence, "confidence");
  assertMemoryEvidence(input.evidence);
  const semanticKey =
    input.semanticKey ?? legacySemanticKey(input.proposedKind, proposedContent);
  const semanticValueHash =
    input.semanticValueHash ?? semanticMemoryValueHash(proposedContent);
  assertSemanticKey(semanticKey);
  assertSemanticValueHash(semanticValueHash);
  const importance = input.importance ?? 50;
  assertImportance(importance);
  const durability = input.durability ?? "LONG_TERM";
  assertDurability(durability);
  const sensitivity = input.sensitivity ?? "INTERNAL";
  assertSensitivity(sensitivity);
  const extractionReason = normalizeExtractionReason(
    input.extractionReason ?? "legacy_phase1_candidate",
  );
  const policyVersion = input.policyVersion ?? 0;
  assertLegacyPolicyVersion(policyVersion);
  const entity = normalizeEntityReference(
    input.entityType ?? null,
    input.entityReference ?? null,
  );
  return {
    candidateId: input.candidateId,
    contactId: input.contactId,
    conversationId: input.conversationId,
    sourceAgentRunId: input.sourceAgentRunId,
    proposedKind: input.proposedKind,
    proposedContent,
    confidence: input.confidence,
    evidence: input.evidence,
    normalizedKey: normalizedMemoryKey({ ...input, proposedContent }),
    semanticKey,
    semanticValueHash,
    importance,
    durability,
    sensitivity,
    extractionReason,
    policyVersion,
    entityType: entity.entityType,
    entityReference: entity.entityReference,
  };
}

export type ValidatedApplyMemoryCandidateInput = ApplyMemoryCandidateInput & {
  readonly normalizedKey: string;
};

export function validateApplyMemoryCandidate(
  input: ApplyMemoryCandidateInput,
): ValidatedApplyMemoryCandidateInput {
  const proposedContent = normalizeMemoryContent(input.proposedContent);
  assertDurableContent(proposedContent);
  assertSemanticKey(input.semanticKey);
  assertSemanticValueHash(input.semanticValueHash);
  assertUnitInterval(input.confidence, "confidence");
  assertImportance(input.importance);
  assertDurability(input.durability);
  assertSensitivity(input.sensitivity);
  assertMemoryEvidence(input.evidence);
  assertPolicyVersion(input.policyVersion);
  const extractionReason = normalizeExtractionReason(input.extractionReason);
  const entity = normalizeEntityReference(
    input.entityType,
    input.entityReference,
  );
  return {
    ...input,
    proposedContent,
    extractionReason,
    entityType: entity.entityType,
    entityReference: entity.entityReference,
    normalizedKey: semanticCandidateDedupeKey(
      input.semanticKey,
      input.semanticValueHash,
    ),
  };
}

export interface MemoryCandidateDecisionContext {
  readonly activeMemory: Pick<MemoryRecord, "semanticValueHash"> | null;
  readonly hasIndependentEvidence: boolean;
  /** True only after the repository resolves newer direct evidence in-scope. */
  readonly newerDirectEvidence: boolean;
}

export function decideMemoryCandidate(
  candidate: Pick<
    MemoryCandidate,
    "confidence" | "durability" | "sensitivity" | "semanticValueHash"
  >,
  context: MemoryCandidateDecisionContext,
): MemoryCandidateDecisionCode {
  if (
    candidate.durability !== "LONG_TERM" ||
    candidate.sensitivity === "RESTRICTED"
  ) {
    return "REJECTED";
  }
  if (candidate.confidence < 0.75) return "REJECTED";
  if (context.activeMemory === null) {
    return "CREATED";
  }
  if (context.activeMemory.semanticValueHash === candidate.semanticValueHash) {
    return context.hasIndependentEvidence ? "REINFORCED" : "DUPLICATE";
  }
  return candidate.confidence >= 0.9 && context.newerDirectEvidence
    ? "SUPERSEDED"
    : "CONFLICT";
}

export function selectActiveMemory(
  records: readonly MemoryRecord[],
  request: MemorySelectionRequest,
): readonly MemoryRecord[] {
  const validated = validateMemorySelectionRequest(request);
  const references = new Set(validated.entityReferences.map(canonicalize));
  const queryTokens =
    validated.query === undefined
      ? null
      : new Set(tokenizeSearchText(validated.query));

  return records
    .filter(
      (record) =>
        record.contactId === validated.contactId &&
        record.status === "ACTIVE" &&
        (record.expiresAt === null || record.expiresAt > validated.now),
    )
    .map((record) => ({
      record,
      entityScore: entityMatchScore(record, references),
      overlapScore:
        queryTokens === null ? 0 : tokenOverlapScore(record, queryTokens),
    }))
    .filter(
      ({ entityScore, overlapScore }) =>
        queryTokens === null || entityScore > 0 || overlapScore > 0,
    )
    .sort((left, right) => {
      if (right.entityScore !== left.entityScore) {
        return right.entityScore - left.entityScore;
      }
      if (right.overlapScore !== left.overlapScore) {
        return right.overlapScore - left.overlapScore;
      }
      if (right.record.importance !== left.record.importance) {
        return right.record.importance - left.record.importance;
      }
      if (right.record.confidence !== left.record.confidence) {
        return right.record.confidence - left.record.confidence;
      }
      if (
        right.record.createdAt.getTime() !== left.record.createdAt.getTime()
      ) {
        return (
          right.record.createdAt.getTime() - left.record.createdAt.getTime()
        );
      }
      return left.record.memoryId.localeCompare(right.record.memoryId);
    })
    .slice(0, validated.limit)
    .map(({ record }) => record);
}

export function validateMemorySelectionRequest(
  request: MemorySelectionRequest,
): MemorySelectionRequest {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > MAX_MEMORY_SELECTION
  ) {
    throw applicationFailure({
      code: "MEMORY_INVALID_LIMIT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Memory selection limit must be between 1 and ${MAX_MEMORY_SELECTION}`,
    });
  }
  if (Number.isNaN(request.now.getTime())) {
    throw applicationFailure({
      code: "MEMORY_INVALID_TIMESTAMP",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The memory selection timestamp is invalid",
    });
  }
  if (request.query === undefined) return request;
  if (request.query.length > MAX_MEMORY_QUERY_LENGTH) {
    throw invalidMemoryQuery();
  }
  const query = request.query.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (
    query.length === 0 ||
    query.length > MAX_MEMORY_QUERY_LENGTH ||
    tokenizeSearchText(query).length === 0
  ) {
    throw invalidMemoryQuery();
  }
  return { ...request, query };
}

export function validateConversationSummary(
  summary: string,
  throughSequence: number,
): string {
  const normalized = summary.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_CONVERSATION_SUMMARY_LENGTH
  ) {
    throw applicationFailure({
      code: "MEMORY_INVALID_SUMMARY",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The conversation summary is invalid",
    });
  }
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 1) {
    throw applicationFailure({
      code: "MEMORY_INVALID_SUMMARY_SEQUENCE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The conversation summary sequence is invalid",
    });
  }
  return normalized;
}

/**
 * Pure, deterministic and bounded summary consolidation. Existing and new
 * sentence-like facts are normalized and de-duplicated; when the fixed budget
 * is exceeded, the newest facts win so repeated incremental application has a
 * stable result and cannot grow without bound.
 */
export function mergeConversationSummary(
  currentSummary: string | null,
  additions: readonly string[],
): string {
  if (additions.length > MAX_SUMMARY_MERGE_ADDITIONS) {
    throw invalidConversationSummaryMerge();
  }
  const existingFacts =
    currentSummary === null
      ? []
      : splitSummaryFacts(normalizeSummaryText(currentSummary));
  const newFacts = additions.map(normalizeSummaryFragment);
  const facts: string[] = [];
  const indexes = new Map<string, number>();
  for (const fact of [...existingFacts, ...newFacts]) {
    const key = canonicalize(fact);
    const existingIndex = indexes.get(key);
    if (existingIndex !== undefined) {
      facts.splice(existingIndex, 1);
      reindexSummaryFacts(facts, indexes);
    }
    facts.push(fact);
    indexes.set(key, facts.length - 1);
  }
  while (facts.length > MAX_CONVERSATION_SUMMARY_FACTS) facts.shift();
  let merged = facts.join(" ");
  while (merged.length > MAX_CONVERSATION_SUMMARY_LENGTH && facts.length > 1) {
    facts.shift();
    merged = facts.join(" ");
  }
  if (merged.length === 0 || merged.length > MAX_CONVERSATION_SUMMARY_LENGTH) {
    throw invalidConversationSummaryMerge();
  }
  return merged;
}

/**
 * Removes exact sentence-like facts before a replacement is merged. The
 * operation is deliberately exact: callers must possess the accepted prior
 * fact and cannot erase unrelated summary content by supplying a substring.
 */
export function removeConversationSummaryFacts(
  currentSummary: string | null,
  removals: readonly string[],
): string | null {
  if (currentSummary === null || removals.length === 0) return currentSummary;
  if (removals.length > MAX_SUMMARY_MERGE_ADDITIONS) {
    throw invalidConversationSummaryMerge();
  }
  const removalKeys = new Set(
    removals.map((removal) => canonicalize(normalizeSummaryFragment(removal))),
  );
  const retained = splitSummaryFacts(
    normalizeSummaryText(currentSummary),
  ).filter((fact) => !removalKeys.has(canonicalize(fact)));
  return retained.length === 0 ? null : retained.join(" ");
}

function entityMatchScore(
  record: MemoryRecord,
  references: Set<string>,
): number {
  if (record.entityReference === null) return 0;
  return references.has(canonicalize(record.entityReference)) ? 1 : 0;
}

function tokenOverlapScore(
  record: MemoryRecord,
  queryTokens: ReadonlySet<string>,
): number {
  const searchableTokens = new Set(
    tokenizeSearchText(
      [record.content, record.entityType, record.entityReference]
        .filter((value): value is string => value !== null)
        .join(" "),
    ),
  );
  let matches = 0;
  for (const token of queryTokens) {
    if (searchableTokens.has(token)) matches += 1;
  }
  return matches;
}

function tokenizeSearchText(value: string): readonly string[] {
  return (
    value
      .normalize("NFKC")
      .toLocaleLowerCase("en-US")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function canonicalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function legacySemanticKey(kind: string, content: string): string {
  return `legacy.${kind.toLocaleLowerCase("en-US")}.${sha256({
    kind,
    content: canonicalize(content),
  }).slice(0, 32)}`;
}

function assertDurableContent(content: string): void {
  if (!FILLER_PATTERNS.has(canonicalize(content))) return;
  throw applicationFailure({
    code: "MEMORY_NON_DURABLE_CONTENT",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The proposed memory is not durable relationship context",
  });
}

function assertSemanticKey(value: string): void {
  if (
    value.length === 0 ||
    value.length > MAX_MEMORY_SEMANTIC_KEY_LENGTH ||
    !SEMANTIC_KEY_PATTERN.test(value)
  ) {
    throw applicationFailure({
      code: "MEMORY_INVALID_SEMANTIC_KEY",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The memory semantic key is invalid",
    });
  }
}

function assertSemanticValueHash(value: string): void {
  if (!SHA_256_PATTERN.test(value)) {
    throw applicationFailure({
      code: "MEMORY_INVALID_SEMANTIC_VALUE_HASH",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The memory semantic value hash must be a SHA-256 digest",
    });
  }
}

function assertImportance(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100) {
    throw applicationFailure({
      code: "MEMORY_INVALID_IMPORTANCE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Memory importance must be an integer from zero to 100",
    });
  }
}

function assertDurability(value: string): void {
  if (value === "SESSION" || value === "LONG_TERM") return;
  throw applicationFailure({
    code: "MEMORY_INVALID_DURABILITY",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The memory durability is invalid",
  });
}

function assertSensitivity(value: string): void {
  if (
    value === "PUBLIC" ||
    value === "INTERNAL" ||
    value === "CONFIDENTIAL" ||
    value === "RESTRICTED"
  ) {
    return;
  }
  throw applicationFailure({
    code: "MEMORY_INVALID_SENSITIVITY",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The memory sensitivity is invalid",
  });
}

function assertMemoryEvidence(
  evidence: Pick<MemoryCandidate["evidence"], "type" | "id">,
): void {
  if (
    evidence.type.trim().length === 0 ||
    evidence.type.length > 100 ||
    evidence.id.trim().length === 0 ||
    evidence.id.length > 200
  ) {
    throw applicationFailure({
      code: "MEMORY_EVIDENCE_REQUIRED",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Memory candidates require bounded evidence",
    });
  }
}

function assertPolicyVersion(value: number): void {
  if (value === 1) return;
  throw applicationFailure({
    code: "MEMORY_UNSUPPORTED_POLICY_VERSION",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The memory state policy version is unsupported",
  });
}

function assertLegacyPolicyVersion(value: number): void {
  if (value === 0 || value === 1) return;
  throw applicationFailure({
    code: "MEMORY_UNSUPPORTED_POLICY_VERSION",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The memory state policy version is unsupported",
  });
}

function normalizeExtractionReason(value: string): string {
  const normalized = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_MEMORY_EXTRACTION_REASON_LENGTH
  ) {
    throw applicationFailure({
      code: "MEMORY_INVALID_EXTRACTION_REASON",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The memory extraction reason is invalid",
    });
  }
  return normalized;
}

function normalizeEntityReference(
  entityType: string | null,
  entityReference: string | null,
): {
  readonly entityType: string | null;
  readonly entityReference: string | null;
} {
  if ((entityType === null) !== (entityReference === null)) {
    throw invalidEntityReference();
  }
  if (entityType === null || entityReference === null) {
    return { entityType: null, entityReference: null };
  }
  const normalizedType = entityType.normalize("NFKC").trim();
  const normalizedReference = entityReference.normalize("NFKC").trim();
  if (
    normalizedType.length === 0 ||
    normalizedType.length > 100 ||
    normalizedReference.length === 0 ||
    normalizedReference.length > 200
  ) {
    throw invalidEntityReference();
  }
  return {
    entityType: normalizedType,
    entityReference: normalizedReference,
  };
}

function invalidEntityReference() {
  return applicationFailure({
    code: "MEMORY_INVALID_ENTITY_REFERENCE",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "Memory entity references must be paired and bounded",
  });
}

function normalizeSummaryText(value: string): string {
  const normalized = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_CONVERSATION_SUMMARY_LENGTH
  ) {
    throw invalidConversationSummaryMerge();
  }
  return normalized;
}

function normalizeSummaryFragment(value: string): string {
  const normalized = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_MEMORY_CONTENT_LENGTH
  ) {
    throw invalidConversationSummaryMerge();
  }
  return normalized;
}

function splitSummaryFacts(summary: string): readonly string[] {
  return (summary.match(/[^.!?]+(?:[.!?]+|$)/gu) ?? [summary])
    .map((fact) => fact.trim())
    .filter((fact) => fact.length > 0);
}

function reindexSummaryFacts(
  facts: readonly string[],
  indexes: Map<string, number>,
): void {
  indexes.clear();
  facts.forEach((fact, index) => indexes.set(canonicalize(fact), index));
}

function invalidConversationSummaryMerge() {
  return applicationFailure({
    code: "MEMORY_INVALID_SUMMARY_MERGE",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The incremental conversation summary input is invalid",
  });
}

function invalidMemoryQuery() {
  return applicationFailure({
    code: "MEMORY_INVALID_QUERY",
    category: "VALIDATION",
    retryable: false,
    safeMessage: `Memory queries must contain searchable text within ${MAX_MEMORY_QUERY_LENGTH} characters`,
  });
}

function assertUnitInterval(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw applicationFailure({
      code: "MEMORY_INVALID_SCORE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Memory ${name} must be between zero and one`,
    });
  }
}
