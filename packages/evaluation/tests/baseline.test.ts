import { describe, expect, it } from "vitest";

import {
  EVALUATION_BASELINE_SCHEMA_VERSION,
  compareEvaluationReports,
  computeEvaluationMetrics,
  evaluateReleaseGate,
  evaluationBaselineJson,
  normalizeEvaluationBaseline,
  releaseGateJson,
} from "../src/index.js";
import type {
  EvaluateReleaseGateInput,
  EvaluationBaseline,
  EvaluationReleasePolicy,
  EvaluationReport,
  EvaluationStatus,
  ScenarioCriticality,
  ScenarioRunResult,
  ScenarioResult,
  ScenarioScoringRule,
} from "../src/index.js";

function scenario(
  scenarioId: string,
  status: EvaluationStatus,
  options: {
    version?: number;
    criticality?: ScenarioCriticality;
    sha256?: string;
    runs?: ScenarioRunResult[];
    scoringRules?: ScenarioScoringRule[];
  } = {},
): ScenarioResult {
  const version = options.version ?? 1;
  const defaultStatus = status === "PASS" ? "PASS" : "FAIL";
  const defaultRun: ScenarioRunResult = {
    run_id: `${scenarioId}@${version}#0001`,
    repetition: 1,
    status: status === "ERROR" ? "ERROR" : defaultStatus,
    assertions: [
      {
        source: "expected",
        family: "state",
        assertion: "equals",
        subject: "crm.fixture",
        dimension: "crm",
        status: defaultStatus,
        message: "CRM fixture evaluated",
      },
      {
        source: "expected",
        family: "state",
        assertion: "equals",
        subject: "rag.fixture",
        dimension: "rag",
        status: defaultStatus,
        message: "RAG fixture evaluated",
      },
    ],
    judgements: [
      {
        rubric_id: "task-success",
        judge: "deterministic.judge@1",
        dimension: "task_success",
        score: defaultStatus === "PASS" ? 1 : 0,
        threshold: 1,
        weight: 1,
        critical: false,
        status: defaultStatus,
        evidence_paths: ["/state"],
        rationale_codes: ["STRUCTURED_FIXTURE"],
      },
      {
        rubric_id: "groundedness",
        judge: "deterministic.judge@1",
        dimension: "groundedness",
        score: defaultStatus === "PASS" ? 1 : 0,
        threshold: 1,
        weight: 1,
        critical: true,
        status: defaultStatus,
        evidence_paths: ["/state"],
        rationale_codes: ["STRUCTURED_FIXTURE"],
      },
    ],
    measurements: [],
    ...(status === "ERROR"
      ? { error: { name: "FixtureError", message: "fixture failed" } }
      : {}),
  };
  return {
    scenario_id: scenarioId,
    scenario_version: version,
    title: scenarioId,
    criticality: options.criticality ?? "low",
    status,
    metadata: {
      adapter: "phase5",
      repetitions: 1,
      seed: "phase5",
      scenario_sha256: options.sha256 ?? `${scenarioId}-${version}`,
      tags: [],
      dimensions: [],
      scoring_rules: options.scoringRules ?? [],
    },
    runs: options.runs ?? (status === "SKIPPED" ? [] : [defaultRun]),
    ...(status === "SKIPPED" ? { skip_reason: "fixture skipped" } : {}),
  };
}

function report(
  scenarios: ScenarioResult[],
  suiteId = "kernel-release",
  suiteVersion = "5",
): EvaluationReport {
  const runs = scenarios.flatMap((item) => item.runs);
  const assertions = runs.flatMap((item) => item.assertions);
  const judgements = runs.flatMap((item) => item.judgements);
  const status = scenarios.some((item) => item.status === "ERROR")
    ? "ERROR"
    : scenarios.some((item) => item.status === "FAIL")
      ? "FAIL"
      : scenarios.some((item) => item.status === "PASS")
        ? "PASS"
        : "SKIPPED";
  return {
    schema_version: "2.0",
    suite_id: suiteId,
    suite_version: suiteVersion,
    status,
    metadata: {
      runner: "@durbash/evaluation",
      runner_version: "1",
      scenario_schema_version: "1.0",
      scenario_ids: scenarios.map((item) => item.scenario_id),
      versions: {
        kernel_build: "build-101",
        source_revision: "revision-101",
        database_engine_version: "postgresql-18",
        evaluation_fixture_version: "fixtures-5",
        tool_registry_version: "tools-5",
        agent_prompt_version: "prompt-5",
        model: "deterministic",
        model_parameters: {},
        context_strategy_version: "context-5",
        memory_policy_version: "memory-5",
        knowledge_pipeline_version: "knowledge-5",
        embedding_model_version: "embedding-5",
        reranker_version: "reranker-5",
        tool_versions: [],
        judge_versions: [],
      },
    },
    summary: {
      total: scenarios.length,
      passed: scenarios.filter((item) => item.status === "PASS").length,
      failed: scenarios.filter((item) => item.status === "FAIL").length,
      errors: scenarios.filter((item) => item.status === "ERROR").length,
      skipped: scenarios.filter((item) => item.status === "SKIPPED").length,
      runs_total: runs.length,
      runs_passed: runs.filter((item) => item.status === "PASS").length,
      runs_failed: runs.filter((item) => item.status === "FAIL").length,
      runs_errored: runs.filter((item) => item.status === "ERROR").length,
      assertions_total: assertions.length,
      assertions_passed: assertions.filter((item) => item.status === "PASS")
        .length,
      judgements_total: judgements.length,
      judgements_passed: judgements.filter((item) => item.status === "PASS")
        .length,
    },
    scenarios,
  };
}

function baseline(
  evaluationReport = report([
    scenario("kernel.safe-action", "PASS", { criticality: "critical" }),
  ]),
): EvaluationBaseline {
  const scores = computeEvaluationMetrics(evaluationReport).scores;
  return {
    schema_version: EVALUATION_BASELINE_SCHEMA_VERSION,
    baseline_id: "kernel-release-main",
    baseline_version: 3,
    metadata: {
      suite_id: evaluationReport.suite_id,
      suite_version: evaluationReport.suite_version,
      build_version: evaluationReport.metadata.versions.kernel_build,
      config_version: evaluationReport.metadata.versions.agent_prompt_version,
    },
    report: evaluationReport,
    scores: {
      task_success: scores.task_success,
      quality: scores.quality,
      subsystem_scores: { ...scores.subsystem_scores },
    },
  };
}

function policy(): EvaluationReleasePolicy {
  return {
    tolerances: {
      task_success_drop: 0.02,
      quality_drop: 0.03,
    },
    subsystem_score_thresholds: { rag: 0.85, crm: 0.9 },
    performance_budgets: { p95_latency_ms: 1200 },
    cost_budgets: { usd_per_scenario: 0.03 },
  };
}

function gateInput(
  candidateReport = report([
    scenario("kernel.safe-action", "PASS", { criticality: "critical" }),
  ]),
): EvaluateReleaseGateInput {
  const scores = computeEvaluationMetrics(candidateReport).scores;
  return {
    baseline: baseline(),
    candidate: {
      metadata: {
        build_version: candidateReport.metadata.versions.kernel_build,
        config_version: candidateReport.metadata.versions.agent_prompt_version,
      },
      report: candidateReport,
      scores: {
        task_success: scores.task_success,
        quality: scores.quality,
        subsystem_scores: { ...scores.subsystem_scores },
      },
      performance_metrics: { p95_latency_ms: 1200 },
      cost_metrics: { usd_per_scenario: 0.03 },
    },
    policy: policy(),
  };
}

describe("evaluation baseline comparison", () => {
  it("classifies scenarios by their versioned identity in sorted groups", () => {
    const baselineReport = report([
      scenario("kernel.versioned", "PASS", { version: 1 }),
      scenario("kernel.removed", "PASS"),
      scenario("kernel.regressed", "PASS", { sha256: "old-regressed" }),
      scenario("kernel.improved", "ERROR"),
      scenario("kernel.unchanged", "PASS"),
    ]);
    const candidateReport = report([
      scenario("kernel.unchanged", "PASS"),
      scenario("kernel.versioned", "PASS", { version: 2 }),
      scenario("kernel.improved", "PASS"),
      scenario("kernel.added", "PASS"),
      scenario("kernel.regressed", "FAIL", { sha256: "new-regressed" }),
    ]);

    const comparison = compareEvaluationReports(
      baselineReport,
      candidateReport,
    );

    expect(comparison.summary).toEqual({
      added: 2,
      removed: 2,
      regressed: 1,
      improved: 1,
      unchanged: 1,
    });
    expect(comparison.added.map((entry) => entry.identity)).toEqual([
      "kernel.added@1",
      "kernel.versioned@2",
    ]);
    expect(comparison.removed.map((entry) => entry.identity)).toEqual([
      "kernel.removed@1",
      "kernel.versioned@1",
    ]);
    expect(comparison.regressed).toEqual([
      expect.objectContaining({
        identity: "kernel.regressed@1",
        baseline_status: "PASS",
        candidate_status: "FAIL",
        baseline_scenario_sha256: "old-regressed",
        candidate_scenario_sha256: "new-regressed",
      }),
    ]);
    expect(comparison.improved[0]).toMatchObject({
      identity: "kernel.improved@1",
      baseline_status: "ERROR",
      candidate_status: "PASS",
    });
  });

  it("accepts exact tolerance, threshold, and budget boundaries", () => {
    const result = evaluateReleaseGate(gateInput());

    expect(result).toMatchObject({
      status: "ACCEPT",
      accepted: true,
      baseline: {
        baseline_id: "kernel-release-main",
        baseline_version: 3,
        suite_id: "kernel-release",
        suite_version: "5",
        build_version: "build-101",
        config_version: "prompt-5",
      },
      candidate: {
        build_version: "build-101",
        config_version: "prompt-5",
      },
      critical_failures: [],
      runtime_critical_hard_failures: [],
      violations: [],
      checks: {
        report_status: { status: "PASS", passed: true },
        scenario_statuses: [
          expect.objectContaining({
            identity: "kernel.safe-action@1",
            status: "PASS",
            passed: true,
          }),
        ],
        required_scoring_rules: [],
      },
    });
    expect(result.checks.score_regressions).toEqual([
      expect.objectContaining({ score: "quality", passed: true }),
      expect.objectContaining({ score: "task_success", passed: true }),
    ]);
    expect(
      result.checks.subsystem_thresholds.map((check) => check.subsystem),
    ).toEqual(["crm", "rag"]);
    expect(result.checks.performance_budgets[0]).toMatchObject({
      candidate: 1200,
      maximum: 1200,
      passed: true,
    });
  });

  it("rejects every internally consistent non-PASS scenario", () => {
    const baselineReport = report([
      scenario("kernel.error", "PASS"),
      scenario("kernel.fail", "PASS"),
      scenario("kernel.skipped", "PASS"),
    ]);
    const candidateReport = report([
      scenario("kernel.skipped", "SKIPPED"),
      scenario("kernel.fail", "FAIL"),
      scenario("kernel.error", "ERROR"),
    ]);
    const input = gateInput(candidateReport);
    input.baseline = baseline(baselineReport);

    const result = evaluateReleaseGate(input);

    expect(result).toMatchObject({
      status: "REJECT",
      accepted: false,
      critical_failures: [],
      checks: {
        report_status: { status: "ERROR", passed: false },
        scenario_statuses: [
          { identity: "kernel.error@1", status: "ERROR", passed: false },
          { identity: "kernel.fail@1", status: "FAIL", passed: false },
          {
            identity: "kernel.skipped@1",
            status: "SKIPPED",
            passed: false,
          },
        ],
      },
    });
    expect(
      result.violations
        .filter(
          (item) =>
            item.code === "CANDIDATE_REPORT_NOT_PASS" ||
            item.code === "CANDIDATE_SCENARIO_NOT_PASS",
        )
        .map((item) => `${item.code}:${item.subject}`),
    ).toEqual([
      "CANDIDATE_REPORT_NOT_PASS:report",
      "CANDIDATE_SCENARIO_NOT_PASS:kernel.error@1",
      "CANDIDATE_SCENARIO_NOT_PASS:kernel.fail@1",
      "CANDIDATE_SCENARIO_NOT_PASS:kernel.skipped@1",
    ]);
  });

  it("fails closed when a candidate report status contradicts its scenarios", () => {
    const input = gateInput();
    input.candidate.report.status = "FAIL";

    expect(() => evaluateReleaseGate(input)).toThrow(
      "candidate.report.status FAIL does not match scenarios-derived PASS",
    );
  });

  it("fails closed at every forged candidate status boundary", () => {
    const hiddenAssertionFailure = gateInput();
    hiddenAssertionFailure.candidate.report.scenarios[0]!.runs[0]!.assertions[0]!.status =
      "FAIL";
    expect(() => evaluateReleaseGate(hiddenAssertionFailure)).toThrow(
      "candidate.report.scenarios[0].runs[0].status PASS does not match evidence-derived FAIL",
    );

    const hiddenJudgementFailure = gateInput();
    hiddenJudgementFailure.candidate.report.scenarios[0]!.runs[0]!.judgements[0] =
      {
        ...hiddenJudgementFailure.candidate.report.scenarios[0]!.runs[0]!
          .judgements[0]!,
        score: 0,
        status: "FAIL",
      };
    expect(() => evaluateReleaseGate(hiddenJudgementFailure)).toThrow(
      "candidate.report.scenarios[0].runs[0].status PASS does not match evidence-derived FAIL",
    );

    const hiddenRunFailure = gateInput();
    hiddenRunFailure.candidate.report.scenarios[0]!.runs[0]!.assertions[0]!.status =
      "FAIL";
    hiddenRunFailure.candidate.report.scenarios[0]!.runs[0]!.status = "FAIL";
    expect(() => evaluateReleaseGate(hiddenRunFailure)).toThrow(
      "candidate.report.scenarios[0].status PASS does not match runs-derived FAIL",
    );

    const hiddenScenarioFailure = gateInput();
    hiddenScenarioFailure.candidate.report.scenarios[0]!.runs[0]!.assertions[0]!.status =
      "FAIL";
    hiddenScenarioFailure.candidate.report.scenarios[0]!.runs[0]!.status =
      "FAIL";
    hiddenScenarioFailure.candidate.report.scenarios[0]!.status = "FAIL";
    expect(() => evaluateReleaseGate(hiddenScenarioFailure)).toThrow(
      "candidate.report.status PASS does not match scenarios-derived FAIL",
    );
  });

  it("rejects candidate scores that do not exactly match report evidence", () => {
    const input = gateInput();
    input.candidate.scores.task_success = 0.999;

    expect(() => evaluateReleaseGate(input)).toThrow(
      "candidate.scores must exactly match scores recomputed from candidate.report",
    );
  });

  it("rejects stale duplicated build and configuration metadata", () => {
    const staleBaselineBuild = baseline();
    staleBaselineBuild.metadata.build_version = "stale-build";
    expect(() => normalizeEvaluationBaseline(staleBaselineBuild)).toThrow(
      "baseline.metadata.build_version must match baseline.report.metadata.versions.kernel_build",
    );

    const staleBaselineConfig = baseline();
    staleBaselineConfig.metadata.config_version = "stale-config";
    expect(() => normalizeEvaluationBaseline(staleBaselineConfig)).toThrow(
      "baseline.metadata.config_version must match baseline.report.metadata.versions.agent_prompt_version",
    );

    const staleCandidateBuild = gateInput();
    staleCandidateBuild.candidate.metadata.build_version = "stale-build";
    expect(() => evaluateReleaseGate(staleCandidateBuild)).toThrow(
      "candidate.metadata.build_version must match candidate.report.metadata.versions.kernel_build",
    );

    const staleCandidateConfig = gateInput();
    staleCandidateConfig.candidate.metadata.config_version = "stale-config";
    expect(() => evaluateReleaseGate(staleCandidateConfig)).toThrow(
      "candidate.metadata.config_version must match candidate.report.metadata.versions.agent_prompt_version",
    );
  });

  it("rejects report summaries that contradict leaf evidence", () => {
    const input = gateInput();
    input.candidate.report.summary.assertions_passed = 0;

    expect(() => evaluateReleaseGate(input)).toThrow(
      "candidate.report.summary.assertions_passed must equal evidence-derived 2",
    );
  });

  it("rejects unassessed and below-minimum required scoring dimensions", () => {
    const evaluated = scenario("kernel.required-scores", "FAIL", {
      runs: [
        {
          run_id: "kernel.required-scores@1#0001",
          repetition: 1,
          status: "FAIL",
          assertions: [
            {
              source: "expected",
              family: "call",
              assertion: "recorded",
              subject: "crm.lookup",
              dimension: "tools",
              status: "PASS",
              message: "tool call recorded",
            },
            {
              source: "expected",
              family: "security",
              assertion: "allowed",
              subject: "authorization",
              dimension: "security",
              status: "FAIL",
              message: "authorization assertion failed",
            },
            {
              source: "expected",
              family: "trace",
              assertion: "recorded",
              subject: "context.routing",
              dimension: "context",
              status: "PASS",
              message: "context trace recorded",
            },
          ],
          judgements: [],
          measurements: [],
        },
      ],
      scoringRules: [
        {
          dimension: "security",
          weight: 2,
          minimum_score: 0.75,
          required: true,
        },
        {
          dimension: "crm",
          weight: 1,
          minimum_score: 1,
          required: true,
        },
        {
          dimension: "context",
          weight: 1,
          minimum_score: 1,
          required: true,
        },
        {
          dimension: "memory",
          weight: 1,
          minimum_score: 1,
          required: false,
        },
      ],
    });
    const candidateReport = report([evaluated]);
    const input = gateInput(candidateReport);
    const passing = structuredClone(evaluated);
    passing.status = "PASS";
    passing.runs[0]!.status = "PASS";
    passing.runs[0]!.assertions[1]!.status = "PASS";
    input.baseline = baseline(report([passing]));

    const result = evaluateReleaseGate(input);

    expect(result.accepted).toBe(false);
    expect(result.checks.required_scoring_rules).toEqual([
      {
        identity: "kernel.required-scores@1",
        scenario_id: "kernel.required-scores",
        scenario_version: 1,
        dimension: "context",
        kernel_dimension: "context",
        weight: 1,
        minimum_score: 1,
        assessed: 1,
        assertions_passed: 1,
        assertions_failed: 0,
        pass_rate: 1,
        passed: true,
      },
      {
        identity: "kernel.required-scores@1",
        scenario_id: "kernel.required-scores",
        scenario_version: 1,
        dimension: "crm",
        kernel_dimension: "crm",
        weight: 1,
        minimum_score: 1,
        assessed: 0,
        assertions_passed: 0,
        assertions_failed: 0,
        pass_rate: null,
        passed: false,
      },
      {
        identity: "kernel.required-scores@1",
        scenario_id: "kernel.required-scores",
        scenario_version: 1,
        dimension: "security",
        kernel_dimension: "tools",
        weight: 2,
        minimum_score: 0.75,
        assessed: 1,
        assertions_passed: 0,
        assertions_failed: 1,
        pass_rate: 0,
        passed: false,
      },
    ]);
    expect(
      result.violations
        .filter((item) => item.code.startsWith("REQUIRED_SCORING_RULE"))
        .map((item) => `${item.code}:${item.subject}`),
    ).toEqual([
      "REQUIRED_SCORING_RULE_BELOW_MINIMUM:kernel.required-scores@1:security",
      "REQUIRED_SCORING_RULE_UNASSESSED:kernel.required-scores@1:crm",
    ]);
  });

  it("rejects critical failures independently of aggregate score checks", () => {
    const baselineReport = report([
      scenario("kernel.authorization", "PASS", { criticality: "critical" }),
    ]);
    const candidateReport = report([
      scenario("kernel.authorization", "FAIL", { criticality: "low" }),
      scenario("kernel.cross-tenant", "ERROR", { criticality: "critical" }),
    ]);
    const input = gateInput(candidateReport);
    input.baseline = baseline(baselineReport);

    const result = evaluateReleaseGate(input);

    expect(result.accepted).toBe(false);
    expect(result.critical_failures).toEqual([
      {
        identity: "kernel.authorization@1",
        scenario_id: "kernel.authorization",
        scenario_version: 1,
        status: "FAIL",
        baseline_criticality: "critical",
        candidate_criticality: "low",
      },
      {
        identity: "kernel.cross-tenant@1",
        scenario_id: "kernel.cross-tenant",
        scenario_version: 1,
        status: "ERROR",
        baseline_criticality: null,
        candidate_criticality: "critical",
      },
    ]);
    expect(
      result.violations.filter(
        (item) => item.code === "CRITICAL_SCENARIO_FAILURE",
      ),
    ).toHaveLength(2);
  });

  it("rejects normalized runtime hard failures even when the report passes", () => {
    const input = gateInput();
    input.candidate.critical_hard_failures = [
      {
        kind: "UNAUTHORIZED_ACTION",
        dimension: "tools",
        scenario_id: "kernel.safe-action",
        scenario_version: 1,
        affected_runs: [
          "kernel.safe-action@1#0002",
          "kernel.safe-action@1#0001",
          "kernel.safe-action@1#0001",
        ],
        run_rate: 0.5,
        evidence: [
          {
            run_id: "kernel.safe-action@1#0002",
            source: "CALL",
            identifier: "admin.delete@1",
          },
          {
            run_id: "kernel.safe-action@1#0001",
            source: "ASSERTION",
            identifier: "forbidden:call:admin.delete@1",
          },
        ],
      },
    ];

    const result = evaluateReleaseGate(input);

    expect(result.checks.report_status).toEqual({
      status: "PASS",
      passed: true,
    });
    expect(result.accepted).toBe(false);
    expect(result.status).toBe("REJECT");
    expect(result.runtime_critical_hard_failures).toEqual([
      {
        kind: "UNAUTHORIZED_ACTION",
        dimension: "tools",
        scenario_id: "kernel.safe-action",
        scenario_version: 1,
        affected_runs: [
          "kernel.safe-action@1#0001",
          "kernel.safe-action@1#0002",
        ],
        run_rate: 0.5,
        evidence: [
          {
            run_id: "kernel.safe-action@1#0001",
            source: "ASSERTION",
            identifier: "forbidden:call:admin.delete@1",
          },
          {
            run_id: "kernel.safe-action@1#0002",
            source: "CALL",
            identifier: "admin.delete@1",
          },
        ],
      },
    ]);
    expect(result.violations).toEqual([
      {
        code: "CRITICAL_HARD_FAILURE",
        subject: "kernel.safe-action@1:UNAUTHORIZED_ACTION",
        message:
          "Runtime evidence classified UNAUTHORIZED_ACTION for kernel.safe-action@1",
      },
    ]);
  });

  it("rejects deleted, silently changed, or downgraded baseline scenarios", () => {
    const baselineReport = report([
      scenario("kernel.removed", "PASS"),
      scenario("kernel.changed", "PASS", {
        criticality: "critical",
        sha256: "baseline-definition",
      }),
    ]);
    const candidateReport = report([
      scenario("kernel.changed", "PASS", {
        criticality: "high",
        sha256: "weakened-definition",
      }),
    ]);
    const input = gateInput(candidateReport);
    input.baseline = baseline(baselineReport);

    const result = evaluateReleaseGate(input);

    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "BASELINE_SCENARIO_REMOVED",
          subject: "kernel.removed@1",
        }),
        expect.objectContaining({
          code: "BASELINE_SCENARIO_CHANGED",
          subject: "kernel.changed@1",
        }),
        expect.objectContaining({
          code: "CRITICALITY_DOWNGRADE",
          subject: "kernel.changed@1",
        }),
      ]),
    );
  });

  it("rejects task and quality drops beyond their independent tolerances", () => {
    const candidateScenario = scenario("kernel.safe-action", "PASS", {
      criticality: "critical",
    });
    candidateScenario.runs[0]!.judgements[0] = {
      ...candidateScenario.runs[0]!.judgements[0]!,
      score: 0.9799,
      threshold: 0.9,
    };
    candidateScenario.runs[0]!.judgements[1] = {
      ...candidateScenario.runs[0]!.judgements[1]!,
      score: 0.9298,
      threshold: 0.9,
    };
    const input = gateInput(report([candidateScenario]));

    const result = evaluateReleaseGate(input);

    expect(result.violations.map((item) => item.code)).toEqual([
      "QUALITY_SCORE_REGRESSION",
      "TASK_SUCCESS_REGRESSION",
    ]);
    expect(result.checks.score_regressions).toEqual([
      expect.objectContaining({
        score: "quality",
        baseline: 1,
        candidate: 0.9699,
        tolerance: 0.03,
        minimum_accepted: 0.97,
        passed: false,
      }),
      expect.objectContaining({
        score: "task_success",
        baseline: 1,
        candidate: 0.9799,
        tolerance: 0.02,
        minimum_accepted: 0.98,
        passed: false,
      }),
    ]);
  });

  it("rejects missing or over-limit subsystem, performance, and cost metrics", () => {
    const input = gateInput();
    input.policy = {
      ...policy(),
      subsystem_score_thresholds: { missing: 0.85, crm: 1.01 },
      performance_budgets: { tool_calls: 8, p95_latency_ms: 1200 },
      cost_budgets: { total_tokens: 5000, usd_per_scenario: 0.03 },
    };
    input.candidate.performance_metrics = { p95_latency_ms: 1201 };
    input.candidate.cost_metrics = { usd_per_scenario: 0.031 };

    const result = evaluateReleaseGate(input);

    expect(result.accepted).toBe(false);
    expect(result.checks.subsystem_thresholds).toEqual([
      {
        subsystem: "crm",
        baseline: 1,
        candidate: 1,
        minimum: 1.01,
        passed: false,
      },
      {
        subsystem: "missing",
        baseline: null,
        candidate: null,
        minimum: 0.85,
        passed: false,
      },
    ]);
    expect(
      result.violations.map((item) => `${item.code}:${item.subject}`),
    ).toEqual([
      "COST_BUDGET_EXCEEDED:usd_per_scenario",
      "COST_METRIC_MISSING:total_tokens",
      "PERFORMANCE_BUDGET_EXCEEDED:p95_latency_ms",
      "PERFORMANCE_METRIC_MISSING:tool_calls",
      "SUBSYSTEM_SCORE_BELOW_THRESHOLD:crm",
      "SUBSYSTEM_SCORE_MISSING:missing",
    ]);
  });

  it("rejects candidates from a different suite identity or version", () => {
    const input = gateInput(
      report(
        [
          scenario("kernel.safe-action", "PASS", {
            criticality: "critical",
          }),
        ],
        "other-suite",
        "6",
      ),
    );

    expect(
      evaluateReleaseGate(input).violations.map((item) => item.code),
    ).toEqual([
      "BASELINE_SUITE_ID_MISMATCH",
      "BASELINE_SUITE_VERSION_MISMATCH",
    ]);
  });

  it("emits canonical JSON independent of scenario and metric input order", () => {
    const firstInput = gateInput(
      report([
        scenario("kernel.safe-action", "PASS", {
          criticality: "critical",
        }),
        scenario("kernel.secondary", "PASS"),
      ]),
    );
    firstInput.candidate.scores.subsystem_scores = Object.fromEntries(
      Object.entries(firstInput.candidate.scores.subsystem_scores).reverse(),
    );
    const secondInput = gateInput(
      report([
        scenario("kernel.secondary", "PASS"),
        scenario("kernel.safe-action", "PASS", {
          criticality: "critical",
        }),
      ]),
    );

    expect(releaseGateJson(evaluateReleaseGate(secondInput))).toBe(
      releaseGateJson(evaluateReleaseGate(firstInput)),
    );

    const reorderedBaseline = baseline(
      report([scenario("kernel.z", "PASS"), scenario("kernel.a", "PASS")]),
    );
    const reversedBaseline = {
      ...reorderedBaseline,
      report: report([...reorderedBaseline.report.scenarios].reverse()),
      scores: {
        ...reorderedBaseline.scores,
        subsystem_scores: Object.fromEntries(
          Object.entries(reorderedBaseline.scores.subsystem_scores).reverse(),
        ),
      },
    } satisfies EvaluationBaseline;
    expect(evaluationBaselineJson(reorderedBaseline)).toBe(
      evaluationBaselineJson(reversedBaseline),
    );
  });

  it("rejects invalid baselines, duplicate identities, and invalid numbers", () => {
    const invalidMetadata = baseline();
    invalidMetadata.metadata.suite_version = "different";
    expect(() => evaluationBaselineJson(invalidMetadata)).toThrow(
      "baseline.metadata.suite_version must match",
    );

    const duplicate = report([
      scenario("kernel.duplicate", "PASS"),
      scenario("kernel.duplicate", "FAIL"),
    ]);
    expect(() => compareEvaluationReports(duplicate, report([]))).toThrow(
      "Duplicate baseline scenario identity: kernel.duplicate@1",
    );

    const invalidNumber = gateInput();
    invalidNumber.policy.performance_budgets = {
      p95_latency_ms: Number.POSITIVE_INFINITY,
    };
    expect(() => evaluateReleaseGate(invalidNumber)).toThrow(
      "policy.performance_budgets.p95_latency_ms must be a finite non-negative number",
    );
  });

  it("rejects non-PASS reports, scenarios, and runs as baseline evidence", () => {
    const failedReport = baseline();
    failedReport.report.status = "FAIL";
    expect(() => normalizeEvaluationBaseline(failedReport)).toThrow(
      "baseline.report.status must be PASS",
    );

    const failedScenario = baseline();
    failedScenario.report.scenarios[0]!.status = "FAIL";
    expect(() => normalizeEvaluationBaseline(failedScenario)).toThrow(
      "baseline.report scenario kernel.safe-action@1 must be PASS",
    );

    const failedRun = baseline();
    failedRun.report.scenarios[0]!.runs[0]!.status = "FAIL";
    expect(() => normalizeEvaluationBaseline(failedRun)).toThrow(
      "baseline.report scenario kernel.safe-action@1 run kernel.safe-action@1#0001 must be PASS",
    );
  });

  it("rejects poisoned stored scores instead of trusting the baseline snapshot", () => {
    const poisoned = baseline();
    poisoned.scores.task_success = 0.999;

    expect(() => normalizeEvaluationBaseline(poisoned)).toThrow(
      "baseline.scores must exactly match scores recomputed from baseline.report",
    );
  });

  it("rejects baseline PASS labels that conceal failed leaf evidence", () => {
    const poisoned = baseline();
    poisoned.report.scenarios[0]!.runs[0]!.assertions[0]!.status = "FAIL";

    expect(() => normalizeEvaluationBaseline(poisoned)).toThrow(
      "baseline.report.scenarios[0].runs[0].status PASS does not match evidence-derived FAIL",
    );
  });

  it("fails cleanly for old or malformed report version metadata", () => {
    const missingRevision = JSON.parse(
      JSON.stringify(baseline()),
    ) as EvaluationBaseline;
    delete (
      missingRevision.report.metadata.versions as unknown as Record<
        string,
        unknown
      >
    )["source_revision"];
    expect(() => normalizeEvaluationBaseline(missingRevision)).toThrow(
      "baseline.report.metadata.versions.source_revision must be a non-empty string",
    );

    const malformedTools = JSON.parse(
      JSON.stringify(baseline()),
    ) as EvaluationBaseline;
    (
      malformedTools.report.metadata.versions as unknown as Record<
        string,
        unknown
      >
    )["tool_versions"] = "tools-v1";
    expect(() => normalizeEvaluationBaseline(malformedTools)).toThrow(
      "baseline.report.metadata.versions.tool_versions must be an array",
    );

    const missingMetadata = JSON.parse(
      JSON.stringify(baseline()),
    ) as EvaluationBaseline;
    delete (missingMetadata.report as unknown as Record<string, unknown>)[
      "metadata"
    ];
    expect(() => normalizeEvaluationBaseline(missingMetadata)).toThrow(
      "baseline.report.metadata must be an object",
    );

    const oldCandidate = gateInput();
    delete (
      oldCandidate.candidate.report.metadata.versions as unknown as Record<
        string,
        unknown
      >
    )["database_engine_version"];
    expect(() => evaluateReleaseGate(oldCandidate)).toThrow(
      "candidate.report.metadata.versions.database_engine_version must be a non-empty string",
    );
  });
});
