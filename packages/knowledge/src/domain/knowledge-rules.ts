import { applicationFailure } from "@durbash/shared";

import type {
  ChunkDraft,
  KnowledgeChunk,
  KnowledgeChannelCandidate,
  KnowledgeEvidence,
  KnowledgeDocumentStatus,
  KnowledgeSearchResult,
  ScoredKnowledgeChunk,
  SearchKnowledgeRequest,
} from "./knowledge.js";

export const MAX_KNOWLEDGE_QUERY_LENGTH = 512;
export const MAX_KNOWLEDGE_RESULTS = 10;
export const MAX_KNOWLEDGE_CANDIDATES = 100;

const RECIPROCAL_RANK_FUSION_K = 60;
const MAXIMUM_TWO_CHANNEL_FUSION_SCORE = 2 / (RECIPROCAL_RANK_FUSION_K + 1);

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "can",
  "for",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "we",
]);

const ALLOWED_SOURCE_TRANSITIONS: Readonly<
  Record<KnowledgeDocumentStatus, readonly KnowledgeDocumentStatus[]>
> = {
  DRAFT: ["PROCESSING", "ARCHIVED"],
  PROCESSING: ["READY", "FAILED", "ARCHIVED"],
  READY: ["ARCHIVED"],
  FAILED: ["ARCHIVED"],
  ARCHIVED: [],
};

export function tokenizeKnowledgeQuery(query: string): readonly string[] {
  const normalized = query.normalize("NFKC").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_KNOWLEDGE_QUERY_LENGTH
  ) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_QUERY",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Knowledge queries must contain between 1 and ${MAX_KNOWLEDGE_QUERY_LENGTH} characters`,
    });
  }
  const tokens = normalized
    .toLocaleLowerCase("en-US")
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((token) => !STOP_WORDS.has(token));
  const unique = [...new Set(tokens ?? [])];
  if (unique.length === 0) {
    throw applicationFailure({
      code: "KNOWLEDGE_QUERY_HAS_NO_SEARCH_TERMS",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The knowledge query contains no searchable terms",
    });
  }
  return unique;
}

export function validateKnowledgeSearchRequest(
  request: SearchKnowledgeRequest,
): readonly string[] {
  validateSearchOptions(request);
  return tokenizeKnowledgeQuery(request.query);
}

export function scoreKnowledgeChunks(
  chunks: readonly KnowledgeChunk[],
  query: string,
): readonly ScoredKnowledgeChunk[] {
  const terms = tokenizeKnowledgeQuery(query);
  const normalizedQuery = canonicalize(query);
  const scored = chunks
    .map((chunk) => {
      const content = canonicalize(chunk.content);
      const title = canonicalize(chunk.sourceTitle);
      const matchedTerms = terms.filter((term) => containsTerm(content, term));
      const coverage = matchedTerms.length / terms.length;
      const frequency = matchedTerms.reduce(
        (total, term) => total + countTerm(content, term),
        0,
      );
      const titleMatches = terms.filter((term) =>
        containsTerm(title, term),
      ).length;
      const phraseBonus = content.includes(normalizedQuery) ? 1 : 0;
      const authorityBonus = chunk.authority === "APPROVED" ? 0.25 : 0;
      const score =
        coverage * 3 +
        Math.min(frequency, 5) * 0.2 +
        titleMatches * 0.25 +
        phraseBonus +
        authorityBonus;
      return { chunk, score, matchedTerms };
    })
    .filter((candidate) => candidate.matchedTerms.length > 0)
    .sort(compareLegacyScoredChunks);
  return scored.map((candidate, index) => ({
    chunk: candidate.chunk,
    lexicalRank: index + 1,
    lexicalScore: candidate.score,
    semanticRank: null,
    semanticScore: null,
    fusionScore: 0,
    score: candidate.score,
    matchedTerms: candidate.matchedTerms,
  }));
}

/** Deterministically unions independently ranked lexical and semantic lanes,
 * applies RRF(k=60), then applies the versioned Phase 9 evidence reranker. */
export function fuseKnowledgeCandidateChannels(
  query: string,
  lexicalCandidates: readonly KnowledgeChannelCandidate[],
  semanticCandidates: readonly KnowledgeChannelCandidate[],
  candidateLimit: number,
): readonly ScoredKnowledgeChunk[] {
  const terms = tokenizeKnowledgeQuery(query);
  validateCandidateLimit(candidateLimit);
  const lexical = rankChannel(lexicalCandidates, "lexical");
  const semantic = rankChannel(semanticCandidates, "semantic");
  const merged = new Map<
    string,
    {
      chunk: KnowledgeChunk;
      lexicalRank: number | null;
      lexicalScore: number | null;
      semanticRank: number | null;
      semanticScore: number | null;
    }
  >();

  for (const candidate of lexical) {
    merged.set(chunkIdentity(candidate.chunk), {
      chunk: candidate.chunk,
      lexicalRank: candidate.rank,
      lexicalScore: candidate.score,
      semanticRank: null,
      semanticScore: null,
    });
  }
  for (const candidate of semantic) {
    const identity = chunkIdentity(candidate.chunk);
    const existing = merged.get(identity);
    if (existing === undefined) {
      merged.set(identity, {
        chunk: candidate.chunk,
        lexicalRank: null,
        lexicalScore: null,
        semanticRank: candidate.rank,
        semanticScore: candidate.score,
      });
      continue;
    }
    assertSameChunk(existing.chunk, candidate.chunk);
    existing.semanticRank = candidate.rank;
    existing.semanticScore = candidate.score;
  }

  return [...merged.values()]
    .map((candidate): ScoredKnowledgeChunk => {
      const content = canonicalize(candidate.chunk.content);
      const matchedTerms = terms.filter((term) => containsTerm(content, term));
      const fusionScore = roundScore(
        reciprocalRank(candidate.lexicalRank) +
          reciprocalRank(candidate.semanticRank),
      );
      const normalizedFusion = Math.min(
        1,
        fusionScore / MAXIMUM_TWO_CHANNEL_FUSION_SCORE,
      );
      const lexicalSignal =
        candidate.lexicalRank === null
          ? 0
          : Math.max(0.65, matchedTerms.length / terms.length);
      const semanticSignal =
        candidate.semanticScore === null
          ? 0
          : Math.max(0, Math.min(1, candidate.semanticScore));
      const authoritySignal = candidate.chunk.authority === "APPROVED" ? 1 : 0;
      const score = roundScore(
        Math.min(
          1,
          normalizedFusion * 0.8 +
            Math.max(lexicalSignal, semanticSignal) * 0.18 +
            authoritySignal * 0.02,
        ),
      );
      return {
        chunk: candidate.chunk,
        lexicalRank: candidate.lexicalRank,
        lexicalScore: candidate.lexicalScore,
        semanticRank: candidate.semanticRank,
        semanticScore: candidate.semanticScore,
        fusionScore,
        score,
        matchedTerms,
      };
    })
    .sort(compareScoredChunks)
    .slice(0, candidateLimit);
}

export function selectKnowledgeEvidence(
  request: SearchKnowledgeRequest,
  candidates: readonly ScoredKnowledgeChunk[],
): KnowledgeSearchResult {
  validateKnowledgeSearchRequest(request);
  const reliable = candidates
    .filter((candidate) => candidate.score >= request.minimumScore)
    .sort(compareScoredChunks);
  const selected = reliable.slice(0, request.limit);
  if (selected.length === 0) {
    return {
      kind: "NO_RELIABLE_EVIDENCE",
      retrievalRunId: request.retrievalRunId,
    };
  }
  const evidence = selected.map(toEvidence);
  const conflicts = detectClaimConflicts(reliable);
  if (conflicts.length > 0) {
    return {
      kind: "KNOWLEDGE_CONFLICT",
      retrievalRunId: request.retrievalRunId,
      evidence,
      conflictKeys: conflicts,
    };
  }
  return { kind: "FOUND", retrievalRunId: request.retrievalRunId, evidence };
}

export function chunkKnowledgeDocument(
  content: string,
  maximumCharacters = 1_200,
): readonly ChunkDraft[] {
  const normalized = content
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter((paragraph) => paragraph.length > 0);
  if (normalized.length === 0) {
    throw applicationFailure({
      code: "KNOWLEDGE_EMPTY_DOCUMENT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The knowledge document is empty",
    });
  }
  if (
    !Number.isSafeInteger(maximumCharacters) ||
    maximumCharacters < 200 ||
    maximumCharacters > 4_000
  ) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_CHUNK_SIZE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The knowledge chunk size is invalid",
    });
  }

  const chunks: string[] = [];
  let current = "";
  for (const paragraph of normalized) {
    for (const part of splitLongParagraph(paragraph, maximumCharacters)) {
      const combined = current.length === 0 ? part : `${current}\n\n${part}`;
      if (combined.length <= maximumCharacters) {
        current = combined;
      } else {
        chunks.push(current);
        current = part;
      }
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.map((chunk, chunkIndex) => ({ chunkIndex, content: chunk }));
}

export function assertKnowledgeSourceTransition(
  current: KnowledgeDocumentStatus,
  next: KnowledgeDocumentStatus,
): void {
  if (current === next) return;
  if (!ALLOWED_SOURCE_TRANSITIONS[current].includes(next)) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_SOURCE_TRANSITION",
      category: "CONFLICT",
      retryable: false,
      safeMessage: "The knowledge source transition is not allowed",
      details: { current, next },
    });
  }
}

/** Version payloads may be assembled before publication, but are immutable
 * after either terminal processing outcome. Retrying a failed version must
 * create or resume a non-terminal version rather than rewrite history. */
export function assertKnowledgeDocumentContentMutable(
  status: KnowledgeDocumentStatus,
): void {
  if (status === "DRAFT" || status === "PROCESSING") return;
  throw applicationFailure({
    code: "KNOWLEDGE_DOCUMENT_VERSION_IMMUTABLE",
    category: "CONFLICT",
    retryable: false,
    safeMessage: "The processed Knowledge document version is immutable",
    details: { status },
  });
}

function validateSearchOptions(request: SearchKnowledgeRequest): void {
  if (
    !Number.isSafeInteger(request.retrievalPolicyVersion) ||
    request.retrievalPolicyVersion < 1 ||
    request.retrievalPolicyVersion > 2
  ) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_RETRIEVAL_POLICY_VERSION",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The Knowledge retrieval policy version is invalid",
    });
  }
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > MAX_KNOWLEDGE_RESULTS
  ) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_LIMIT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Knowledge result limits must be between 1 and ${MAX_KNOWLEDGE_RESULTS}`,
    });
  }
  if (!Number.isFinite(request.minimumScore) || request.minimumScore < 0) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_MINIMUM_SCORE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The knowledge minimum score is invalid",
    });
  }
}

function detectClaimConflicts(
  candidates: readonly ScoredKnowledgeChunk[],
): readonly string[] {
  const claims = new Map<string, Set<string>>();
  for (const { chunk } of candidates) {
    if (chunk.claimKey === null || chunk.claimValue === null) continue;
    const key = canonicalize(chunk.claimKey);
    const values = claims.get(key) ?? new Set<string>();
    values.add(canonicalize(chunk.claimValue));
    claims.set(key, values);
  }
  return [...claims.entries()]
    .filter(([, values]) => values.size > 1)
    .map(([key]) => key)
    .sort();
}

function toEvidence(candidate: ScoredKnowledgeChunk): KnowledgeEvidence {
  const { chunk } = candidate;
  return {
    chunkId: chunk.chunkId,
    sourceId: chunk.sourceId,
    versionId: chunk.versionId,
    sourceTitle: chunk.sourceTitle,
    chunkIndex: chunk.chunkIndex,
    excerpt: chunk.content.slice(0, 1_000),
    score: candidate.score,
    lexicalRank: candidate.lexicalRank,
    lexicalScore: candidate.lexicalScore,
    semanticRank: candidate.semanticRank,
    semanticScore: candidate.semanticScore,
    fusionScore: candidate.fusionScore,
    authority: chunk.authority,
    sensitivity: chunk.sensitivity,
    claimKey: chunk.claimKey,
    claimValue: chunk.claimValue,
  };
}

interface RankedChannelCandidate extends KnowledgeChannelCandidate {
  readonly rank: number;
}

function rankChannel(
  candidates: readonly KnowledgeChannelCandidate[],
  channel: "lexical" | "semantic",
): readonly RankedChannelCandidate[] {
  const deduplicated = new Map<string, KnowledgeChannelCandidate>();
  for (const candidate of candidates) {
    if (!Number.isFinite(candidate.score)) {
      throw applicationFailure({
        code: "KNOWLEDGE_INVALID_CANDIDATE_SCORE",
        category: "INTERNAL",
        retryable: false,
        safeMessage: `The ${channel} Knowledge candidate score is invalid`,
      });
    }
    const identity = chunkIdentity(candidate.chunk);
    const existing = deduplicated.get(identity);
    if (existing === undefined) {
      deduplicated.set(identity, candidate);
      continue;
    }
    assertSameChunk(existing.chunk, candidate.chunk);
    if (candidate.score > existing.score) {
      deduplicated.set(identity, candidate);
    }
  }
  return [...deduplicated.values()]
    .sort(compareChannelCandidates)
    .map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}

function validateCandidateLimit(candidateLimit: number): void {
  if (
    !Number.isSafeInteger(candidateLimit) ||
    candidateLimit < 1 ||
    candidateLimit > MAX_KNOWLEDGE_CANDIDATES
  ) {
    throw applicationFailure({
      code: "KNOWLEDGE_INVALID_CANDIDATE_LIMIT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `Knowledge candidate limits must be between 1 and ${MAX_KNOWLEDGE_CANDIDATES}`,
    });
  }
}

function reciprocalRank(rank: number | null): number {
  return rank === null ? 0 : 1 / (RECIPROCAL_RANK_FUSION_K + rank);
}

function roundScore(value: number): number {
  return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}

function compareChannelCandidates(
  left: KnowledgeChannelCandidate,
  right: KnowledgeChannelCandidate,
): number {
  if (right.score !== left.score) return right.score - left.score;
  if (left.chunk.chunkIndex !== right.chunk.chunkIndex) {
    return left.chunk.chunkIndex - right.chunk.chunkIndex;
  }
  const workspaceOrder = left.chunk.workspaceId.localeCompare(
    right.chunk.workspaceId,
  );
  if (workspaceOrder !== 0) return workspaceOrder;
  return left.chunk.chunkId.localeCompare(right.chunk.chunkId);
}

function compareLegacyScoredChunks(
  left: { readonly chunk: KnowledgeChunk; readonly score: number },
  right: { readonly chunk: KnowledgeChunk; readonly score: number },
): number {
  if (right.score !== left.score) return right.score - left.score;
  if (left.chunk.chunkIndex !== right.chunk.chunkIndex) {
    return left.chunk.chunkIndex - right.chunk.chunkIndex;
  }
  const workspaceOrder = left.chunk.workspaceId.localeCompare(
    right.chunk.workspaceId,
  );
  if (workspaceOrder !== 0) return workspaceOrder;
  return left.chunk.chunkId.localeCompare(right.chunk.chunkId);
}

function chunkIdentity(chunk: KnowledgeChunk): string {
  return `${chunk.workspaceId}:${chunk.chunkId}`;
}

function assertSameChunk(left: KnowledgeChunk, right: KnowledgeChunk): void {
  if (
    left.chunkId !== right.chunkId ||
    left.workspaceId !== right.workspaceId ||
    left.knowledgeBaseId !== right.knowledgeBaseId ||
    left.sourceId !== right.sourceId ||
    left.versionId !== right.versionId ||
    left.sourceTitle !== right.sourceTitle ||
    left.chunkIndex !== right.chunkIndex ||
    left.content !== right.content ||
    left.authority !== right.authority ||
    left.sensitivity !== right.sensitivity ||
    left.claimKey !== right.claimKey ||
    left.claimValue !== right.claimValue
  ) {
    throw applicationFailure({
      code: "KNOWLEDGE_CANDIDATE_IDENTITY_CONFLICT",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "Knowledge candidate channels disagree about chunk identity",
    });
  }
}

function compareScoredChunks(
  left: ScoredKnowledgeChunk,
  right: ScoredKnowledgeChunk,
): number {
  if (right.score !== left.score) return right.score - left.score;
  if (left.chunk.chunkIndex !== right.chunk.chunkIndex) {
    return left.chunk.chunkIndex - right.chunk.chunkIndex;
  }
  const workspaceOrder = left.chunk.workspaceId.localeCompare(
    right.chunk.workspaceId,
  );
  if (workspaceOrder !== 0) return workspaceOrder;
  return left.chunk.chunkId.localeCompare(right.chunk.chunkId);
}

function canonicalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function containsTerm(content: string, term: string): boolean {
  return ` ${content} `.includes(` ${term} `);
}

function countTerm(content: string, term: string): number {
  return content.split(" ").filter((token) => token === term).length;
}

function splitLongParagraph(
  paragraph: string,
  maximumCharacters: number,
): readonly string[] {
  if (paragraph.length <= maximumCharacters) return [paragraph];
  const words = paragraph.split(" ");
  const parts: string[] = [];
  let current = "";
  for (const word of words) {
    if (word.length > maximumCharacters) {
      if (current.length > 0) parts.push(current);
      for (let offset = 0; offset < word.length; offset += maximumCharacters) {
        parts.push(word.slice(offset, offset + maximumCharacters));
      }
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
  return parts;
}
