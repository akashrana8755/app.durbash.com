import type {
  EvaluationReleasePolicy,
  EvaluationReport,
  ScenarioRunEvidence,
} from "@durbash/evaluation";

import {
  buildKernelEvaluationEvidence,
  createKernelEvaluationBaseline,
  KERNEL_PHASE5_RELEASE_POLICY,
  type KernelEvaluationEvidence,
} from "./phase5-release.js";

/**
 * Assess whether a report is safe to persist as a new baseline without
 * treating intentional scenario or version changes as regressions against the
 * previously persisted baseline.
 *
 * The candidate-derived baseline makes comparison checks neutral while still
 * exercising the production release-evidence path for report status, scenario
 * status, policy budgets, and runtime-attributed critical hard failures.
 */
export function assessKernelEvaluationBaselineCandidate(
  report: EvaluationReport,
  evidenceByScenario: ReadonlyMap<
    string,
    readonly ScenarioRunEvidence[]
  > = new Map(),
  policy: EvaluationReleasePolicy = KERNEL_PHASE5_RELEASE_POLICY,
): KernelEvaluationEvidence {
  return buildKernelEvaluationEvidence(
    report,
    createKernelEvaluationBaseline(report),
    policy,
    evidenceByScenario,
  );
}
