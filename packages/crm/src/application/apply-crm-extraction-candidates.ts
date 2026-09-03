import { isApplicationFailure, type TenantScope } from "@durbash/shared";

import {
  sameCrmFieldCandidateInput,
  toContactFieldUpdate,
  type CrmExtractionDecision,
  type CrmFieldCandidate,
  type StoredCrmFieldCandidate,
} from "../domain/crm-extraction.js";
import type { CrmRepository } from "./ports/crm-repository.js";
import type { CrmFieldCandidateRepository } from "./ports/crm-field-candidate-repository.js";
import { UpdateContactFields } from "./update-contact-fields.js";

const MAX_CANDIDATES_PER_TURN = 8;

/**
 * Applies post-turn CRM proposals through the same validated, optimistic
 * command boundary as an in-turn tool. The extractor is never authoritative:
 * each proposal is persisted first and receives an explicit terminal decision.
 */
export class ApplyCrmExtractionCandidates {
  private readonly updater: UpdateContactFields;

  constructor(
    private readonly repository: CrmRepository & CrmFieldCandidateRepository,
    private readonly now: () => Date,
  ) {
    this.updater = new UpdateContactFields(repository, now);
  }

  async execute(
    scope: TenantScope,
    candidates: readonly CrmFieldCandidate[],
  ): Promise<readonly CrmExtractionDecision[]> {
    if (candidates.length > MAX_CANDIDATES_PER_TURN) {
      throw new RangeError(
        `CRM extraction is limited to ${String(MAX_CANDIDATES_PER_TURN)} candidates per turn`,
      );
    }
    const decisions: CrmExtractionDecision[] = [];
    for (const candidate of candidates) {
      decisions.push(await this.applyOne(scope, candidate));
    }
    return decisions;
  }

  private async applyOne(
    scope: TenantScope,
    candidate: CrmFieldCandidate,
  ): Promise<CrmExtractionDecision> {
    const created = await this.repository.createFieldCandidate(
      scope,
      candidate,
      this.now(),
    );
    const effectiveCandidate = created.candidate;
    if (
      created.kind === "REPLAYED" &&
      !sameCrmFieldCandidateInput(effectiveCandidate, candidate)
    ) {
      return {
        candidateId: effectiveCandidate.candidateId,
        fieldKey: effectiveCandidate.fieldKey,
        classification: effectiveCandidate.classification,
        confidence: effectiveCandidate.confidence,
        outcome: "CONFLICT",
        reason: "CRM_CANDIDATE_REPLAY_MISMATCH",
        appliedChangeId: effectiveCandidate.appliedChangeId,
      };
    }
    if (
      created.kind === "REPLAYED" &&
      effectiveCandidate.status !== "CANDIDATE"
    ) {
      return replayDecision(effectiveCandidate);
    }

    const correlationId = `state-extraction:${effectiveCandidate.sourceAgentRunId}:${effectiveCandidate.fieldKey}`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = await this.repository.getContactState(
        scope,
        effectiveCandidate.contactId,
      );
      if (state === null) {
        return this.decide(scope, effectiveCandidate, {
          status: "REJECTED",
          reason: "CRM_CONTACT_NOT_FOUND",
          correlationId,
        });
      }
      try {
        const result = await this.updater.execute(scope, {
          contactId: effectiveCandidate.contactId,
          expectedContactVersion: state.contact.version,
          updates: [toContactFieldUpdate(effectiveCandidate)],
          idempotencyKey: correlationId,
        });
        return this.decide(scope, effectiveCandidate, {
          status: result.outcome === "NO_CHANGE" ? "NO_CHANGE" : "APPLIED",
          reason:
            result.outcome === "NO_CHANGE"
              ? "VALUE_ALREADY_CURRENT"
              : result.outcome === "REPLAYED"
                ? "IDEMPOTENT_REPLAY"
                : "EXPLICIT_EVIDENCE_APPLIED",
          correlationId,
        });
      } catch (error) {
        if (
          isApplicationFailure(error) &&
          error.code === "CRM_VERSION_CONFLICT" &&
          attempt === 0
        ) {
          continue;
        }
        if (
          !isApplicationFailure(error) ||
          error.category === "DEPENDENCY" ||
          error.category === "INTERNAL"
        ) {
          throw error;
        }
        const conflict = [
          "CRM_VERSION_CONFLICT",
          "CRM_STALE_EVIDENCE",
        ].includes(error.code);
        return this.decide(scope, effectiveCandidate, {
          status: conflict ? "CONFLICT" : "REJECTED",
          reason: error.code,
          correlationId,
        });
      }
    }
    return this.decide(scope, effectiveCandidate, {
      status: "CONFLICT",
      reason: "CRM_VERSION_CONFLICT",
      correlationId,
    });
  }

  private async decide(
    scope: TenantScope,
    candidate: CrmFieldCandidate,
    decision: {
      readonly status: "APPLIED" | "NO_CHANGE" | "REJECTED" | "CONFLICT";
      readonly reason: string;
      readonly correlationId: string;
    },
  ): Promise<CrmExtractionDecision> {
    const stored = await this.repository.decideFieldCandidate(scope, {
      candidateId: candidate.candidateId,
      status: decision.status,
      reason: decision.reason,
      correlationId: decision.correlationId,
      decidedAt: this.now(),
    });
    return {
      candidateId: stored.candidateId,
      fieldKey: stored.fieldKey,
      classification: stored.classification,
      confidence: stored.confidence,
      outcome: stored.status as Exclude<typeof stored.status, "CANDIDATE">,
      reason: stored.decisionReason ?? decision.reason,
      appliedChangeId: stored.appliedChangeId,
    };
  }
}

function replayDecision(
  candidate: StoredCrmFieldCandidate,
): CrmExtractionDecision {
  return {
    candidateId: candidate.candidateId,
    fieldKey: candidate.fieldKey,
    classification: candidate.classification,
    confidence: candidate.confidence,
    outcome: "REPLAYED",
    reason: candidate.decisionReason ?? "IDEMPOTENT_REPLAY",
    appliedChangeId: candidate.appliedChangeId,
  };
}
