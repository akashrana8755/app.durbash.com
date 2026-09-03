import { sha256 } from "@durbash/shared";

import type {
  ContextCandidate,
  ContextConflict,
  ContextConflictEvidence,
} from "./types.js";
import {
  contextAuthorityUtility,
  type RankedContextCandidate,
} from "./ranking.js";

export interface ContextConflictAnalysis {
  readonly conflicts: readonly ContextConflict[];
  readonly supersededBy: ReadonlyMap<string, string>;
  readonly unresolvedReferences: ReadonlySet<string>;
}

export function canonicalContextClaimPart(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}._+-]+/gu, " ")
    .trim();
}

export function contextClaimSignature(
  candidate: Pick<ContextCandidate, "claim">,
): string | undefined {
  if (candidate.claim === undefined) return undefined;
  return `${canonicalContextClaimPart(candidate.claim.key)}:${contextClaimValueHash(candidate.claim)}`;
}

export function contextClaimValueHash(
  claim: NonNullable<ContextCandidate["claim"]>,
): string {
  if (claim.valueHash !== undefined) return claim.valueHash;
  const claimKey = canonicalContextClaimPart(claim.key);
  const claimValue = canonicalContextClaimPart(claim.value);
  return sha256({ claimKey, claimValue });
}

export function analyzeContextConflicts(
  ranked: readonly RankedContextCandidate[],
): ContextConflictAnalysis {
  const claims = new Map<string, RankedContextCandidate[]>();
  for (const value of ranked) {
    if (value.candidate.claim === undefined) continue;
    const key = canonicalContextClaimPart(value.candidate.claim.key);
    const existing = claims.get(key) ?? [];
    existing.push(value);
    claims.set(key, existing);
  }

  const conflicts: ContextConflict[] = [];
  const supersededBy = new Map<string, string>();
  const unresolvedReferences = new Set<string>();
  for (const [claimKey, evidenceCandidates] of [...claims.entries()].sort(
    ([left], [right]) => left.localeCompare(right),
  )) {
    const values = new Map<string, RankedContextCandidate[]>();
    for (const candidate of evidenceCandidates) {
      const value = contextClaimValueHash(candidate.candidate.claim!);
      const matching = values.get(value) ?? [];
      matching.push(candidate);
      values.set(value, matching);
    }
    if (values.size <= 1) continue;

    const currentAuthoritative = evidenceCandidates.filter(
      ({ candidate, freshness }) =>
        candidate.authority === "AUTHORITATIVE" && freshness === "CURRENT",
    );
    const authoritativeValues = new Set(
      currentAuthoritative.map(({ candidate }) =>
        contextClaimValueHash(candidate.claim!),
      ),
    );
    const winnerValue =
      authoritativeValues.size === 1 ? [...authoritativeValues][0] : undefined;
    const competing =
      winnerValue === undefined
        ? evidenceCandidates
        : evidenceCandidates.filter(
            ({ candidate }) =>
              contextClaimValueHash(candidate.claim!) !== winnerValue,
          );
    const maySupersede =
      winnerValue !== undefined &&
      competing.every(
        ({ candidate, freshness }) =>
          contextAuthorityUtility(candidate.authority) <
            contextAuthorityUtility("AUTHORITATIVE") && freshness !== "CURRENT",
      );

    const evidence = evidenceCandidates.map(toConflictEvidence);
    if (maySupersede) {
      const winner = currentAuthoritative.find(
        ({ candidate }) =>
          contextClaimValueHash(candidate.claim!) === winnerValue,
      )!;
      const supersededReferences = competing
        .map(({ candidate }) => candidate.reference)
        .sort();
      for (const reference of supersededReferences) {
        supersededBy.set(reference, winner.candidate.reference);
      }
      conflicts.push({
        claimKey,
        status: "RESOLVED",
        evidence,
        winnerReference: winner.candidate.reference,
        supersededReferences,
        resolutionReason: "CURRENT_AUTHORITATIVE_FACT",
      });
      continue;
    }

    for (const { candidate } of evidenceCandidates) {
      unresolvedReferences.add(candidate.reference);
    }
    conflicts.push({
      claimKey,
      status: "UNRESOLVED",
      evidence,
      supersededReferences: [],
      resolutionReason: "COMPETING_EVIDENCE",
    });
  }

  return { conflicts, supersededBy, unresolvedReferences };
}

function toConflictEvidence(
  ranked: RankedContextCandidate,
): ContextConflictEvidence {
  return {
    reference: ranked.candidate.reference,
    sourceType: ranked.candidate.sourceType,
    claimValueHash: contextClaimValueHash(ranked.candidate.claim!),
    authority: ranked.candidate.authority,
    freshness: ranked.freshness,
    confidence: ranked.candidate.confidence ?? 0.5,
    provenance: structuredClone(ranked.candidate.provenance),
  };
}
