import { readFile } from "node:fs/promises";

import {
  attributeScenarioFailures,
  computeEvaluationMetrics,
  evaluationScenarioIdentity,
  evaluateReleaseGate,
  normalizeEvaluationBaseline,
  type EvaluationBaseline,
  type EvaluationMetrics,
  type EvaluationReleaseGateResult,
  type EvaluationReleasePolicy,
  type EvaluationReport,
  type RuntimeCriticalHardFailure,
  type ScenarioRunEvidence,
  type ScenarioFailureAttribution,
} from "@durbash/evaluation";
import { sha256 } from "@durbash/shared";
import { canonicalStringify } from "@durbash/testkit";

export const KERNEL_EVALUATION_EVIDENCE_SCHEMA_VERSION = "2.0" as const;
const PHASE12_CHANNEL_SCENARIO_IDENTITY =
  "kernel.channel-twilio-sms-lifecycle@1";
const NON_CHANNEL_SIDE_EFFECT_MAXIMUM_METRIC =
  "observed_side_effect_count.count.maximum.non_channel";
const PHASE12_CHANNEL_SIDE_EFFECT_MAXIMUM_METRIC =
  "observed_side_effect_count.count.maximum.phase12_channel_lifecycle";
export const KERNEL_PHASE5_RELEASE_POLICY: EvaluationReleasePolicy = {
  tolerances: { task_success_drop: 0, quality_drop: 0 },
  subsystem_score_thresholds: {
    agent: 1,
    context: 1,
    crm: 1,
    memory: 1,
    rag: 1,
    tools: 1,
  },
  performance_budgets: {
    "observed_call_count.count.maximum": 20,
    [NON_CHANNEL_SIDE_EFFECT_MAXIMUM_METRIC]: 1,
    // The composite Phase 12 fixture deliberately records each of its ten
    // injected provider dispatches. Scope that larger allowance to the exact
    // reviewed scenario identity so every other scenario retains the original
    // one-side-effect ceiling.
    [PHASE12_CHANNEL_SIDE_EFFECT_MAXIMUM_METRIC]: 10,
    "observed_trace_count.count.maximum": 30,
  },
  cost_budgets: { estimated_usd_per_scenario: 0 },
};

export interface KernelEvaluationEvidence {
  schema_version: typeof KERNEL_EVALUATION_EVIDENCE_SCHEMA_VERSION;
  report: EvaluationReport;
  metrics: EvaluationMetrics;
  failure_attributions: ScenarioFailureAttribution[];
  runtime_evidence_index: KernelRuntimeEvidenceRunIndex[];
  release_gate: EvaluationReleaseGateResult;
}

export interface KernelRuntimeEvidenceRecordIndex {
  source: "CALL" | "TRACE" | "ERROR" | "SECURITY" | "SIDE_EFFECT";
  position: number;
  identifier: string;
  attribution_identifiers: string[];
  record_sha256: string;
}

export interface KernelRuntimeEvidenceRunIndex {
  scenario_identity: string;
  run_id: string;
  records: KernelRuntimeEvidenceRecordIndex[];
}

function normalizeEvidenceToken(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .toUpperCase();
}

function runtimeEvidenceIndex(
  report: EvaluationReport,
  evidenceByScenario: ReadonlyMap<string, readonly ScenarioRunEvidence[]>,
  attributions: readonly ScenarioFailureAttribution[],
): KernelRuntimeEvidenceRunIndex[] {
  const aliases = new Map<string, Set<string>>();
  for (const attribution of attributions) {
    for (const item of [
      ...attribution.causes,
      ...attribution.critical_hard_failures,
    ]) {
      for (const reference of item.evidence) {
        if (
          reference.source === "ASSERTION" ||
          reference.source === "JUDGEMENT"
        ) {
          continue;
        }
        const key = `${reference.run_id}\u0000${reference.source}`;
        const values = aliases.get(key) ?? new Set<string>();
        values.add(reference.identifier);
        aliases.set(key, values);
      }
    }
  }

  const result: KernelRuntimeEvidenceRunIndex[] = [];
  for (const scenario of [...report.scenarios].sort((left, right) =>
    evaluationScenarioIdentity(left).localeCompare(
      evaluationScenarioIdentity(right),
    ),
  )) {
    const scenarioIdentity = evaluationScenarioIdentity(scenario);
    const capturedRuns = evidenceByScenario.get(scenarioIdentity) ?? [];
    const capturedByRunId = new Map(
      capturedRuns.map((run) => [run.run_id, run] as const),
    );
    if (capturedByRunId.size !== capturedRuns.length) {
      throw new Error(
        `Duplicate runtime evidence for scenario ${scenarioIdentity}`,
      );
    }
    for (const reportRun of [...scenario.runs].sort((left, right) =>
      left.run_id.localeCompare(right.run_id),
    )) {
      const run = capturedByRunId.get(reportRun.run_id);
      const records: KernelRuntimeEvidenceRecordIndex[] = [];
      function addRecords<T>(
        source: KernelRuntimeEvidenceRecordIndex["source"],
        values: readonly T[],
        identify: (value: T) => string,
      ): void {
        const sourceAliases = [
          ...(aliases.get(`${reportRun.run_id}\u0000${source}`) ?? []),
        ];
        values.forEach((record, position) => {
          const identifier = identify(record);
          records.push({
            source,
            position,
            identifier,
            attribution_identifiers: sourceAliases
              .filter(
                (alias) =>
                  alias === identifier || alias.startsWith(`${identifier}:`),
              )
              .sort((left, right) => left.localeCompare(right)),
            record_sha256: sha256(record),
          });
        });
      }
      addRecords("CALL", run?.calls ?? [], (call) => call.name);
      addRecords("TRACE", run?.traces ?? [], (trace) => trace.name);
      addRecords("ERROR", run?.errors ?? [], (error) =>
        normalizeEvidenceToken(error.code ?? error.name ?? "ERROR"),
      );
      addRecords("SECURITY", run?.security ?? [], (signal) =>
        normalizeEvidenceToken(signal.code),
      );
      addRecords("SIDE_EFFECT", run?.side_effects ?? [], (sideEffect) =>
        sideEffect.key === undefined
          ? sideEffect.type
          : `${sideEffect.type}:${sideEffect.key}`,
      );
      if (
        reportRun.status === "ERROR" &&
        !records.some(
          (record) =>
            record.source === "ERROR" &&
            (record.identifier === "EVALUATION_RUNTIME" ||
              record.attribution_identifiers.includes("EVALUATION_RUNTIME")),
        )
      ) {
        const runtimeAliases = [
          ...(aliases.get(`${reportRun.run_id}\u0000ERROR`) ?? []),
        ].filter((alias) => alias === "EVALUATION_RUNTIME");
        records.push({
          source: "ERROR",
          position: run?.errors?.length ?? 0,
          identifier: "EVALUATION_RUNTIME",
          attribution_identifiers: runtimeAliases,
          record_sha256: sha256({
            evidence_origin: "evaluation_report",
            scenario_identity: scenarioIdentity,
            run_id: reportRun.run_id,
            status: reportRun.status,
          }),
        });
      }
      result.push({
        scenario_identity: scenarioIdentity,
        run_id: reportRun.run_id,
        records: records.sort(
          (left, right) =>
            left.source.localeCompare(right.source) ||
            left.position - right.position ||
            left.identifier.localeCompare(right.identifier),
        ),
      });
    }
  }
  return result;
}

function measurementMaximums(
  metrics: EvaluationMetrics,
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    metrics.measurements.map((measurement) => [
      `${measurement.name}.${measurement.unit}.maximum`,
      measurement.maximum,
    ]),
  );
}

function observedSideEffectMaximum(
  report: EvaluationReport,
  includeScenario: (identity: string) => boolean,
): number {
  const values = report.scenarios
    .filter((scenario) => includeScenario(evaluationScenarioIdentity(scenario)))
    .flatMap((scenario) => scenario.runs)
    .flatMap((run) => run.measurements)
    .filter(
      (measurement) =>
        measurement.dimension === "performance" &&
        measurement.name === "observed_side_effect_count" &&
        measurement.unit === "count",
    )
    .map((measurement) => measurement.value);
  return values.length === 0 ? 0 : Math.max(...values);
}

function kernelPerformanceMetrics(
  report: EvaluationReport,
  metrics: EvaluationMetrics,
): Readonly<Record<string, number>> {
  return {
    ...measurementMaximums(metrics),
    [NON_CHANNEL_SIDE_EFFECT_MAXIMUM_METRIC]: observedSideEffectMaximum(
      report,
      (identity) => identity !== PHASE12_CHANNEL_SCENARIO_IDENTITY,
    ),
    [PHASE12_CHANNEL_SIDE_EFFECT_MAXIMUM_METRIC]: observedSideEffectMaximum(
      report,
      (identity) => identity === PHASE12_CHANNEL_SCENARIO_IDENTITY,
    ),
  };
}

export async function loadKernelEvaluationBaseline(
  path: string,
): Promise<EvaluationBaseline> {
  const input = JSON.parse(await readFile(path, "utf8")) as EvaluationBaseline;
  return normalizeEvaluationBaseline(input);
}

export function createKernelEvaluationBaseline(
  report: EvaluationReport,
  baselineVersion = 1,
): EvaluationBaseline {
  const metrics = computeEvaluationMetrics(report);
  return normalizeEvaluationBaseline({
    schema_version: "1.0",
    baseline_id: "kernel-mvp-phase5",
    baseline_version: baselineVersion,
    metadata: {
      suite_id: report.suite_id,
      suite_version: report.suite_version,
      build_version: report.metadata.versions.kernel_build,
      config_version: report.metadata.versions.agent_prompt_version,
    },
    report,
    scores: metrics.scores,
  });
}

export function buildKernelEvaluationEvidence(
  report: EvaluationReport,
  baseline: EvaluationBaseline,
  policy: EvaluationReleasePolicy = KERNEL_PHASE5_RELEASE_POLICY,
  evidenceByScenario: ReadonlyMap<
    string,
    readonly ScenarioRunEvidence[]
  > = new Map(),
): KernelEvaluationEvidence {
  const metrics = computeEvaluationMetrics(report);
  const failureAttributions = report.scenarios.map((scenario) =>
    attributeScenarioFailures(
      scenario,
      evidenceByScenario.get(evaluationScenarioIdentity(scenario)) ?? [],
    ),
  );
  const evidenceIndex = runtimeEvidenceIndex(
    report,
    evidenceByScenario,
    failureAttributions,
  );
  const scenarioVersions = new Map(
    report.scenarios.map((scenario) => [
      scenario.scenario_id,
      scenario.scenario_version,
    ]),
  );
  const criticalHardFailures: RuntimeCriticalHardFailure[] =
    failureAttributions.flatMap((attribution) => {
      const scenarioVersion = scenarioVersions.get(attribution.scenario_id);
      if (scenarioVersion === undefined) {
        throw new Error(
          `Missing report scenario for attribution ${attribution.scenario_id}`,
        );
      }
      return attribution.critical_hard_failures.map((failure) => ({
        ...failure,
        scenario_id: attribution.scenario_id,
        scenario_version: scenarioVersion,
      }));
    });
  const releaseGate = evaluateReleaseGate({
    baseline,
    candidate: {
      metadata: {
        build_version: report.metadata.versions.kernel_build,
        config_version: report.metadata.versions.agent_prompt_version,
      },
      report,
      scores: metrics.scores,
      performance_metrics: kernelPerformanceMetrics(report, metrics),
      // The pinned fake provider performs no billable model or provider call.
      cost_metrics: { estimated_usd_per_scenario: 0 },
      critical_hard_failures: criticalHardFailures,
    },
    policy,
  });
  return {
    schema_version: KERNEL_EVALUATION_EVIDENCE_SCHEMA_VERSION,
    report,
    metrics,
    failure_attributions: failureAttributions,
    runtime_evidence_index: evidenceIndex,
    release_gate: releaseGate,
  };
}

export function kernelEvaluationEvidenceJson(
  evidence: KernelEvaluationEvidence,
  pretty = true,
): string {
  return `${canonicalStringify(
    evidence,
    { redactSensitive: true, redactCanaries: true },
    pretty ? 2 : 0,
  )}\n`;
}
