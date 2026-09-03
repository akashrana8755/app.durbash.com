import type { AgentRunId, ContactId, MessageId } from "@durbash/shared";

import type {
  ContactFieldUpdate,
  CrmFieldKey,
  CrmFieldValue,
  FactClassification,
} from "./crm.js";

export const PHASE_THREE_CRM_EXTRACTOR_VERSION =
  "deterministic-crm-extractor-v1";

export type CrmFieldCandidateStatus =
  "CANDIDATE" | "APPLIED" | "NO_CHANGE" | "REJECTED" | "CONFLICT";

export interface CrmFieldCandidate {
  readonly candidateId: string;
  readonly contactId: ContactId;
  readonly sourceAgentRunId: AgentRunId;
  readonly sourceMessageId: MessageId;
  readonly fieldKey: CrmFieldKey;
  readonly proposedValue: CrmFieldValue;
  readonly classification: FactClassification;
  readonly confidence: number;
  readonly evidenceType: string;
  readonly evidenceId: string;
  readonly extractorVersion: string;
}

export interface StoredCrmFieldCandidate extends CrmFieldCandidate {
  readonly status: CrmFieldCandidateStatus;
  readonly decisionReason: string | null;
  readonly appliedChangeId: string | null;
  readonly createdAt: Date;
  readonly decidedAt: Date | null;
}

export interface CrmExtractionDecision {
  readonly candidateId: string;
  readonly fieldKey: CrmFieldKey;
  readonly classification: FactClassification;
  readonly confidence: number;
  readonly outcome: Exclude<CrmFieldCandidateStatus, "CANDIDATE"> | "REPLAYED";
  readonly reason: string;
  readonly appliedChangeId: string | null;
}

export function toContactFieldUpdate(
  candidate: CrmFieldCandidate,
): ContactFieldUpdate {
  return {
    key: candidate.fieldKey,
    value: candidate.proposedValue,
    classification: candidate.classification,
    confidence: candidate.confidence,
    evidence: {
      type: candidate.evidenceType,
      id: candidate.evidenceId,
      agentRunId: candidate.sourceAgentRunId,
      toolExecutionId: null,
    },
  };
}

export function sameCrmFieldCandidateInput(
  stored: CrmFieldCandidate,
  requested: CrmFieldCandidate,
): boolean {
  return (
    stored.contactId === requested.contactId &&
    stored.sourceAgentRunId === requested.sourceAgentRunId &&
    stored.sourceMessageId === requested.sourceMessageId &&
    stored.fieldKey === requested.fieldKey &&
    crmFieldValuesEqual(stored.proposedValue, requested.proposedValue) &&
    stored.classification === requested.classification &&
    stored.confidence === requested.confidence &&
    stored.evidenceType === requested.evidenceType &&
    stored.evidenceId === requested.evidenceId &&
    stored.extractorVersion === requested.extractorVersion
  );
}

function crmFieldValuesEqual(
  left: CrmFieldValue,
  right: CrmFieldValue,
): boolean {
  if (left.type !== right.type) return false;
  if (left.type === "MONEY" && right.type === "MONEY") {
    return left.amount === right.amount && left.currency === right.currency;
  }
  if (left.type === "MONEY" || right.type === "MONEY") return false;
  return left.value === right.value;
}
