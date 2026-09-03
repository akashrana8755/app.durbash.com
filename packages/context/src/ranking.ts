import type {
  ContextAuthority,
  ContextCandidate,
  ContextFreshness,
  ContextRankingSignals,
  ContextSourceType,
} from "./types.js";

const AUTHORITY_UTILITY: Readonly<Record<ContextAuthority, number>> = {
  POLICY: 1,
  AUTHORITATIVE: 1,
  CURATED: 0.8,
  REFERENCE: 0.7,
  USER_PROVIDED: 0.65,
  DERIVED: 0.45,
};

const FRESHNESS_UTILITY: Readonly<Record<ContextFreshness, number>> = {
  CURRENT: 1,
  RECENT: 0.75,
  HISTORICAL: 0.25,
  UNKNOWN: 0.5,
};

const SOURCE_TIE_BREAK_ORDER: Readonly<Record<ContextSourceType, number>> = {
  SYSTEM_POLICY: 0,
  AGENT_CONFIG: 1,
  CONVERSATION: 2,
  CRM: 3,
  MEMORY: 4,
  KNOWLEDGE: 5,
  TOOL_RESULT: 6,
};

export interface RankedContextCandidate {
  readonly candidate: ContextCandidate;
  readonly freshness: ContextFreshness;
  readonly utilityScore: number;
  readonly rankingSignals: ContextRankingSignals;
}

export function contextAuthorityUtility(authority: ContextAuthority): number {
  return AUTHORITY_UTILITY[authority];
}

export function contextFreshnessUtility(freshness: ContextFreshness): number {
  return FRESHNESS_UTILITY[freshness];
}

export function resolveContextFreshness(
  candidate: ContextCandidate,
  requestedAt: string,
): ContextFreshness {
  if (candidate.freshness !== undefined) return candidate.freshness;
  if (
    candidate.authority === "POLICY" ||
    candidate.authority === "AUTHORITATIVE"
  ) {
    return "CURRENT";
  }
  if (candidate.observedAt === undefined) return "UNKNOWN";

  const observed = Date.parse(candidate.observedAt);
  const requested = Date.parse(requestedAt);
  if (!Number.isFinite(observed) || !Number.isFinite(requested)) {
    return "UNKNOWN";
  }
  const ageMs = Math.max(0, requested - observed);
  const dayMs = 24 * 60 * 60 * 1_000;
  if (ageMs <= 7 * dayMs) return "CURRENT";
  if (ageMs <= 30 * dayMs) return "RECENT";
  return "HISTORICAL";
}

/**
 * Produces a bounded 0..1 utility without allowing an unbounded priority to
 * dominate authority, freshness, confidence, or relevance.
 */
export function calculateContextUtility(
  candidate: ContextCandidate,
  requestedAt: string,
): number {
  return contextRankingSignals(candidate, requestedAt).utility;
}

export function contextRankingSignals(
  candidate: ContextCandidate,
  requestedAt: string,
): ContextRankingSignals {
  const freshness = resolveContextFreshness(candidate, requestedAt);
  const confidence = candidate.confidence ?? 0.5;
  const relevance = candidate.relevanceScore ?? 0.5;
  const priority =
    0.5 + candidate.priority / (2 * (Math.abs(candidate.priority) + 100));
  const utility =
    contextAuthorityUtility(candidate.authority) * 0.3 +
    contextFreshnessUtility(freshness) * 0.2 +
    confidence * 0.2 +
    relevance * 0.2 +
    priority * 0.1;
  const roundedUtility = Math.round(utility * 1_000_000) / 1_000_000;
  return {
    authority: contextAuthorityUtility(candidate.authority),
    freshness: contextFreshnessUtility(freshness),
    confidence,
    relevance,
    priority,
    utility: roundedUtility,
  };
}

export function rankContextCandidates(
  candidates: readonly ContextCandidate[],
  requestedAt: string,
): readonly RankedContextCandidate[] {
  return candidates
    .map((candidate) => {
      const rankingSignals = contextRankingSignals(candidate, requestedAt);
      return {
        candidate,
        freshness: resolveContextFreshness(candidate, requestedAt),
        utilityScore: rankingSignals.utility,
        rankingSignals,
      };
    })
    .sort(compareRankedContextCandidates);
}

export function compareRankedContextCandidates(
  left: RankedContextCandidate,
  right: RankedContextCandidate,
): number {
  if (left.candidate.required !== right.candidate.required) {
    return left.candidate.required ? -1 : 1;
  }
  if (left.utilityScore !== right.utilityScore) {
    return right.utilityScore - left.utilityScore;
  }
  const sourceDifference =
    SOURCE_TIE_BREAK_ORDER[left.candidate.sourceType] -
    SOURCE_TIE_BREAK_ORDER[right.candidate.sourceType];
  if (sourceDifference !== 0) return sourceDifference;
  return left.candidate.reference.localeCompare(right.candidate.reference);
}
