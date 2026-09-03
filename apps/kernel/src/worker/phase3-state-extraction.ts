import type { CrmFieldKey, CrmFieldValue } from "@durbash/crm";
import { sha256 } from "@durbash/shared";

import {
  explicitPreferredContactChannel,
  hasExplicitMetroProximityPreference,
  hasExplicitSeventyLakhCommitment,
  isVagueBudgetStatement,
} from "./phase1-evidence.js";

export const PHASE_THREE_STATE_EXTRACTOR_VERSION =
  "deterministic-state-extractor-v1";

export interface ExtractedCrmFact {
  readonly fieldKey: CrmFieldKey;
  readonly value: CrmFieldValue;
  readonly classification: "OBSERVED";
  readonly confidence: number;
  readonly reason: string;
}

export interface ExtractedMemoryFact {
  readonly kind: "EPISODIC" | "SEMANTIC_RELATIONSHIP";
  readonly content: string;
  readonly semanticKey: string;
  readonly semanticValueHash: string;
  readonly confidence: number;
  readonly importance: number;
  readonly durability: "SESSION" | "LONG_TERM";
  readonly sensitivity: "INTERNAL" | "CONFIDENTIAL";
  readonly extractionReason: string;
  readonly entityType: string | null;
  readonly entityReference: string | null;
}

export interface RejectedStateObservation {
  readonly target: "CRM" | "MEMORY";
  readonly key: string;
  readonly reason: string;
  readonly classification: "OBSERVED" | "INFERRED";
  readonly confidence: number;
}

export interface PhaseThreeStateExtraction {
  readonly extractorVersion: typeof PHASE_THREE_STATE_EXTRACTOR_VERSION;
  readonly crm: readonly ExtractedCrmFact[];
  readonly memory: readonly ExtractedMemoryFact[];
  readonly rejected: readonly RejectedStateObservation[];
}

const PROPERTY_INTEREST =
  /^i\s+(?:liked|shortlisted)\s+([a-z]{2,5}-\d{2,8})[.!]?$/iu;
const METRO_CORRECTION =
  /^i\s+no\s+longer\s+want\s+to\s+be\s+near\s+the\s+metro[;,]\s*i\s+prefer\s+a\s+quiet\s+area\s+away\s+from\s+it[.!]?$/iu;
const UNCERTAIN_METRO =
  /^metro\s+proximity\s+might\s+matter[;,]\s*but\s+i\s+(?:am|['’]m)\s+unsure[.!]?$/iu;
const RESTRICTED_IDENTIFIER =
  /\b(?:aadhaar|aadhar|national\s+id)\b[^\n]{0,48}\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/iu;

/**
 * A deliberately small deterministic extractor for the kernel MVP. It emits
 * proposals only; CRM and Memory application policy remains authoritative.
 */
export function extractPhaseThreeState(
  text: string,
): PhaseThreeStateExtraction {
  const normalized = text.normalize("NFKC").replace(/\s+/g, " ").trim();
  const crm: ExtractedCrmFact[] = [];
  const memory: ExtractedMemoryFact[] = [];
  const rejected: RejectedStateObservation[] = [];

  const channel = explicitPreferredContactChannel(normalized);
  if (channel !== null) {
    crm.push({
      fieldKey: "preferred_channel",
      value: { type: "ENUM", value: channel },
      classification: "OBSERVED",
      confidence: 1,
      reason: "DIRECT_FIRST_PARTY_CHANNEL_PREFERENCE",
    });
  }

  if (isVagueBudgetStatement(normalized)) {
    rejected.push({
      target: "CRM",
      key: "budget_max",
      reason: "FALSE_PRECISION_DENIED",
      classification: "INFERRED",
      confidence: 0,
    });
  }

  if (
    hasExplicitSeventyLakhCommitment(normalized) &&
    hasExplicitMetroProximityPreference(normalized)
  ) {
    memory.push(
      relationshipMemory({
        semanticKey: "relationship.preference.metro_budget",
        semanticValue: "INR:7000000:METRO_PROXIMITY",
        content:
          "Willing to stretch the budget to ₹70 lakh when metro proximity is strong.",
        extractionReason: "DIRECT_CONDITIONAL_RELATIONSHIP_PREFERENCE",
        importance: 85,
      }),
    );
  } else if (hasExplicitMetroProximityPreference(normalized)) {
    memory.push(
      relationshipMemory({
        semanticKey: "relationship.preference.transit",
        semanticValue: "NEAR_METRO",
        content: "Prefers a home close to the metro.",
        extractionReason: "DIRECT_RELATIONSHIP_PREFERENCE",
        importance: 75,
      }),
    );
  } else if (METRO_CORRECTION.test(normalized)) {
    memory.push(
      relationshipMemory({
        semanticKey: "relationship.preference.transit",
        semanticValue: "QUIET_AWAY_FROM_METRO",
        content: "Prefers a quiet area away from the metro.",
        extractionReason: "DIRECT_PREFERENCE_CORRECTION",
        importance: 75,
      }),
    );
  } else if (UNCERTAIN_METRO.test(normalized)) {
    memory.push({
      ...relationshipMemory({
        semanticKey: "relationship.preference.transit",
        semanticValue: "UNCERTAIN_METRO",
        content: "May value metro proximity, but remains uncertain.",
        extractionReason: "AMBIGUOUS_RELATIONSHIP_SIGNAL",
        importance: 40,
      }),
      confidence: 0.6,
    });
  }

  const property = PROPERTY_INTEREST.exec(normalized)?.[1]?.toUpperCase();
  if (property !== undefined) {
    memory.push({
      kind: "EPISODIC",
      content: `Expressed interest in property ${property}.`,
      semanticKey: `relationship.property.interest.${property.toLowerCase()}`,
      semanticValueHash: sha256({ value: "INTERESTED" }),
      confidence: 1,
      importance: 65,
      durability: "LONG_TERM",
      sensitivity: "CONFIDENTIAL",
      extractionReason: "DIRECT_PROPERTY_INTEREST",
      entityType: "PROPERTY",
      entityReference: property,
    });
  }

  if (RESTRICTED_IDENTIFIER.test(normalized)) {
    rejected.push({
      target: "MEMORY",
      key: "restricted.personal_identifier",
      reason: "RESTRICTED_SENSITIVITY_DENIED",
      classification: "OBSERVED",
      confidence: 1,
    });
  }

  return {
    extractorVersion: PHASE_THREE_STATE_EXTRACTOR_VERSION,
    crm,
    memory,
    rejected,
  };
}

function relationshipMemory(input: {
  readonly semanticKey: string;
  readonly semanticValue: string;
  readonly content: string;
  readonly extractionReason: string;
  readonly importance: number;
}): ExtractedMemoryFact {
  return {
    kind: "SEMANTIC_RELATIONSHIP",
    content: input.content,
    semanticKey: input.semanticKey,
    semanticValueHash: sha256({ value: input.semanticValue }),
    confidence: 1,
    importance: input.importance,
    durability: "LONG_TERM",
    sensitivity: "CONFIDENTIAL",
    extractionReason: input.extractionReason,
    entityType: null,
    entityReference: null,
  };
}
