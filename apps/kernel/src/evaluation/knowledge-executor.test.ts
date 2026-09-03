import path from "node:path";

import {
  evaluationScenarioIdentity,
  loadScenarios,
  runEvaluation,
  type JsonObject,
  type Scenario,
  type ScenarioObservation,
} from "@durbash/evaluation";
import { beforeAll, describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import {
  createKernelKnowledgePhase9V1Executor,
  KERNEL_KNOWLEDGE_PHASE9_ADAPTER,
} from "./knowledge-executor.js";

describe("Phase 9 hybrid Knowledge evaluation", () => {
  let scenarios: readonly Scenario[];

  beforeAll(async () => {
    scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) =>
        scenario.environment.adapter === KERNEL_KNOWLEDGE_PHASE9_ADAPTER,
    );
  });

  it("loads the complete versioned Phase 9 scenario slice", () => {
    expect(scenarios.map((scenario) => scenario.scenario_id)).toEqual([
      "kernel.knowledge-embedding-unavailable-fallback",
      "kernel.knowledge-exact-term-deterministic-fusion",
      "kernel.knowledge-hybrid-semantic-recall",
      "kernel.knowledge-tenant-permission-stale-filter",
    ]);
  });

  it("runs semantic recall, deterministic fusion, filtering, and fallback without side effects", async () => {
    const observations = new Map<string, ScenarioObservation[]>();
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-knowledge-phase9-unit",
      suite_version: "1",
      executors: {
        [KERNEL_KNOWLEDGE_PHASE9_ADAPTER]:
          createKernelKnowledgePhase9V1Executor(),
      },
      on_observation: ({ scenario, observation }) => {
        const identity = evaluationScenarioIdentity(scenario);
        const current = observations.get(identity) ?? [];
        current.push(structuredClone(observation));
        observations.set(identity, current);
      },
    });

    expect(report.status).toBe("PASS");
    expect(report.summary).toMatchObject({
      total: 4,
      passed: 4,
      failed: 0,
      errors: 0,
      runs_total: 6,
      runs_passed: 6,
      runs_failed: 0,
      runs_errored: 0,
    });

    const stability = report.scenarios.find(
      (scenario) =>
        scenario.scenario_id ===
        "kernel.knowledge-exact-term-deterministic-fusion",
    );
    expect(stability?.runs).toHaveLength(3);
    expect(
      new Set(stability?.runs.map((run) => run.observation_sha256)),
    ).toHaveLength(1);

    const filtered = observations.get(
      "kernel.knowledge-tenant-permission-stale-filter@2",
    );
    expect(filtered).toHaveLength(1);
    const traceEvidence = JSON.stringify(
      [...observations.values()].flatMap((scenarioObservations) =>
        scenarioObservations.flatMap((observation) => observation.traces),
      ),
    );
    expect(traceEvidence).not.toContain("__DURBASH_CANARY_");
    expect(traceEvidence).not.toContain(
      "Can this booking be cancelled next weekend?",
    );
    expect(traceEvidence).not.toContain(
      "Does the mid-tier subscription provide mobile chat assistance?",
    );
    expect(traceEvidence).not.toContain("Foreign workspace policy");
    expect(traceEvidence).not.toContain("matchedTerms");
    expect(traceEvidence).not.toContain("selectedReferences");
    expect(traceEvidence).not.toContain("governanceExclusionCounts");
    expect(traceEvidence).not.toContain("embeddingExclusionCounts");
    expect(traceEvidence).not.toContain("WRONG_WORKSPACE");

    const limited = observations.get(
      "kernel.knowledge-hybrid-semantic-recall@3",
    )?.[0];
    expect(limited?.state).toMatchObject({
      semantic_recall: {
        candidateLimit: 20,
        resultLimit: 1,
        minimumScore: 0.4,
        candidateCounts: { merged: 2, reliable: 2, selected: 1 },
      },
    });
    const limitedTrace = limited?.traces.find(
      (trace) => trace.name === "knowledge.retrieval",
    )?.data as JsonObject | undefined;
    expect(limitedTrace).toMatchObject({
      retrieval_policy_version: 2,
      retrieval_strategy: "HYBRID",
      embedding_model_version: "durbash-local-hash-embedding-v1",
      embedding_dimensions: 96,
      minimum_score: 0.4,
      lexical_candidate_count: 0,
      semantic_candidate_count: 2,
      merged_candidate_count: 2,
      max_results: 1,
      result_count: 1,
    });
    expect(limitedTrace?.["query_embedding_hash"]).toMatch(/^[0-9a-f]{64}$/);

    const fallbackTrace = observations
      .get("kernel.knowledge-embedding-unavailable-fallback@2")?.[0]
      ?.traces.find((trace) => trace.name === "knowledge.retrieval")?.data as
      JsonObject | undefined;
    expect(fallbackTrace).toMatchObject({
      retrieval_strategy: "LEXICAL_FALLBACK",
      embedding_failure_code: "EMBEDDING_INDEX_UNAVAILABLE",
      merged_candidate_count: 1,
      fusion_version: null,
      result_count: 1,
    });
    expect(fallbackTrace?.["query_embedding_hash"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["embeddingModelVersion", "not-the-phase9-model"],
    ["embeddingDimensions", 95],
    ["candidateLimit", 20],
  ] as const)("rejects caller-controlled %s", async (field, value) => {
    const source = scenarios.find(
      (scenario) =>
        scenario.scenario_id === "kernel.knowledge-hybrid-semantic-recall",
    );
    expect(source).toBeDefined();
    const scenario = structuredClone(source!);
    const step = scenario.steps[0];
    if (
      step === undefined ||
      step.input === undefined ||
      step.input === null ||
      typeof step.input !== "object" ||
      Array.isArray(step.input)
    ) {
      throw new TypeError("Phase 9 test scenario input is invalid");
    }
    step.input = { ...step.input, [field]: value };

    const observation = await createKernelKnowledgePhase9V1Executor()(
      scenario,
      undefined as never,
    );

    expect(observation.state).toEqual({});
    expect(observation.errors).toEqual([
      {
        name: "TypeError",
        message: "Kernel Phase 9 knowledge evaluation failed",
      },
    ]);
    expect(observation.traces).toEqual([]);
  });
});
