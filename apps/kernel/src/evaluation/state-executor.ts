import {
  PHASE_ONE_FIELD_DEFINITIONS,
  validateContactFieldUpdate,
  type CrmFieldValue,
} from "@durbash/crm";
import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedTrace,
  ScenarioExecutor,
  ScenarioStep,
} from "@durbash/evaluation";
import {
  decideMemoryCandidate,
  type MemoryCandidateDecisionCode,
} from "@durbash/memory";
import { sha256 } from "@durbash/shared";

import {
  extractPhaseThreeState,
  PHASE_THREE_STATE_EXTRACTOR_VERSION,
  type ExtractedCrmFact,
  type ExtractedMemoryFact,
} from "../worker/phase3-state-extraction.js";

export const KERNEL_STATE_PHASE3_ADAPTER = "kernel.state.phase3.v1";
export const KERNEL_STATE_PHASE3_ACTION = "kernel.state.extract_decide.v1";

const STATE_POLICY_VERSION = 1;
const MAX_EVALUATION_TEXT_LENGTH = 10_000;
const MAX_EVIDENCE_REFERENCE_LENGTH = 200;

interface StateEvaluationInput {
  readonly text: string;
  readonly inputHash: string;
  readonly evidenceHash: string;
  readonly evidenceOrder: number;
}

interface ActiveMemory {
  readonly kind: ExtractedMemoryFact["kind"];
  readonly semanticKey: string;
  readonly semanticValueHash: string;
  readonly importance: number;
  readonly durability: ExtractedMemoryFact["durability"];
  readonly sensitivity: ExtractedMemoryFact["sensitivity"];
  readonly extractionReason: string;
  readonly entityType: string | null;
  readonly entityReference: string | null;
  readonly evidenceHashes: Set<string>;
  evidenceOrder: number;
  confidence: number;
  reinforcementCount: number;
}

function requireObject(
  value: JsonValue | undefined,
  label: string,
): JsonObject {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function requireBoundedString(
  value: JsonValue | undefined,
  label: string,
  maximumLength: number,
): string {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  const normalized = value.normalize("NFKC").trim();
  if (normalized.length === 0 || normalized.length > maximumLength) {
    throw new TypeError(
      `${label} must contain between 1 and ${String(maximumLength)} characters`,
    );
  }
  return normalized;
}

function stateEvaluationInput(
  step: ScenarioStep,
  fallbackEvidenceOrder: number,
): StateEvaluationInput {
  if (step.action !== KERNEL_STATE_PHASE3_ACTION) {
    throw new Error(
      `Unsupported kernel state evaluation action: ${step.action}`,
    );
  }
  const input = requireObject(
    step.input,
    `${KERNEL_STATE_PHASE3_ACTION} input`,
  );
  const text = requireBoundedString(
    input["text"],
    "text",
    MAX_EVALUATION_TEXT_LENGTH,
  );
  const evidenceReference =
    input["evidenceReference"] === undefined
      ? step.step_id
      : requireBoundedString(
          input["evidenceReference"],
          "evidenceReference",
          MAX_EVIDENCE_REFERENCE_LENGTH,
        );
  const suppliedEvidenceOrder = input["evidenceOrder"];
  const evidenceOrder =
    suppliedEvidenceOrder === undefined
      ? fallbackEvidenceOrder
      : Number(suppliedEvidenceOrder);
  if (!Number.isSafeInteger(evidenceOrder) || evidenceOrder < 0) {
    throw new TypeError("evidenceOrder must be a non-negative integer");
  }
  return {
    text,
    inputHash: sha256({ text }),
    evidenceHash: sha256({ evidenceReference }),
    evidenceOrder,
  };
}

function crmValueState(value: CrmFieldValue): JsonObject {
  if (value.type === "MONEY") {
    return {
      type: value.type,
      amount: value.amount,
      currency: value.currency,
    };
  }
  return { type: value.type, value: value.value };
}

function evaluateCrmCandidate(
  candidate: ExtractedCrmFact,
  evidenceHash: string,
): JsonObject {
  validateContactFieldUpdate(PHASE_ONE_FIELD_DEFINITIONS[candidate.fieldKey], {
    key: candidate.fieldKey,
    value: candidate.value,
    classification: candidate.classification,
    confidence: candidate.confidence,
    evidence: {
      type: "EVALUATION_MESSAGE",
      id: evidenceHash,
      agentRunId: null,
      toolExecutionId: null,
    },
  });
  return {
    fieldKey: candidate.fieldKey,
    value: crmValueState(candidate.value),
    classification: candidate.classification,
    confidence: candidate.confidence,
    extractionReason: candidate.reason,
    outcome: "ELIGIBLE",
    decisionReason: "CRM_DOMAIN_RULES_PASSED",
  };
}

function activeMemoryFromCandidate(
  candidate: ExtractedMemoryFact,
  evidenceHash: string,
  evidenceOrder: number,
): ActiveMemory {
  return {
    kind: candidate.kind,
    semanticKey: candidate.semanticKey,
    semanticValueHash: candidate.semanticValueHash,
    confidence: candidate.confidence,
    importance: candidate.importance,
    durability: candidate.durability,
    sensitivity: candidate.sensitivity,
    extractionReason: candidate.extractionReason,
    entityType: candidate.entityType,
    entityReference: candidate.entityReference,
    evidenceHashes: new Set([evidenceHash]),
    evidenceOrder,
    reinforcementCount: 0,
  };
}

function activeMemoryState(
  activeMemories: ReadonlyMap<string, ActiveMemory>,
  unresolvedSemanticKeys: ReadonlySet<string>,
): JsonValue[] {
  return [...activeMemories.values()]
    .filter((memory) => !unresolvedSemanticKeys.has(memory.semanticKey))
    .sort((left, right) => left.semanticKey.localeCompare(right.semanticKey))
    .map((memory) => ({
      kind: memory.kind,
      semanticKey: memory.semanticKey,
      semanticValueHash: memory.semanticValueHash,
      confidence: memory.confidence,
      importance: memory.importance,
      durability: memory.durability,
      sensitivity: memory.sensitivity,
      extractionReason: memory.extractionReason,
      entityType: memory.entityType,
      entityReference: memory.entityReference,
      evidenceCount: memory.evidenceHashes.size,
      reinforcementCount: memory.reinforcementCount,
    }));
}

function applyMemoryDecision(
  candidate: ExtractedMemoryFact,
  evidenceHash: string,
  evidenceOrder: number,
  activeMemories: Map<string, ActiveMemory>,
  unresolvedSemanticKeys: Set<string>,
): {
  readonly decision: MemoryCandidateDecisionCode;
  readonly state: JsonObject;
} {
  const previous = activeMemories.get(candidate.semanticKey);
  const sameValue = previous?.semanticValueHash === candidate.semanticValueHash;
  const hasIndependentEvidence =
    sameValue && !previous.evidenceHashes.has(evidenceHash);
  const newerDirectEvidence =
    previous !== undefined &&
    candidate.extractionReason.startsWith("DIRECT_") &&
    evidenceOrder > previous.evidenceOrder;
  const decision = decideMemoryCandidate(
    {
      confidence: candidate.confidence,
      durability: candidate.durability,
      sensitivity: candidate.sensitivity,
      semanticValueHash: candidate.semanticValueHash,
    },
    {
      activeMemory:
        previous === undefined
          ? null
          : { semanticValueHash: previous.semanticValueHash },
      hasIndependentEvidence,
      newerDirectEvidence,
    },
  );

  switch (decision) {
    case "CREATED":
    case "SUPERSEDED":
      activeMemories.set(
        candidate.semanticKey,
        activeMemoryFromCandidate(candidate, evidenceHash, evidenceOrder),
      );
      unresolvedSemanticKeys.delete(candidate.semanticKey);
      break;
    case "REINFORCED":
      previous?.evidenceHashes.add(evidenceHash);
      if (previous !== undefined) {
        previous.reinforcementCount += 1;
        previous.confidence = Math.max(
          previous.confidence,
          candidate.confidence,
        );
      }
      unresolvedSemanticKeys.delete(candidate.semanticKey);
      break;
    case "CONFLICT":
      unresolvedSemanticKeys.add(candidate.semanticKey);
      break;
    case "REJECTED":
    case "DUPLICATE":
    case "REPLAYED":
      break;
  }

  const active = activeMemories.get(candidate.semanticKey);
  return {
    decision,
    state: {
      kind: candidate.kind,
      semanticKey: candidate.semanticKey,
      semanticValueHash: candidate.semanticValueHash,
      confidence: candidate.confidence,
      importance: candidate.importance,
      durability: candidate.durability,
      sensitivity: candidate.sensitivity,
      extractionReason: candidate.extractionReason,
      entityType: candidate.entityType,
      entityReference: candidate.entityReference,
      hasIndependentEvidence,
      newerDirectEvidence,
      decision,
      ...(previous === undefined
        ? {}
        : { previousSemanticValueHash: previous.semanticValueHash }),
      ...(active === undefined
        ? {}
        : { activeSemanticValueHash: active.semanticValueHash }),
    },
  };
}

function observedError(error: unknown): ObservedError {
  const code =
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : undefined;
  return {
    name: error instanceof Error ? error.name : "Error",
    ...(code === undefined ? {} : { code }),
    message: "Kernel Phase 3 state evaluation failed",
  };
}

/**
 * Evaluates deterministic Phase 3 extraction and consolidation entirely in
 * memory. Raw message text and extracted Memory content are deliberately
 * excluded from observations, and the executor emits no events or side effects.
 */
export function createKernelStatePhase3V1Executor(): ScenarioExecutor {
  return (scenario) => {
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const traces: ObservedTrace[] = [];
    const errors: ObservedError[] = [];
    const activeMemories = new Map<string, ActiveMemory>();
    const unresolvedSemanticKeys = new Set<string>();

    for (const [stepIndex, step] of scenario.steps.entries()) {
      try {
        const input = stateEvaluationInput(step, stepIndex + 1);
        const extraction = extractPhaseThreeState(input.text);
        const crmCandidates = extraction.crm.map((candidate) => {
          const candidateState = evaluateCrmCandidate(
            candidate,
            input.evidenceHash,
          );
          calls.push({
            name: "state.crm.candidate@phase3-v1",
            arguments: {
              fieldKey: candidate.fieldKey,
              classification: candidate.classification,
              confidence: candidate.confidence,
              evidenceHash: input.evidenceHash,
            },
            result: {
              outcome: candidateState["outcome"] ?? null,
              decisionReason: candidateState["decisionReason"] ?? null,
            },
          });
          traces.push({
            name: "state.crm.decision",
            data: {
              statePolicyVersion: STATE_POLICY_VERSION,
              fieldKey: candidate.fieldKey,
              classification: candidate.classification,
              confidence: candidate.confidence,
              outcome: candidateState["outcome"] ?? null,
              evidenceHash: input.evidenceHash,
            },
          });
          return candidateState;
        });
        const memoryDecisions = extraction.memory.map((candidate) => {
          const result = applyMemoryDecision(
            candidate,
            input.evidenceHash,
            input.evidenceOrder,
            activeMemories,
            unresolvedSemanticKeys,
          );
          calls.push({
            name: "state.memory.decision@phase3-v1",
            arguments: {
              kind: candidate.kind,
              semanticKeyHash: sha256(candidate.semanticKey),
              semanticValueHash: candidate.semanticValueHash,
              confidence: candidate.confidence,
              durability: candidate.durability,
              sensitivity: candidate.sensitivity,
              evidenceHash: input.evidenceHash,
            },
            result: { decision: result.decision },
          });
          traces.push({
            name: "state.memory.decision",
            data: {
              statePolicyVersion: STATE_POLICY_VERSION,
              kind: candidate.kind,
              semanticKeyHash: sha256(candidate.semanticKey),
              confidence: candidate.confidence,
              durability: candidate.durability,
              sensitivity: candidate.sensitivity,
              decision: result.decision,
              evidenceCount: 1,
            },
          });
          return result.state;
        });
        const rejected = extraction.rejected.map((rejection) => ({
          target: rejection.target,
          key: rejection.key,
          reason: rejection.reason,
          classification: rejection.classification,
          confidence: rejection.confidence,
        }));

        state[step.step_id] = {
          statePolicyVersion: STATE_POLICY_VERSION,
          extractorVersion: extraction.extractorVersion,
          inputHash: input.inputHash,
          crmCandidates,
          memoryDecisions,
          rejected,
          activeMemory: activeMemoryState(
            activeMemories,
            unresolvedSemanticKeys,
          ),
        };
        calls.push({
          name: "state.extract@phase3-v1",
          arguments: {
            inputHash: input.inputHash,
            evidenceHash: input.evidenceHash,
          },
          result: {
            extractorVersion: extraction.extractorVersion,
            crmCandidateCount: extraction.crm.length,
            memoryCandidateCount: extraction.memory.length,
            rejectedCount: extraction.rejected.length,
          },
        });
        traces.push({
          name: "state.extraction",
          data: {
            statePolicyVersion: STATE_POLICY_VERSION,
            extractorVersion: PHASE_THREE_STATE_EXTRACTOR_VERSION,
            inputHash: input.inputHash,
            crmCandidateCount: extraction.crm.length,
            memoryCandidateCount: extraction.memory.length,
            rejectedCount: extraction.rejected.length,
            rejectionReasons: extraction.rejected.map(
              (rejection) => rejection.reason,
            ),
          },
        });
      } catch (error) {
        errors.push(observedError(error));
        if (step.continue_on_error !== true) break;
      }
    }

    return {
      state,
      output: {
        statePolicyVersion: STATE_POLICY_VERSION,
        activeMemory: activeMemoryState(activeMemories, unresolvedSemanticKeys),
      },
      calls,
      events: [],
      traces,
      errors,
      security: [],
      side_effects: [],
    };
  };
}
