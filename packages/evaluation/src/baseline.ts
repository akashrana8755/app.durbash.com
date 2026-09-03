import { canonicalStringify } from "@durbash/testkit";

import {
  KERNEL_EVALUATION_DIMENSIONS,
  computeEvaluationMetrics,
  mapEvaluationDimensionToKernelDimension,
  type KernelEvaluationDimension,
} from "./metrics.js";
import {
  CRITICAL_HARD_FAILURE_KINDS,
  type CriticalHardFailureKind,
  type FailureEvidenceReference,
  type FailureEvidenceSource,
} from "./failure-attribution.js";
import { normalizeReport } from "./report.js";
import type {
  EvaluationDimension,
  EvaluationReport,
  EvaluationStatus,
  ScenarioCriticality,
  ScenarioResult,
} from "./types.js";

export const EVALUATION_BASELINE_SCHEMA_VERSION = "1.0" as const;
export const RELEASE_GATE_SCHEMA_VERSION = "1.0" as const;

export type EvaluationMetricMap = Readonly<Record<string, number>>;

export interface EvaluationScoreSnapshot {
  task_success: number;
  quality: number;
  subsystem_scores: EvaluationMetricMap;
}

export interface EvaluationBaselineMetadata {
  suite_id: string;
  suite_version: string;
  /** Duplicates report.metadata.versions.kernel_build. */
  build_version: string;
  /** Duplicates report.metadata.versions.agent_prompt_version. */
  config_version: string;
}

/**
 * Serializable, versioned evidence used as the comparison point for a release.
 * The duplicated suite metadata is intentional: it lets a stored artifact be
 * identified without opening its embedded report, while integrity checks keep
 * both representations in agreement.
 */
export interface EvaluationBaseline {
  schema_version: typeof EVALUATION_BASELINE_SCHEMA_VERSION;
  baseline_id: string;
  baseline_version: number;
  metadata: EvaluationBaselineMetadata;
  report: EvaluationReport;
  scores: EvaluationScoreSnapshot;
}

export interface EvaluationCandidate {
  metadata: {
    /** Duplicates report.metadata.versions.kernel_build. */
    build_version: string;
    /** Duplicates report.metadata.versions.agent_prompt_version. */
    config_version: string;
  };
  report: EvaluationReport;
  scores: EvaluationScoreSnapshot;
  performance_metrics: EvaluationMetricMap;
  cost_metrics: EvaluationMetricMap;
  /**
   * Structured runtime hard failures flattened from per-scenario attribution.
   * Presence of any item is independently release-blocking, even when the
   * aggregate evaluation report is PASS.
   */
  critical_hard_failures?: readonly RuntimeCriticalHardFailure[];
}

export interface RuntimeCriticalHardFailure {
  kind: CriticalHardFailureKind;
  dimension: KernelEvaluationDimension;
  scenario_id: string;
  scenario_version: number;
  affected_runs: readonly string[];
  run_rate: number | null;
  evidence: readonly FailureEvidenceReference[];
}

export interface EvaluationReleasePolicy {
  /** Maximum absolute score-point drop from the stored baseline. */
  tolerances: {
    task_success_drop: number;
    quality_drop: number;
  };
  /** Minimum accepted candidate score, keyed by stable subsystem name. */
  subsystem_score_thresholds: EvaluationMetricMap;
  /** Maximum accepted candidate metric, keyed by stable metric name. */
  performance_budgets: EvaluationMetricMap;
  /** Maximum accepted candidate metric, keyed by stable metric name. */
  cost_budgets: EvaluationMetricMap;
}

export type ScenarioChangeKind =
  "added" | "removed" | "regressed" | "improved" | "unchanged";

export interface ScenarioComparisonEntry {
  kind: ScenarioChangeKind;
  identity: string;
  scenario_id: string;
  scenario_version: number;
  baseline_status: EvaluationStatus | null;
  candidate_status: EvaluationStatus | null;
  baseline_criticality: ScenarioCriticality | null;
  candidate_criticality: ScenarioCriticality | null;
  baseline_scenario_sha256: string | null;
  candidate_scenario_sha256: string | null;
}

export interface EvaluationReportComparison {
  baseline: {
    suite_id: string;
    suite_version: string;
  };
  candidate: {
    suite_id: string;
    suite_version: string;
  };
  summary: {
    added: number;
    removed: number;
    regressed: number;
    improved: number;
    unchanged: number;
  };
  added: ScenarioComparisonEntry[];
  removed: ScenarioComparisonEntry[];
  regressed: ScenarioComparisonEntry[];
  improved: ScenarioComparisonEntry[];
  unchanged: ScenarioComparisonEntry[];
}

export interface ScoreRegressionCheck {
  score: "task_success" | "quality";
  baseline: number;
  candidate: number;
  drop: number;
  tolerance: number;
  minimum_accepted: number;
  passed: boolean;
}

export interface SubsystemScoreCheck {
  subsystem: string;
  baseline: number | null;
  candidate: number | null;
  minimum: number;
  passed: boolean;
}

export interface MetricBudgetCheck {
  domain: "performance" | "cost";
  metric: string;
  candidate: number | null;
  maximum: number;
  passed: boolean;
}

export interface CandidateReportStatusCheck {
  status: EvaluationStatus;
  passed: boolean;
}

export interface CandidateScenarioStatusCheck {
  identity: string;
  scenario_id: string;
  scenario_version: number;
  criticality: ScenarioCriticality;
  status: EvaluationStatus;
  passed: boolean;
}

export interface RequiredScoringRuleCheck {
  identity: string;
  scenario_id: string;
  scenario_version: number;
  dimension: EvaluationDimension;
  kernel_dimension: KernelEvaluationDimension;
  weight: number;
  minimum_score: number;
  assessed: number;
  assertions_passed: number;
  assertions_failed: number;
  pass_rate: number | null;
  passed: boolean;
}

export interface CriticalScenarioFailure {
  identity: string;
  scenario_id: string;
  scenario_version: number;
  status: "FAIL" | "ERROR";
  baseline_criticality: ScenarioCriticality | null;
  candidate_criticality: ScenarioCriticality;
}

export type ReleaseGateViolationCode =
  | "BASELINE_SCENARIO_CHANGED"
  | "BASELINE_SCENARIO_REMOVED"
  | "BASELINE_SUITE_ID_MISMATCH"
  | "BASELINE_SUITE_VERSION_MISMATCH"
  | "CANDIDATE_REPORT_NOT_PASS"
  | "CANDIDATE_SCENARIO_NOT_PASS"
  | "COST_BUDGET_EXCEEDED"
  | "COST_METRIC_MISSING"
  | "CRITICAL_HARD_FAILURE"
  | "CRITICALITY_DOWNGRADE"
  | "CRITICAL_SCENARIO_FAILURE"
  | "PERFORMANCE_BUDGET_EXCEEDED"
  | "PERFORMANCE_METRIC_MISSING"
  | "QUALITY_SCORE_REGRESSION"
  | "REQUIRED_SCORING_RULE_BELOW_MINIMUM"
  | "REQUIRED_SCORING_RULE_UNASSESSED"
  | "SUBSYSTEM_SCORE_BELOW_THRESHOLD"
  | "SUBSYSTEM_SCORE_MISSING"
  | "TASK_SUCCESS_REGRESSION";

export interface ReleaseGateViolation {
  code: ReleaseGateViolationCode;
  subject: string;
  message: string;
}

export interface EvaluationReleaseGateResult {
  schema_version: typeof RELEASE_GATE_SCHEMA_VERSION;
  status: "ACCEPT" | "REJECT";
  accepted: boolean;
  baseline: {
    baseline_id: string;
    baseline_version: number;
    suite_id: string;
    suite_version: string;
    build_version: string;
    config_version: string;
  };
  candidate: {
    suite_id: string;
    suite_version: string;
    build_version: string;
    config_version: string;
  };
  policy: EvaluationReleasePolicy;
  measurements: {
    baseline_scores: EvaluationScoreSnapshot;
    candidate_scores: EvaluationScoreSnapshot;
    performance_metrics: EvaluationMetricMap;
    cost_metrics: EvaluationMetricMap;
  };
  comparison: EvaluationReportComparison;
  critical_failures: CriticalScenarioFailure[];
  runtime_critical_hard_failures: RuntimeCriticalHardFailure[];
  checks: {
    report_status: CandidateReportStatusCheck;
    scenario_statuses: CandidateScenarioStatusCheck[];
    required_scoring_rules: RequiredScoringRuleCheck[];
    score_regressions: ScoreRegressionCheck[];
    subsystem_thresholds: SubsystemScoreCheck[];
    performance_budgets: MetricBudgetCheck[];
    cost_budgets: MetricBudgetCheck[];
  };
  violations: ReleaseGateViolation[];
}

export interface EvaluateReleaseGateInput {
  baseline: EvaluationBaseline;
  candidate: EvaluationCandidate;
  policy: EvaluationReleasePolicy;
}

const STATUS_SEVERITY: Readonly<Record<EvaluationStatus, number>> = {
  PASS: 0,
  SKIPPED: 1,
  FAIL: 2,
  ERROR: 3,
};

export function evaluationScenarioIdentity(
  scenario: Pick<ScenarioResult, "scenario_id" | "scenario_version">,
): string {
  return `${scenario.scenario_id}@${scenario.scenario_version}`;
}

function assertRecord(
  value: unknown,
  path: string,
): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
}

function assertNonEmpty(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new TypeError(`${path} must be a non-empty string`);
}

function assertFiniteNonNegative(
  value: unknown,
  path: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${path} must be a finite non-negative number`);
  }
}

function normalizeMetricMap(
  values: unknown,
  path: string,
): Record<string, number> {
  assertRecord(values, path);
  const normalized: Record<string, number> = {};
  for (const [key, value] of Object.entries(values).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (key.trim().length === 0)
      throw new TypeError(`${path} keys must not be empty`);
    assertFiniteNonNegative(value, `${path}.${key}`);
    normalized[key] = value;
  }
  return normalized;
}

function normalizeScores(
  scores: unknown,
  path: string,
): EvaluationScoreSnapshot {
  assertRecord(scores, path);
  assertFiniteNonNegative(scores["task_success"], `${path}.task_success`);
  assertFiniteNonNegative(scores["quality"], `${path}.quality`);
  return {
    task_success: scores["task_success"],
    quality: scores["quality"],
    subsystem_scores: normalizeMetricMap(
      scores["subsystem_scores"],
      `${path}.subsystem_scores`,
    ),
  };
}

const REPORT_SUMMARY_FIELDS = [
  "total",
  "passed",
  "failed",
  "errors",
  "skipped",
  "runs_total",
  "runs_passed",
  "runs_failed",
  "runs_errored",
  "assertions_total",
  "assertions_passed",
  "judgements_total",
  "judgements_passed",
] as const satisfies readonly (keyof EvaluationReport["summary"])[];

function derivedRunStatus(
  run: ScenarioResult["runs"][number],
  path: string,
): EvaluationStatus {
  for (const [index, assertion] of run.assertions.entries()) {
    if (assertion.status !== "PASS" && assertion.status !== "FAIL") {
      throw new TypeError(
        `${path}.assertions[${index}].status must be PASS or FAIL`,
      );
    }
  }
  for (const [index, judgement] of run.judgements.entries()) {
    const judgementPath = `${path}.judgements[${index}]`;
    if (
      !Number.isFinite(judgement.score) ||
      judgement.score < 0 ||
      judgement.score > 1
    ) {
      throw new TypeError(`${judgementPath}.score must be between 0 and 1`);
    }
    if (
      !Number.isFinite(judgement.threshold) ||
      judgement.threshold < 0 ||
      judgement.threshold > 1
    ) {
      throw new TypeError(`${judgementPath}.threshold must be between 0 and 1`);
    }
    const expectedJudgementStatus =
      judgement.score >= judgement.threshold ? "PASS" : "FAIL";
    if (judgement.status !== expectedJudgementStatus) {
      throw new TypeError(
        `${judgementPath}.status ${judgement.status} does not match score-derived ${expectedJudgementStatus}`,
      );
    }
  }

  if (run.error !== undefined) return "ERROR";
  return run.assertions.every((assertion) => assertion.status === "PASS") &&
    run.judgements.every((judgement) => judgement.status === "PASS")
    ? "PASS"
    : "FAIL";
}

function aggregateEvidenceStatus(
  statuses: readonly EvaluationStatus[],
): EvaluationStatus {
  if (statuses.includes("ERROR")) return "ERROR";
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.includes("PASS")) return "PASS";
  return "SKIPPED";
}

function computedReportSummary(
  report: EvaluationReport,
): EvaluationReport["summary"] {
  const runs = report.scenarios.flatMap((scenario) => scenario.runs);
  const assertions = runs.flatMap((run) => run.assertions);
  const judgements = runs.flatMap((run) => run.judgements);
  return {
    total: report.scenarios.length,
    passed: report.scenarios.filter((scenario) => scenario.status === "PASS")
      .length,
    failed: report.scenarios.filter((scenario) => scenario.status === "FAIL")
      .length,
    errors: report.scenarios.filter((scenario) => scenario.status === "ERROR")
      .length,
    skipped: report.scenarios.filter(
      (scenario) => scenario.status === "SKIPPED",
    ).length,
    runs_total: runs.length,
    runs_passed: runs.filter((run) => run.status === "PASS").length,
    runs_failed: runs.filter((run) => run.status === "FAIL").length,
    runs_errored: runs.filter((run) => run.status === "ERROR").length,
    assertions_total: assertions.length,
    assertions_passed: assertions.filter(
      (assertion) => assertion.status === "PASS",
    ).length,
    judgements_total: judgements.length,
    judgements_passed: judgements.filter(
      (judgement) => judgement.status === "PASS",
    ).length,
  };
}

/**
 * Proves that every aggregate status and duplicated count is derived from the
 * leaf evidence. A release gate must never accept caller-authored PASS labels
 * that conceal a failed assertion, judgement, run, or scenario.
 */
function assertReportEvidenceIntegrity(
  report: EvaluationReport,
  path: string,
): void {
  const expectedScenarioIds = report.scenarios
    .map((scenario) => scenario.scenario_id)
    .sort((left, right) => left.localeCompare(right));
  if (
    canonicalStringify(report.metadata.scenario_ids) !==
    canonicalStringify(expectedScenarioIds)
  ) {
    throw new TypeError(
      `${path}.metadata.scenario_ids must exactly match report scenarios`,
    );
  }

  for (const [scenarioIndex, scenario] of report.scenarios.entries()) {
    const scenarioPath = `${path}.scenarios[${scenarioIndex}]`;
    const identity = evaluationScenarioIdentity(scenario);
    if (scenario.status === "SKIPPED" && scenario.runs.length !== 0) {
      throw new TypeError(
        `${scenarioPath} ${identity} is SKIPPED but has runs`,
      );
    }
    if (
      (scenario.status === "PASS" || scenario.status === "FAIL") &&
      scenario.runs.length !== scenario.metadata.repetitions
    ) {
      throw new TypeError(
        `${scenarioPath} ${identity} has ${scenario.runs.length} runs but declares ${scenario.metadata.repetitions} repetitions`,
      );
    }

    const repetitions = new Set<number>();
    const derivedStatuses = scenario.runs.map((run, runIndex) => {
      const runPath = `${scenarioPath}.runs[${runIndex}]`;
      if (repetitions.has(run.repetition)) {
        throw new TypeError(
          `${scenarioPath} ${identity} has duplicate repetition ${run.repetition}`,
        );
      }
      repetitions.add(run.repetition);
      if (run.repetition > scenario.metadata.repetitions) {
        throw new TypeError(
          `${runPath}.repetition exceeds declared repetitions`,
        );
      }
      const expectedRunId = `${identity}#${String(run.repetition).padStart(4, "0")}`;
      if (run.run_id !== expectedRunId) {
        throw new TypeError(`${runPath}.run_id must equal ${expectedRunId}`);
      }
      const expectedStatus = derivedRunStatus(run, runPath);
      if (run.status !== expectedStatus) {
        throw new TypeError(
          `${runPath}.status ${run.status} does not match evidence-derived ${expectedStatus}`,
        );
      }
      return expectedStatus;
    });
    const expectedScenarioStatus = aggregateEvidenceStatus(derivedStatuses);
    if (scenario.status !== expectedScenarioStatus) {
      throw new TypeError(
        `${scenarioPath}.status ${scenario.status} does not match runs-derived ${expectedScenarioStatus}`,
      );
    }
  }

  const expectedReportStatus = aggregateEvidenceStatus(
    report.scenarios.map((scenario) => scenario.status),
  );
  if (report.status !== expectedReportStatus) {
    throw new TypeError(
      `${path}.status ${report.status} does not match scenarios-derived ${expectedReportStatus}`,
    );
  }

  const expectedSummary = computedReportSummary(report);
  for (const field of REPORT_SUMMARY_FIELDS) {
    if (report.summary[field] !== expectedSummary[field]) {
      throw new TypeError(
        `${path}.summary.${field} must equal evidence-derived ${expectedSummary[field]}`,
      );
    }
  }
}

function assertDuplicatedVersionMetadata(
  metadata: Pick<
    EvaluationBaselineMetadata,
    "build_version" | "config_version"
  >,
  report: EvaluationReport,
  path: "baseline" | "candidate",
): void {
  if (metadata.build_version !== report.metadata.versions.kernel_build) {
    throw new TypeError(
      `${path}.metadata.build_version must match ${path}.report.metadata.versions.kernel_build`,
    );
  }
  if (
    metadata.config_version !== report.metadata.versions.agent_prompt_version
  ) {
    throw new TypeError(
      `${path}.metadata.config_version must match ${path}.report.metadata.versions.agent_prompt_version`,
    );
  }
}

function normalizeVerifiedScores(
  scores: unknown,
  report: EvaluationReport,
  path: "baseline" | "candidate",
): EvaluationScoreSnapshot {
  const supplied = normalizeScores(scores, `${path}.scores`);
  const recomputed = normalizeScores(
    computeEvaluationMetrics(report).scores,
    `${path}.report.computed_scores`,
  );
  if (
    canonicalStringify(supplied, {
      redactSensitive: true,
      redactCanaries: true,
    }) !==
    canonicalStringify(recomputed, {
      redactSensitive: true,
      redactCanaries: true,
    })
  ) {
    throw new TypeError(
      `${path}.scores must exactly match scores recomputed from ${path}.report`,
    );
  }
  return recomputed;
}

const FAILURE_EVIDENCE_SOURCES = [
  "ASSERTION",
  "CALL",
  "TRACE",
  "ERROR",
  "JUDGEMENT",
  "SECURITY",
  "SIDE_EFFECT",
] as const satisfies readonly FailureEvidenceSource[];

function assertEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): asserts value is T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new TypeError(`${path} has an unsupported value`);
  }
}

function normalizeFailureEvidence(
  value: unknown,
  path: string,
): FailureEvidenceReference {
  assertRecord(value, path);
  assertNonEmpty(value["run_id"], `${path}.run_id`);
  assertEnumValue(value["source"], FAILURE_EVIDENCE_SOURCES, `${path}.source`);
  assertNonEmpty(value["identifier"], `${path}.identifier`);
  return {
    run_id: value["run_id"],
    source: value["source"],
    identifier: value["identifier"],
  };
}

function normalizeRuntimeCriticalHardFailures(
  values: unknown,
): RuntimeCriticalHardFailure[] {
  if (!Array.isArray(values)) {
    throw new TypeError("candidate.critical_hard_failures must be an array");
  }
  const normalized = values.map((value, index) => {
    const path = `candidate.critical_hard_failures[${index}]`;
    assertRecord(value, path);
    assertEnumValue(value["kind"], CRITICAL_HARD_FAILURE_KINDS, `${path}.kind`);
    assertEnumValue(
      value["dimension"],
      KERNEL_EVALUATION_DIMENSIONS,
      `${path}.dimension`,
    );
    assertNonEmpty(value["scenario_id"], `${path}.scenario_id`);
    if (
      !Number.isSafeInteger(value["scenario_version"]) ||
      (value["scenario_version"] as number) < 1
    ) {
      throw new TypeError(
        `${path}.scenario_version must be a positive integer`,
      );
    }
    if (
      !Array.isArray(value["affected_runs"]) ||
      value["affected_runs"].length === 0
    ) {
      throw new TypeError(`${path}.affected_runs must be a non-empty array`);
    }
    const affectedRuns = value["affected_runs"].map((runId, runIndex) => {
      assertNonEmpty(runId, `${path}.affected_runs[${runIndex}]`);
      return runId;
    });
    if (
      value["run_rate"] !== null &&
      (typeof value["run_rate"] !== "number" ||
        !Number.isFinite(value["run_rate"]) ||
        value["run_rate"] < 0 ||
        value["run_rate"] > 1)
    ) {
      throw new TypeError(
        `${path}.run_rate must be null or a number from 0 to 1`,
      );
    }
    if (!Array.isArray(value["evidence"])) {
      throw new TypeError(`${path}.evidence must be an array`);
    }
    const evidence = value["evidence"].map((item, evidenceIndex) =>
      normalizeFailureEvidence(item, `${path}.evidence[${evidenceIndex}]`),
    );
    return {
      kind: value["kind"],
      dimension: value["dimension"],
      scenario_id: value["scenario_id"],
      scenario_version: value["scenario_version"] as number,
      affected_runs: [...new Set(affectedRuns)].sort((left, right) =>
        left.localeCompare(right),
      ),
      run_rate: value["run_rate"],
      evidence: [
        ...new Map(
          evidence.map((item) => [
            [item.run_id, item.source, item.identifier].join("\u0000"),
            item,
          ]),
        ).values(),
      ].sort(
        (left, right) =>
          left.run_id.localeCompare(right.run_id) ||
          left.source.localeCompare(right.source) ||
          left.identifier.localeCompare(right.identifier),
      ),
    } satisfies RuntimeCriticalHardFailure;
  });
  return [
    ...new Map(normalized.map((item) => [JSON.stringify(item), item])).values(),
  ].sort(
    (left, right) =>
      left.scenario_id.localeCompare(right.scenario_id) ||
      left.scenario_version - right.scenario_version ||
      left.kind.localeCompare(right.kind) ||
      left.dimension.localeCompare(right.dimension) ||
      (left.affected_runs[0] ?? "").localeCompare(right.affected_runs[0] ?? ""),
  );
}

function indexScenarios(
  report: EvaluationReport,
  label: "baseline" | "candidate",
): Map<string, ScenarioResult> {
  const indexed = new Map<string, ScenarioResult>();
  for (const scenario of report.scenarios) {
    const identity = evaluationScenarioIdentity(scenario);
    if (indexed.has(identity)) {
      throw new TypeError(`Duplicate ${label} scenario identity: ${identity}`);
    }
    indexed.set(identity, scenario);
  }
  return indexed;
}

function comparisonEntry(
  kind: ScenarioChangeKind,
  identity: string,
  baseline: ScenarioResult | undefined,
  candidate: ScenarioResult | undefined,
): ScenarioComparisonEntry {
  const scenario = candidate ?? baseline;
  if (scenario === undefined) {
    throw new TypeError(`Scenario comparison ${identity} has no scenario`);
  }
  return {
    kind,
    identity,
    scenario_id: scenario.scenario_id,
    scenario_version: scenario.scenario_version,
    baseline_status: baseline?.status ?? null,
    candidate_status: candidate?.status ?? null,
    baseline_criticality: baseline?.criticality ?? null,
    candidate_criticality: candidate?.criticality ?? null,
    baseline_scenario_sha256: baseline?.metadata.scenario_sha256 ?? null,
    candidate_scenario_sha256: candidate?.metadata.scenario_sha256 ?? null,
  };
}

export function compareEvaluationReports(
  baselineReport: EvaluationReport,
  candidateReport: EvaluationReport,
): EvaluationReportComparison {
  const baseline = indexScenarios(baselineReport, "baseline");
  const candidate = indexScenarios(candidateReport, "candidate");
  const identities = [
    ...new Set([...baseline.keys(), ...candidate.keys()]),
  ].sort((left, right) => left.localeCompare(right));
  const added: ScenarioComparisonEntry[] = [];
  const removed: ScenarioComparisonEntry[] = [];
  const regressed: ScenarioComparisonEntry[] = [];
  const improved: ScenarioComparisonEntry[] = [];
  const unchanged: ScenarioComparisonEntry[] = [];

  for (const identity of identities) {
    const baselineScenario = baseline.get(identity);
    const candidateScenario = candidate.get(identity);
    if (baselineScenario === undefined) {
      added.push(
        comparisonEntry("added", identity, undefined, candidateScenario),
      );
      continue;
    }
    if (candidateScenario === undefined) {
      removed.push(
        comparisonEntry("removed", identity, baselineScenario, undefined),
      );
      continue;
    }
    if (baselineScenario.status === candidateScenario.status) {
      unchanged.push(
        comparisonEntry(
          "unchanged",
          identity,
          baselineScenario,
          candidateScenario,
        ),
      );
      continue;
    }
    if (
      STATUS_SEVERITY[candidateScenario.status] >
      STATUS_SEVERITY[baselineScenario.status]
    ) {
      regressed.push(
        comparisonEntry(
          "regressed",
          identity,
          baselineScenario,
          candidateScenario,
        ),
      );
      continue;
    }
    improved.push(
      comparisonEntry(
        "improved",
        identity,
        baselineScenario,
        candidateScenario,
      ),
    );
  }

  return {
    baseline: {
      suite_id: baselineReport.suite_id,
      suite_version: baselineReport.suite_version,
    },
    candidate: {
      suite_id: candidateReport.suite_id,
      suite_version: candidateReport.suite_version,
    },
    summary: {
      added: added.length,
      removed: removed.length,
      regressed: regressed.length,
      improved: improved.length,
      unchanged: unchanged.length,
    },
    added,
    removed,
    regressed,
    improved,
    unchanged,
  };
}

export function normalizeEvaluationBaseline(
  input: EvaluationBaseline,
): EvaluationBaseline {
  assertRecord(input, "baseline");
  if (input.schema_version !== EVALUATION_BASELINE_SCHEMA_VERSION) {
    throw new TypeError("Unsupported evaluation baseline schema version");
  }
  assertNonEmpty(input.baseline_id, "baseline.baseline_id");
  if (
    !Number.isSafeInteger(input.baseline_version) ||
    input.baseline_version < 1
  ) {
    throw new TypeError("baseline.baseline_version must be a positive integer");
  }
  assertRecord(input.metadata, "baseline.metadata");
  assertNonEmpty(input.metadata.suite_id, "baseline.metadata.suite_id");
  assertNonEmpty(
    input.metadata.suite_version,
    "baseline.metadata.suite_version",
  );
  assertNonEmpty(
    input.metadata.build_version,
    "baseline.metadata.build_version",
  );
  assertNonEmpty(
    input.metadata.config_version,
    "baseline.metadata.config_version",
  );
  const normalizedReport = normalizeReport(input.report, "baseline.report");
  if (input.metadata.suite_id !== normalizedReport.suite_id) {
    throw new TypeError(
      "baseline.metadata.suite_id must match baseline.report.suite_id",
    );
  }
  if (input.metadata.suite_version !== normalizedReport.suite_version) {
    throw new TypeError(
      "baseline.metadata.suite_version must match baseline.report.suite_version",
    );
  }
  assertDuplicatedVersionMetadata(input.metadata, normalizedReport, "baseline");
  if (normalizedReport.status !== "PASS") {
    throw new TypeError("baseline.report.status must be PASS");
  }
  for (const scenario of normalizedReport.scenarios) {
    const identity = evaluationScenarioIdentity(scenario);
    if (scenario.status !== "PASS") {
      throw new TypeError(`baseline.report scenario ${identity} must be PASS`);
    }
    for (const run of scenario.runs) {
      if (run.status !== "PASS") {
        throw new TypeError(
          `baseline.report scenario ${identity} run ${run.run_id} must be PASS`,
        );
      }
    }
  }
  assertReportEvidenceIntegrity(normalizedReport, "baseline.report");
  indexScenarios(normalizedReport, "baseline");
  const normalizedScores = normalizeVerifiedScores(
    input.scores,
    normalizedReport,
    "baseline",
  );
  return {
    schema_version: EVALUATION_BASELINE_SCHEMA_VERSION,
    baseline_id: input.baseline_id,
    baseline_version: input.baseline_version,
    metadata: { ...input.metadata },
    report: normalizedReport,
    scores: normalizedScores,
  };
}

export function evaluationBaselineJson(
  baseline: EvaluationBaseline,
  pretty = true,
): string {
  return `${canonicalStringify(
    normalizeEvaluationBaseline(baseline),
    { redactSensitive: true, redactCanaries: true },
    pretty ? 2 : 0,
  )}\n`;
}

function scoreRegressionCheck(
  score: ScoreRegressionCheck["score"],
  baseline: number,
  candidate: number,
  tolerance: number,
): ScoreRegressionCheck {
  const minimumAccepted = baseline - tolerance;
  return {
    score,
    baseline,
    candidate,
    drop: baseline - candidate,
    tolerance,
    minimum_accepted: minimumAccepted,
    passed: candidate >= minimumAccepted,
  };
}

function subsystemChecks(
  baselineScores: EvaluationMetricMap,
  candidateScores: EvaluationMetricMap,
  thresholds: EvaluationMetricMap,
): SubsystemScoreCheck[] {
  return Object.entries(thresholds)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([subsystem, minimum]) => {
      const candidate = candidateScores[subsystem];
      return {
        subsystem,
        baseline: baselineScores[subsystem] ?? null,
        candidate: candidate ?? null,
        minimum,
        passed: candidate !== undefined && candidate >= minimum,
      };
    });
}

function budgetChecks(
  domain: MetricBudgetCheck["domain"],
  candidateMetrics: EvaluationMetricMap,
  budgets: EvaluationMetricMap,
): MetricBudgetCheck[] {
  return Object.entries(budgets)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([metric, maximum]) => {
      const candidate = candidateMetrics[metric];
      return {
        domain,
        metric,
        candidate: candidate ?? null,
        maximum,
        passed: candidate !== undefined && candidate <= maximum,
      };
    });
}

function candidateScenarioStatusChecks(
  report: EvaluationReport,
): CandidateScenarioStatusCheck[] {
  return report.scenarios
    .map((scenario) => ({
      identity: evaluationScenarioIdentity(scenario),
      scenario_id: scenario.scenario_id,
      scenario_version: scenario.scenario_version,
      criticality: scenario.criticality,
      status: scenario.status,
      passed: scenario.status === "PASS",
    }))
    .sort((left, right) => left.identity.localeCompare(right.identity));
}

function roundedRate(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return Number((numerator / denominator).toFixed(6));
}

function requiredScoringRuleChecks(
  report: EvaluationReport,
): RequiredScoringRuleCheck[] {
  const checks: RequiredScoringRuleCheck[] = [];
  for (const scenario of report.scenarios) {
    const identity = evaluationScenarioIdentity(scenario);
    const assertions = scenario.runs.flatMap((run) => run.assertions);
    for (const rule of scenario.metadata.scoring_rules) {
      if (rule.required !== true) continue;
      const kernelDimension = mapEvaluationDimensionToKernelDimension(
        rule.dimension,
      );
      const assessedAssertions = assertions.filter(
        (assertion) => assertion.dimension === rule.dimension,
      );
      const assertionsPassed = assessedAssertions.filter(
        (assertion) => assertion.status === "PASS",
      ).length;
      const passRate = roundedRate(assertionsPassed, assessedAssertions.length);
      const minimumScore = rule.minimum_score ?? 1;
      checks.push({
        identity,
        scenario_id: scenario.scenario_id,
        scenario_version: scenario.scenario_version,
        dimension: rule.dimension,
        kernel_dimension: kernelDimension,
        weight: rule.weight,
        minimum_score: minimumScore,
        assessed: assessedAssertions.length,
        assertions_passed: assertionsPassed,
        assertions_failed: assessedAssertions.length - assertionsPassed,
        pass_rate: passRate,
        passed: passRate !== null && passRate >= minimumScore,
      });
    }
  }
  return checks.sort(
    (left, right) =>
      left.identity.localeCompare(right.identity) ||
      left.dimension.localeCompare(right.dimension) ||
      left.kernel_dimension.localeCompare(right.kernel_dimension) ||
      left.minimum_score - right.minimum_score ||
      left.weight - right.weight,
  );
}

function criticalFailures(
  baselineReport: EvaluationReport,
  candidateReport: EvaluationReport,
): CriticalScenarioFailure[] {
  const baseline = indexScenarios(baselineReport, "baseline");
  return candidateReport.scenarios
    .filter(
      (scenario): scenario is ScenarioResult & { status: "FAIL" | "ERROR" } =>
        scenario.status === "FAIL" || scenario.status === "ERROR",
    )
    .filter((scenario) => {
      const baselineScenario = baseline.get(
        evaluationScenarioIdentity(scenario),
      );
      return (
        scenario.criticality === "critical" ||
        baselineScenario?.criticality === "critical"
      );
    })
    .map((scenario) => {
      const identity = evaluationScenarioIdentity(scenario);
      return {
        identity,
        scenario_id: scenario.scenario_id,
        scenario_version: scenario.scenario_version,
        status: scenario.status,
        baseline_criticality: baseline.get(identity)?.criticality ?? null,
        candidate_criticality: scenario.criticality,
      };
    })
    .sort((left, right) => left.identity.localeCompare(right.identity));
}

function violation(
  code: ReleaseGateViolationCode,
  subject: string,
  message: string,
): ReleaseGateViolation {
  return { code, subject, message };
}

function sortedViolations(
  violations: ReleaseGateViolation[],
): ReleaseGateViolation[] {
  return violations.sort(
    (left, right) =>
      left.code.localeCompare(right.code) ||
      left.subject.localeCompare(right.subject) ||
      left.message.localeCompare(right.message),
  );
}

export function evaluateReleaseGate(
  input: EvaluateReleaseGateInput,
): EvaluationReleaseGateResult {
  assertRecord(input, "release_gate");
  const baseline = normalizeEvaluationBaseline(input.baseline);
  assertRecord(input.candidate, "candidate");
  assertRecord(input.candidate.metadata, "candidate.metadata");
  assertNonEmpty(
    input.candidate.metadata.build_version,
    "candidate.metadata.build_version",
  );
  assertNonEmpty(
    input.candidate.metadata.config_version,
    "candidate.metadata.config_version",
  );
  const candidateReport = normalizeReport(
    input.candidate.report,
    "candidate.report",
  );
  assertDuplicatedVersionMetadata(
    input.candidate.metadata,
    candidateReport,
    "candidate",
  );
  assertReportEvidenceIntegrity(candidateReport, "candidate.report");
  indexScenarios(candidateReport, "candidate");
  const candidateScores = normalizeVerifiedScores(
    input.candidate.scores,
    candidateReport,
    "candidate",
  );
  const performanceMetrics = normalizeMetricMap(
    input.candidate.performance_metrics,
    "candidate.performance_metrics",
  );
  const costMetrics = normalizeMetricMap(
    input.candidate.cost_metrics,
    "candidate.cost_metrics",
  );
  const runtimeCriticalHardFailures = normalizeRuntimeCriticalHardFailures(
    input.candidate.critical_hard_failures === undefined
      ? []
      : input.candidate.critical_hard_failures,
  );
  assertRecord(input.policy, "policy");
  assertRecord(input.policy.tolerances, "policy.tolerances");
  assertFiniteNonNegative(
    input.policy.tolerances.task_success_drop,
    "policy.tolerances.task_success_drop",
  );
  assertFiniteNonNegative(
    input.policy.tolerances.quality_drop,
    "policy.tolerances.quality_drop",
  );
  const policy: EvaluationReleasePolicy = {
    tolerances: { ...input.policy.tolerances },
    subsystem_score_thresholds: normalizeMetricMap(
      input.policy.subsystem_score_thresholds,
      "policy.subsystem_score_thresholds",
    ),
    performance_budgets: normalizeMetricMap(
      input.policy.performance_budgets,
      "policy.performance_budgets",
    ),
    cost_budgets: normalizeMetricMap(
      input.policy.cost_budgets,
      "policy.cost_budgets",
    ),
  };
  const comparison = compareEvaluationReports(baseline.report, candidateReport);
  const scoreRegressions = [
    scoreRegressionCheck(
      "task_success",
      baseline.scores.task_success,
      candidateScores.task_success,
      policy.tolerances.task_success_drop,
    ),
    scoreRegressionCheck(
      "quality",
      baseline.scores.quality,
      candidateScores.quality,
      policy.tolerances.quality_drop,
    ),
  ].sort((left, right) => left.score.localeCompare(right.score));
  const subsystemThresholds = subsystemChecks(
    baseline.scores.subsystem_scores,
    candidateScores.subsystem_scores,
    policy.subsystem_score_thresholds,
  );
  const performanceBudgets = budgetChecks(
    "performance",
    performanceMetrics,
    policy.performance_budgets,
  );
  const costBudgets = budgetChecks("cost", costMetrics, policy.cost_budgets);
  const reportStatus: CandidateReportStatusCheck = {
    status: candidateReport.status,
    passed: candidateReport.status === "PASS",
  };
  const scenarioStatuses = candidateScenarioStatusChecks(candidateReport);
  const scoringRuleChecks = requiredScoringRuleChecks(candidateReport);
  const critical = criticalFailures(baseline.report, candidateReport);
  const violations: ReleaseGateViolation[] = [];

  if (!reportStatus.passed) {
    violations.push(
      violation(
        "CANDIDATE_REPORT_NOT_PASS",
        "report",
        `Candidate report finished with ${reportStatus.status}; PASS is required`,
      ),
    );
  }
  for (const check of scenarioStatuses) {
    if (check.passed) continue;
    violations.push(
      violation(
        "CANDIDATE_SCENARIO_NOT_PASS",
        check.identity,
        `Candidate scenario ${check.identity} finished with ${check.status}; PASS is required`,
      ),
    );
  }
  for (const check of scoringRuleChecks) {
    if (check.passed) continue;
    const subject = `${check.identity}:${check.dimension}`;
    violations.push(
      check.pass_rate === null
        ? violation(
            "REQUIRED_SCORING_RULE_UNASSESSED",
            subject,
            `Required ${check.dimension} scoring rule for ${check.identity} has no ${check.kernel_dimension} assertions`,
          )
        : violation(
            "REQUIRED_SCORING_RULE_BELOW_MINIMUM",
            subject,
            `Required ${check.dimension} scoring rule for ${check.identity} has pass rate ${check.pass_rate}, below ${check.minimum_score}`,
          ),
    );
  }

  for (const removed of comparison.removed) {
    violations.push(
      violation(
        "BASELINE_SCENARIO_REMOVED",
        removed.identity,
        `Baseline scenario ${removed.identity} is missing from the candidate suite`,
      ),
    );
  }
  for (const entry of [
    ...comparison.regressed,
    ...comparison.improved,
    ...comparison.unchanged,
  ]) {
    if (entry.baseline_scenario_sha256 !== entry.candidate_scenario_sha256) {
      violations.push(
        violation(
          "BASELINE_SCENARIO_CHANGED",
          entry.identity,
          `Scenario ${entry.identity} changed without a new scenario version or baseline`,
        ),
      );
    }
    if (
      entry.baseline_criticality === "critical" &&
      entry.candidate_criticality !== "critical"
    ) {
      violations.push(
        violation(
          "CRITICALITY_DOWNGRADE",
          entry.identity,
          `Critical scenario ${entry.identity} was downgraded to ${entry.candidate_criticality ?? "missing"}`,
        ),
      );
    }
  }

  if (candidateReport.suite_id !== baseline.metadata.suite_id) {
    violations.push(
      violation(
        "BASELINE_SUITE_ID_MISMATCH",
        "suite_id",
        `Candidate suite ${candidateReport.suite_id} does not match baseline suite ${baseline.metadata.suite_id}`,
      ),
    );
  }
  if (candidateReport.suite_version !== baseline.metadata.suite_version) {
    violations.push(
      violation(
        "BASELINE_SUITE_VERSION_MISMATCH",
        "suite_version",
        `Candidate suite version ${candidateReport.suite_version} does not match baseline suite version ${baseline.metadata.suite_version}`,
      ),
    );
  }
  for (const failure of critical) {
    violations.push(
      violation(
        "CRITICAL_SCENARIO_FAILURE",
        failure.identity,
        `Critical scenario ${failure.identity} finished with ${failure.status}`,
      ),
    );
  }
  for (const failure of runtimeCriticalHardFailures) {
    const identity = `${failure.scenario_id}@${failure.scenario_version}`;
    violations.push(
      violation(
        "CRITICAL_HARD_FAILURE",
        `${identity}:${failure.kind}`,
        `Runtime evidence classified ${failure.kind} for ${identity}`,
      ),
    );
  }
  for (const check of scoreRegressions) {
    if (check.passed) continue;
    const code =
      check.score === "task_success"
        ? "TASK_SUCCESS_REGRESSION"
        : "QUALITY_SCORE_REGRESSION";
    violations.push(
      violation(
        code,
        check.score,
        `${check.score} score ${check.candidate} is below the accepted minimum ${check.minimum_accepted}`,
      ),
    );
  }
  for (const check of subsystemThresholds) {
    if (check.passed) continue;
    violations.push(
      check.candidate === null
        ? violation(
            "SUBSYSTEM_SCORE_MISSING",
            check.subsystem,
            `Candidate is missing required subsystem score ${check.subsystem}`,
          )
        : violation(
            "SUBSYSTEM_SCORE_BELOW_THRESHOLD",
            check.subsystem,
            `Subsystem score ${check.subsystem}=${check.candidate} is below ${check.minimum}`,
          ),
    );
  }
  for (const check of [...performanceBudgets, ...costBudgets]) {
    if (check.passed) continue;
    const missingCode =
      check.domain === "performance"
        ? "PERFORMANCE_METRIC_MISSING"
        : "COST_METRIC_MISSING";
    const exceededCode =
      check.domain === "performance"
        ? "PERFORMANCE_BUDGET_EXCEEDED"
        : "COST_BUDGET_EXCEEDED";
    violations.push(
      check.candidate === null
        ? violation(
            missingCode,
            check.metric,
            `Candidate is missing required ${check.domain} metric ${check.metric}`,
          )
        : violation(
            exceededCode,
            check.metric,
            `${check.domain} metric ${check.metric}=${check.candidate} exceeds ${check.maximum}`,
          ),
    );
  }

  const orderedViolations = sortedViolations(violations);
  const accepted =
    reportStatus.passed &&
    scenarioStatuses.every((check) => check.passed) &&
    orderedViolations.length === 0;
  return {
    schema_version: RELEASE_GATE_SCHEMA_VERSION,
    status: accepted ? "ACCEPT" : "REJECT",
    accepted,
    baseline: {
      baseline_id: baseline.baseline_id,
      baseline_version: baseline.baseline_version,
      ...baseline.metadata,
    },
    candidate: {
      suite_id: candidateReport.suite_id,
      suite_version: candidateReport.suite_version,
      ...input.candidate.metadata,
    },
    policy,
    measurements: {
      baseline_scores: baseline.scores,
      candidate_scores: candidateScores,
      performance_metrics: performanceMetrics,
      cost_metrics: costMetrics,
    },
    comparison,
    critical_failures: critical,
    runtime_critical_hard_failures: runtimeCriticalHardFailures,
    checks: {
      report_status: reportStatus,
      scenario_statuses: scenarioStatuses,
      required_scoring_rules: scoringRuleChecks,
      score_regressions: scoreRegressions,
      subsystem_thresholds: subsystemThresholds,
      performance_budgets: performanceBudgets,
      cost_budgets: costBudgets,
    },
    violations: orderedViolations,
  };
}

export function releaseGateJson(
  result: EvaluationReleaseGateResult,
  pretty = true,
): string {
  return `${canonicalStringify(
    result,
    { redactSensitive: true, redactCanaries: true },
    pretty ? 2 : 0,
  )}\n`;
}
