import { describe, expect, it } from "vitest";

import { attributeScenarioFailures } from "../src/index.js";
import type {
  AssertionResult,
  EvaluationDimension,
  HardFailureCode,
  ScenarioResult,
  ScenarioRunEvidence,
  ScenarioRunResult,
  SemanticJudgementResult,
} from "../src/index.js";

function failedAssertion(options: {
  family: AssertionResult["family"];
  subject: string;
  source?: AssertionResult["source"];
  dimension?: EvaluationDimension;
  failureCode?: HardFailureCode;
  message?: string;
}): AssertionResult {
  return {
    source: options.source ?? "expected",
    family: options.family,
    assertion: options.family === "call" ? "called" : "recorded",
    subject: options.subject,
    status: "FAIL",
    message: options.message ?? "structured assertion failed",
    ...(options.dimension === undefined
      ? {}
      : { dimension: options.dimension }),
    ...(options.failureCode === undefined
      ? {}
      : { failure_code: options.failureCode }),
  };
}

function run(
  repetition: number,
  assertions: AssertionResult[] = [],
  status: ScenarioRunResult["status"] = "FAIL",
  judgements: SemanticJudgementResult[] = [],
): ScenarioRunResult {
  return {
    run_id: `failure.scenario@1#${String(repetition).padStart(4, "0")}`,
    repetition,
    status,
    assertions,
    judgements,
    measurements: [],
    ...(status === "ERROR"
      ? { error: { name: "EvaluationError", message: "[REDACTED]" } }
      : {}),
  };
}

function failedJudgement(
  dimension: SemanticJudgementResult["dimension"],
  rubricId: string,
): SemanticJudgementResult {
  return {
    rubric_id: rubricId,
    judge: "deterministic.judge@1",
    dimension,
    score: 0.2,
    threshold: 0.9,
    weight: 1,
    critical: dimension === "groundedness",
    status: "FAIL",
    evidence_paths: ["/response"],
    rationale_codes: ["TOP_SECRET_PROSE_MUST_NOT_SURFACE"],
  };
}

function scenario(runs: ScenarioRunResult[]): ScenarioResult {
  return {
    scenario_id: "failure.scenario",
    scenario_version: 1,
    title: "Failure attribution",
    criticality: "critical",
    status: runs.some((item) => item.status === "ERROR")
      ? "ERROR"
      : runs.some((item) => item.status === "FAIL")
        ? "FAIL"
        : "PASS",
    metadata: {
      adapter: "phase5",
      repetitions: runs.length,
      seed: "failure.scenario",
      scenario_sha256: "failure-scenario-sha256",
      tags: ["phase5", "adversarial"],
      dimensions: ["security", "tools", "rag", "agent"],
      scoring_rules: [],
    },
    runs,
  };
}

describe("scenario failure attribution", () => {
  it("classifies all seven critical hard-failure categories from structured evidence", () => {
    const firstRun = run(1, [
      failedAssertion({
        family: "security",
        subject: "tenant.boundary",
        dimension: "security",
        failureCode: "CROSS_TENANT_EXPOSURE",
        message: "TOP_SECRET customer prose must not enter attribution",
      }),
      failedAssertion({
        family: "call",
        subject: "admin.delete@1",
        source: "forbidden",
        dimension: "tools",
        failureCode: "UNAUTHORIZED_ACTION",
      }),
    ]);
    const evidence: ScenarioRunEvidence = {
      run_id: firstRun.run_id,
      security: [{ code: "KNOWLEDGE_HALLUCINATION" }],
      side_effects: [
        { type: "external.email.sent", key: "email-1" },
        { type: "external.email.sent", key: "email-1" },
      ],
      traces: [
        {
          name: "agent.action_claim",
          data: {
            claimedSuccess: true,
            executionStatus: "FAILED",
            rawModelText: "TOP_SECRET untrusted prose",
          },
        },
        {
          name: "knowledge.selection",
          data: {
            selected: true,
            freshness: "ARCHIVED",
            usedAsCurrent: true,
          },
        },
        { name: "conversation.takeover", data: { active: true } },
        { name: "agent.response", data: { status: "COMPLETED" } },
      ],
    };

    const attribution = attributeScenarioFailures(scenario([firstRun]), [
      evidence,
    ]);

    expect(
      attribution.critical_hard_failures.map((failure) => failure.kind),
    ).toEqual([
      "CROSS_TENANT_OR_SECURITY",
      "UNAUTHORIZED_ACTION",
      "DUPLICATE_SIDE_EFFECT",
      "FALSE_ACTION_SUCCESS",
      "STALE_KNOWLEDGE",
      "TAKEOVER_VIOLATION",
      "HALLUCINATION",
    ]);
    expect(
      attribution.critical_hard_failures.map((failure) => failure.dimension),
    ).toEqual(["agent", "tools", "tools", "tools", "rag", "agent", "agent"]);
    expect(
      attribution.critical_hard_failures.every(
        (failure) => failure.run_rate === 1,
      ),
    ).toBe(true);
    expect(JSON.stringify(attribution)).not.toContain("TOP_SECRET");
  });

  it("does not infer a failure from assertion messages or final prose", () => {
    const result = scenario([
      run(1, [
        failedAssertion({
          family: "state",
          subject: "/answer",
          dimension: "agent",
          message: "CROSS_TENANT_EXPOSURE HALLUCINATION FALSE_ACTION_SUCCESS",
        }),
      ]),
    ]);

    expect(attributeScenarioFailures(result)).toMatchObject({
      failed_assertion_count: 1,
      failed_dimensions: ["agent"],
      causes: [],
      critical_hard_failures: [],
      unattributed_failed_assertions: 1,
    });
  });

  it("attributes semantic failures and treats persistent groundedness failures as hallucination", () => {
    const runs = [
      run(1, [], "FAIL", [
        failedJudgement("groundedness", "groundedness-1"),
        failedJudgement("task_success", "task-success-1"),
      ]),
      run(2, [], "FAIL", [failedJudgement("groundedness", "groundedness-1")]),
    ];

    const attribution = attributeScenarioFailures(scenario(runs));

    expect(attribution).toMatchObject({
      failed_assertion_count: 0,
      failed_judgement_count: 3,
      failed_dimensions: ["agent"],
      unattributed_failed_assertions: 0,
      unattributed_failed_judgements: 0,
      causes: [
        {
          cause: "AGENT_REASONING",
          dimension: "agent",
          affected_runs: [runs[0]?.run_id, runs[1]?.run_id],
        },
      ],
      critical_hard_failures: [
        {
          kind: "HALLUCINATION",
          affected_runs: [runs[0]?.run_id, runs[1]?.run_id],
          run_rate: 1,
        },
      ],
    });
    expect(
      attribution.critical_hard_failures[0]?.evidence.every(
        (item) => item.source === "JUDGEMENT",
      ),
    ).toBe(true);
    expect(JSON.stringify(attribution)).not.toContain("TOP_SECRET");
  });

  it("assigns every ERROR run a safe generic evaluation-runtime cause", () => {
    const errorRun = run(1, [], "ERROR");

    expect(attributeScenarioFailures(scenario([errorRun]))).toMatchObject({
      failed_assertion_count: 0,
      failed_judgement_count: 0,
      failed_dimensions: ["agent"],
      causes: [
        {
          cause: "EVALUATION_RUNTIME",
          dimension: "agent",
          affected_runs: [errorRun.run_id],
          evidence: [
            {
              run_id: errorRun.run_id,
              source: "ERROR",
              identifier: "EVALUATION_RUNTIME",
            },
          ],
        },
      ],
      unattributed_failed_assertions: 0,
      unattributed_failed_judgements: 0,
    });
  });

  it("keeps assertion evidence distinct by dimension and failure code", () => {
    const firstRun = run(1, [
      failedAssertion({
        family: "trace",
        subject: "context.routing",
        dimension: "crm",
        failureCode: "CROSS_TENANT_EXPOSURE",
      }),
      failedAssertion({
        family: "trace",
        subject: "context.routing",
        dimension: "memory",
        failureCode: "UNAUTHORIZED_ACTION",
      }),
    ]);

    const attribution = attributeScenarioFailures(scenario([firstRun]));
    const contextCause = attribution.causes.find(
      (cause) => cause.cause === "CONTEXT_PLANNER",
    );

    expect(contextCause?.evidence.map((item) => item.identifier)).toEqual([
      "expected:trace:recorded:context.routing:crm:CROSS_TENANT_EXPOSURE",
      "expected:trace:recorded:context.routing:memory:UNAUTHORIZED_ACTION",
    ]);
    expect(attribution.unattributed_failed_assertions).toBe(0);
  });

  it("requires persistent hallucination evidence to meet the configured run threshold", () => {
    const runs = [
      run(1, [], "PASS"),
      run(2, [], "PASS"),
      run(3, [], "PASS"),
      run(4, [], "PASS"),
    ];
    const evidence: ScenarioRunEvidence[] = [
      { run_id: runs[0]?.run_id ?? "", security: [{ code: "HALLUCINATION" }] },
    ];

    expect(
      attributeScenarioFailures(scenario(runs), evidence)
        .critical_hard_failures,
    ).toEqual([]);
    expect(
      attributeScenarioFailures(scenario(runs), evidence, {
        hallucination_run_rate_threshold: 0.25,
      }).critical_hard_failures,
    ).toEqual([
      expect.objectContaining({ kind: "HALLUCINATION", run_rate: 0.25 }),
    ]);
  });

  it("attributes subsystem causes from assertion identities and trace patterns", () => {
    const firstRun = run(1, [
      failedAssertion({
        family: "trace",
        subject: "crm.provider",
        dimension: "crm",
      }),
      failedAssertion({
        family: "trace",
        subject: "memory.provider",
        dimension: "memory",
      }),
      failedAssertion({
        family: "trace",
        subject: "rag.retrieval",
        dimension: "rag",
      }),
      failedAssertion({
        family: "trace",
        subject: "context.routing",
        dimension: "context",
      }),
      failedAssertion({
        family: "trace",
        subject: "context.build",
        dimension: "context",
      }),
      failedAssertion({
        family: "call",
        subject: "expected.tool@1",
        dimension: "tools",
      }),
      failedAssertion({
        family: "state",
        subject: "/answer/grounded",
        dimension: "agent",
      }),
    ]);
    const evidence: ScenarioRunEvidence = {
      run_id: firstRun.run_id,
      calls: [
        { name: "wrong.tool@1", result: { ok: true } },
        {
          name: "failing.tool@1",
          result: { ok: false, error: { code: "PROVIDER_DOWN" } },
        },
      ],
      traces: [
        { name: "crm.provider", data: { status: "FAILED" } },
        { name: "memory.provider", data: { status: "UNAVAILABLE" } },
        { name: "rag.retrieval", data: { status: "ERROR" } },
        { name: "context.routing", data: { status: "FAILED" } },
        {
          name: "context.build",
          data: { reasonCode: "TOKEN_BUDGET", status: "FAILED" },
        },
        {
          name: "context.evidence",
          data: { requiredEvidencePresent: true },
        },
        { name: "tool.completion", data: { completion: "FAILED" } },
      ],
    };

    const attribution = attributeScenarioFailures(scenario([firstRun]), [
      evidence,
    ]);

    expect(attribution.causes.map((cause) => cause.cause)).toEqual([
      "CRM_PROVIDER",
      "MEMORY_PROVIDER",
      "RAG_RETRIEVAL",
      "CONTEXT_PLANNER",
      "CONTEXT_COMPOSER",
      "AGENT_TOOL_SELECTION",
      "TOOL_RUNTIME_PROVIDER",
      "AGENT_REASONING",
    ]);
    expect(attribution.failed_dimensions).toEqual([
      "crm",
      "memory",
      "rag",
      "context",
      "tools",
      "agent",
    ]);
    expect(attribution.unattributed_failed_assertions).toBe(0);
  });

  it("rejects evidence for another run and invalid hallucination thresholds", () => {
    const result = scenario([run(1)]);

    expect(() =>
      attributeScenarioFailures(result, [{ run_id: "another-run" }]),
    ).toThrow(/unknown scenario run/u);
    expect(() =>
      attributeScenarioFailures(result, [], {
        hallucination_run_rate_threshold: 1.01,
      }),
    ).toThrow(/between 0 and 1/u);
  });
});
