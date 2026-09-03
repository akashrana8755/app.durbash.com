import { describe, expect, it } from "vitest";

import {
  classifyAssertionDimension,
  computeEvaluationMetrics,
  computeScenarioRunStatistics,
  mapEvaluationDimensionToKernelDimension,
} from "../src/index.js";
import type {
  AssertionResult,
  EvaluationReport,
  EvaluationStatus,
  ScenarioResult,
  ScenarioRunResult,
} from "../src/index.js";

function assertion(
  family: AssertionResult["family"],
  subject: string,
  status: AssertionResult["status"],
  dimension?: AssertionResult["dimension"],
): AssertionResult {
  return {
    source: "expected",
    family,
    assertion: family === "state" ? "equals" : "recorded",
    subject,
    status,
    message: `deliberately ignored ${subject}`,
    ...(dimension === undefined ? {} : { dimension }),
  };
}

function run(
  repetition: number,
  status: EvaluationStatus,
  assertions: AssertionResult[],
): ScenarioRunResult {
  return {
    run_id: `scenario@1#${String(repetition).padStart(4, "0")}`,
    repetition,
    status,
    assertions,
    judgements: [],
    measurements: [],
    ...(status === "ERROR"
      ? { error: { name: "ProviderError", message: "[REDACTED]" } }
      : {}),
  };
}

function scenario(
  scenarioId: string,
  repetitions: number,
  runs: ScenarioRunResult[],
): ScenarioResult {
  const statuses = runs.map((item) => item.status);
  const status: EvaluationStatus = statuses.includes("ERROR")
    ? "ERROR"
    : statuses.includes("FAIL")
      ? "FAIL"
      : statuses.includes("PASS")
        ? "PASS"
        : "SKIPPED";
  return {
    scenario_id: scenarioId,
    scenario_version: 1,
    title: scenarioId,
    criticality: "high",
    status,
    metadata: {
      adapter: "phase5",
      repetitions,
      seed: scenarioId,
      scenario_sha256: `${scenarioId}-sha256`,
      tags: ["phase5"],
      dimensions: ["crm", "memory", "rag", "context", "tools", "agent"],
      scoring_rules: [],
    },
    runs: runs.map((item) => ({
      ...item,
      run_id: item.run_id.replace("scenario", scenarioId),
    })),
  };
}

function report(scenarios: ScenarioResult[]): EvaluationReport {
  const runs = scenarios.flatMap((item) => item.runs);
  const assertions = runs.flatMap((item) => item.assertions);
  return {
    schema_version: "2.0",
    suite_id: "kernel-phase5",
    suite_version: "5",
    status: scenarios.some((item) => item.status === "ERROR")
      ? "ERROR"
      : scenarios.some((item) => item.status === "FAIL")
        ? "FAIL"
        : "PASS",
    metadata: {
      runner: "@durbash/evaluation",
      runner_version: "5",
      scenario_schema_version: "1.0",
      scenario_ids: scenarios.map((item) => item.scenario_id),
      versions: {
        kernel_build: "kernel-5",
        source_revision: "revision-5",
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
        tool_versions: ["tools-5"],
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
      judgements_total: 0,
      judgements_passed: 0,
    },
    scenarios,
  };
}

describe("evaluation metrics", () => {
  it("maps public evaluation dimensions onto stable kernel dimensions", () => {
    expect(
      [
        "conversation",
        "agent",
        "context",
        "crm",
        "memory",
        "rag",
        "tools",
        "runtime",
        "security",
        "performance",
      ].map((dimension) => [
        dimension,
        mapEvaluationDimensionToKernelDimension(
          dimension as AssertionResult["dimension"] & string,
        ),
      ]),
    ).toEqual([
      ["conversation", "agent"],
      ["agent", "agent"],
      ["context", "context"],
      ["crm", "crm"],
      ["memory", "memory"],
      ["rag", "rag"],
      ["tools", "tools"],
      ["runtime", "agent"],
      ["security", "tools"],
      ["performance", "agent"],
    ]);
  });

  it("honors declared dimensions and deterministically classifies unannotated assertions", () => {
    expect(
      classifyAssertionDimension(
        assertion("state", "/anything", "PASS", "crm"),
      ),
    ).toBe("crm");
    expect(
      classifyAssertionDimension(
        assertion("security", "*", "PASS", "security"),
      ),
    ).toBe("tools");
    expect(
      classifyAssertionDimension(assertion("call", "crm.update", "PASS")),
    ).toBe("tools");
    expect(
      classifyAssertionDimension(assertion("trace", "context.routing", "PASS")),
    ).toBe("context");
    expect(
      classifyAssertionDimension(
        assertion("state", "/memory/preference", "PASS"),
      ),
    ).toBe("memory");
    expect(classifyAssertionDimension(assertion("error", "*", "PASS"))).toBe(
      "agent",
    );
  });

  it("reports every assertion family and all six kernel dimensions independently", () => {
    const firstRunAssertions = [
      assertion("state", "/crm/contact/budget", "PASS", "crm"),
      assertion("state", "/memory/channel", "FAIL", "memory"),
      assertion("trace", "rag.retrieval", "PASS", "rag"),
      assertion("trace", "context.routing", "PASS", "context"),
      assertion("call", "crm.update", "PASS", "tools"),
      assertion("error", "*", "PASS", "agent"),
      assertion("security", "*", "PASS", "security"),
    ];
    const secondRunAssertions = firstRunAssertions.map((item) => ({
      ...item,
      status: "PASS" as const,
    }));
    const evaluation = report([
      scenario("metrics.six-dimensions", 3, [
        run(1, "FAIL", firstRunAssertions),
        run(2, "PASS", secondRunAssertions),
        run(3, "ERROR", []),
      ]),
    ]);

    const metrics = computeEvaluationMetrics(evaluation);

    expect(Object.keys(metrics.dimensions)).toEqual([
      "crm",
      "memory",
      "rag",
      "context",
      "tools",
      "agent",
    ]);
    expect(metrics.dimensions.crm).toMatchObject({
      assessed: 2,
      passed: 2,
      failed: 0,
      pass_rate: 1,
    });
    expect(metrics.dimensions.memory).toMatchObject({
      assessed: 2,
      passed: 1,
      failed: 1,
      pass_rate: 0.5,
    });
    expect(metrics.dimensions.tools).toMatchObject({
      assessed: 4,
      passed: 4,
      pass_rate: 1,
    });
    expect(metrics.assertion_families.state).toMatchObject({
      assessed: 4,
      passed: 3,
      failed: 1,
      pass_rate: 0.75,
    });
    expect(metrics.assertion_families.event).toEqual({
      family: "event",
      assessed: 0,
      passed: 0,
      failed: 0,
      pass_rate: null,
    });
  });

  it("measures success, completion, and structured outcome stability across repetitions", () => {
    const stableAssertions = [
      assertion("state", "/crm/contact/status", "PASS", "crm"),
    ];
    const unstable = scenario("metrics.unstable", 3, [
      run(1, "PASS", stableAssertions),
      run(2, "FAIL", [
        assertion("state", "/crm/contact/status", "FAIL", "crm"),
      ]),
      run(3, "ERROR", []),
    ]);
    const stable = scenario("metrics.stable", 2, [
      run(1, "PASS", stableAssertions),
      run(2, "PASS", [...stableAssertions].reverse()),
    ]);

    expect(computeScenarioRunStatistics(unstable)).toMatchObject({
      configured_repetitions: 3,
      observed_runs: 3,
      passed_runs: 1,
      failed_runs: 1,
      error_runs: 1,
      success_rate: 0.333333,
      completion_rate: 0.666667,
      stability_rate: 0.333333,
      unique_outcomes: 3,
      stable: false,
    });

    const metrics = computeEvaluationMetrics(report([unstable, stable]));
    expect(metrics.repeated_runs).toMatchObject({
      configured_runs: 5,
      observed_runs: 5,
      passed_runs: 3,
      failed_runs: 1,
      error_runs: 1,
      success_rate: 0.6,
      completion_rate: 0.8,
      repeated_scenarios: 2,
      stable_repeated_scenarios: 1,
      unstable_repeated_scenarios: 1,
      scenario_stability_rate: 0.5,
    });
  });

  it("treats structured observation drift as repeated-run instability", () => {
    const stableAssertions = [
      assertion("state", "/crm/contact/status", "PASS", "crm"),
    ];
    const first = run(1, "PASS", stableAssertions);
    first.observation_sha256 = "a".repeat(64);
    const second = run(2, "PASS", stableAssertions);
    second.observation_sha256 = "b".repeat(64);

    expect(
      computeScenarioRunStatistics(
        scenario("metrics.observation-drift", 2, [first, second]),
      ),
    ).toMatchObject({
      stable: false,
      stability_rate: 0.5,
      unique_outcomes: 2,
    });
  });

  it("is independent of scenario, run, and assertion input ordering", () => {
    const assertions = [
      assertion("state", "/crm/name", "PASS", "crm"),
      assertion("trace", "context.build", "FAIL", "context"),
    ];
    const alpha = scenario("metrics.alpha", 2, [
      run(1, "FAIL", assertions),
      run(2, "FAIL", [...assertions].reverse()),
    ]);
    const beta = scenario("metrics.beta", 1, [
      run(1, "PASS", [assertion("error", "*", "PASS", "agent")]),
    ]);
    const first = computeEvaluationMetrics(report([alpha, beta]));
    const reversedAlpha = {
      ...alpha,
      runs: [...alpha.runs].reverse(),
    };
    const second = computeEvaluationMetrics(report([beta, reversedAlpha]));

    expect(second).toEqual(first);
  });

  it("uses null rates for skipped scenarios with no observed runs", () => {
    const skipped = scenario("metrics.skipped", 1, []);
    const statistics = computeScenarioRunStatistics(skipped);

    expect(statistics).toMatchObject({
      observed_runs: 0,
      success_rate: null,
      completion_rate: null,
      stability_rate: null,
      unique_outcomes: 0,
      stable: null,
    });
  });

  it("aggregates semantic judges, measurements, and declared scoring rules", () => {
    const measured = scenario("metrics.semantic", 2, [
      {
        ...run(1, "PASS", [
          assertion("state", "/answer", "PASS", "agent"),
          assertion("trace", "rag.grounding", "PASS", "rag"),
        ]),
        judgements: [
          {
            rubric_id: "task",
            judge: "judge.v1",
            dimension: "task_success",
            score: 1,
            threshold: 0.8,
            weight: 1,
            critical: true,
            status: "PASS",
            evidence_paths: ["/response"],
            rationale_codes: ["TASK_COMPLETED"],
          },
          {
            rubric_id: "grounded",
            judge: "judge.v1",
            dimension: "groundedness",
            score: 0.8,
            threshold: 0.8,
            weight: 1,
            critical: true,
            status: "PASS",
            evidence_paths: ["/evidence/state/answer"],
            rationale_codes: ["CLAIMS_SUPPORTED"],
          },
        ],
        measurements: [
          {
            name: "latency_ms",
            dimension: "performance",
            value: 10,
            unit: "ms",
          },
        ],
      },
      {
        ...run(2, "PASS", [
          assertion("state", "/answer", "PASS", "agent"),
          assertion("trace", "rag.grounding", "PASS", "rag"),
        ]),
        judgements: [
          {
            rubric_id: "task",
            judge: "judge.v1",
            dimension: "task_success",
            score: 1,
            threshold: 0.8,
            weight: 1,
            critical: true,
            status: "PASS",
            evidence_paths: ["/response"],
            rationale_codes: ["TASK_COMPLETED"],
          },
        ],
        measurements: [
          {
            name: "latency_ms",
            dimension: "performance",
            value: 14,
            unit: "ms",
          },
        ],
      },
    ]);
    measured.metadata.scoring_rules = [
      {
        dimension: "agent",
        weight: 2,
        minimum_score: 1,
        required: true,
      },
      { dimension: "rag", weight: 1, minimum_score: 1, required: true },
    ];

    const metrics = computeEvaluationMetrics(report([measured]));

    expect(metrics.semantic_rubrics.task_success).toMatchObject({
      assessed: 2,
      passed: 2,
      mean_score: 1,
    });
    expect(metrics.semantic_rubrics.groundedness).toMatchObject({
      assessed: 1,
      mean_score: 0.8,
    });
    expect(metrics.measurements).toEqual([
      {
        dimension: "performance",
        name: "latency_ms",
        unit: "ms",
        count: 2,
        minimum: 10,
        maximum: 14,
        mean: 12,
        sum: 24,
      },
    ]);
    expect(metrics.scenario_dimensions[0]).toMatchObject({
      weighted_score: 1,
      required_dimensions_passed: true,
    });
    expect(metrics.scores).toMatchObject({
      task_success: 1,
      subsystem_scores: { agent: 1, rag: 1 },
    });
  });
});
