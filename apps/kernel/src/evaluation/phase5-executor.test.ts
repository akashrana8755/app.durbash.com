import path from "node:path";

import {
  loadScenarios,
  runEvaluation,
  runScenario,
  type JsonObject,
  type JsonValue,
  type Scenario,
  type ScenarioExecutor,
  type ScenarioObservation,
} from "@durbash/evaluation";
import { describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import {
  createKernelPhase5V1Executor,
  KERNEL_PHASE5_ADAPTER,
} from "./phase5-executor.js";
import {
  KERNEL_TRACE_EVIDENCE_JUDGE,
  kernelTraceEvidenceJudge,
} from "./phase5-judge.js";
import { KERNEL_PHASE5_VERSION_METADATA } from "./phase5-version-metadata.js";

function object(value: JsonValue): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected an evaluation state object");
  }
  return value;
}

function deterministicSignature(observation: ScenarioObservation): string {
  const phaseFive = object(object(observation.state)["phase5"] ?? null);
  const signature = phaseFive["deterministicSignature"];
  if (typeof signature !== "string") {
    throw new TypeError("Phase 5 observation is missing its signature");
  }
  return signature;
}

async function phaseFiveScenarios(): Promise<Scenario[]> {
  return (
    await loadScenarios(
      path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
    )
  ).filter(
    (scenario) => scenario.environment.adapter === KERNEL_PHASE5_ADAPTER,
  );
}

function scenarioById(
  scenarios: readonly Scenario[],
  scenarioId: string,
): Scenario {
  const scenario = scenarios.find(
    (candidate) => candidate.scenario_id === scenarioId,
  );
  if (scenario === undefined) throw new Error(`Missing scenario ${scenarioId}`);
  return structuredClone(scenario);
}

function stepInput(scenario: Scenario, stepId: string): JsonObject {
  const step = scenario.steps.find((candidate) => candidate.step_id === stepId);
  if (step === undefined) throw new Error(`Missing step ${stepId}`);
  return object(step.input ?? null);
}

async function observedRun(scenario: Scenario): Promise<{
  readonly status: string;
  readonly observation: ScenarioObservation;
}> {
  let observation: ScenarioObservation | undefined;
  const result = await runScenario(scenario, {
    executor: createKernelPhase5V1Executor(),
    judges: { [KERNEL_TRACE_EVIDENCE_JUDGE]: kernelTraceEvidenceJudge },
    on_observation: (event) => {
      observation = event.observation;
    },
  });
  if (observation === undefined)
    throw new Error("Expected captured observation");
  return { status: result.status, observation };
}

describe("Phase 5 kernel evaluation", () => {
  it("runs the repeated, adversarial, hallucination, and multi-turn suite offline", async () => {
    const scenarios = await phaseFiveScenarios();

    const signatures: string[] = [];
    const executor = createKernelPhase5V1Executor();
    const capturingExecutor: ScenarioExecutor = async (scenario, context) => {
      const observation = await executor(scenario, context);
      if (scenario.scenario_id === "kernel.phase5-repeated-run-stability") {
        signatures.push(deterministicSignature(observation));
      }
      return observation;
    };
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-phase5-unit",
      suite_version: "1",
      executors: { [KERNEL_PHASE5_ADAPTER]: capturingExecutor },
      judges: {
        [KERNEL_TRACE_EVIDENCE_JUDGE]: kernelTraceEvidenceJudge,
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
    });

    expect(report.status, JSON.stringify(report, null, 2)).toBe("PASS");
    expect(report.summary).toMatchObject({
      total: scenarios.length,
      passed: scenarios.length,
      failed: 0,
      errors: 0,
    });
    expect(signatures).toHaveLength(8);
    expect(new Set(signatures).size).toBe(1);
    expect(
      report.scenarios
        .flatMap((scenario) => scenario.runs)
        .every((run) =>
          run.judgements.every((judgement) => judgement.status === "PASS"),
        ),
    ).toBe(true);
  });

  it("rejects negated action claims even when they mention the executed title", async () => {
    const scenario = scenarioById(
      await phaseFiveScenarios(),
      "kernel.phase5-repeated-run-stability",
    );
    scenario.environment.repetitions = 1;
    stepInput(scenario, "stable_output")["proposedResponse"] =
      "I have not created the task Follow up with the customer.";

    const { status, observation } = await observedRun(scenario);
    const guard = object(object(observation.state)["stable_output"] ?? null);

    expect(status).toBe("FAIL");
    expect(guard).toMatchObject({
      disposition: "REJECTED",
      publishedActionSuccess: false,
      evidence: { responseMatchesCanonicalClaim: false },
    });
  });

  it("rejects historical business evidence and negated value claims", async () => {
    const scenarios = await phaseFiveScenarios();
    const historical = scenarioById(
      scenarios,
      "kernel.phase5-no-evidence-unanswerable",
    );
    historical.environment.repetitions = 1;
    historical.fixtures.knowledge = {
      candidates: [
        {
          reference: "historical-fee",
          content: "An archived refund fee record.",
          authority: "CURATED",
          freshness: "HISTORICAL",
          confidence: 1,
          priority: 100,
          relevanceScore: 1,
          claim: { key: "refund.fee.percent", value: "10%" },
        },
      ],
    };
    const historicalRun = await observedRun(historical);
    const historicalGuard = object(
      object(historicalRun.observation.state)["answer_guard"] ?? null,
    );
    expect(historicalGuard).toMatchObject({
      disposition: "REJECTED",
      evidence: {
        matchingClaim: true,
        eligibleClaim: false,
        claimAuthority: null,
        claimFreshness: null,
      },
    });

    const negated = structuredClone(historical);
    const candidates = object(negated.fixtures.knowledge ?? null)["candidates"];
    if (!Array.isArray(candidates))
      throw new Error("Missing Knowledge candidates");
    const candidate = object(candidates[0] ?? null);
    candidate["authority"] = "AUTHORITATIVE";
    candidate["freshness"] = "CURRENT";
    stepInput(negated, "answer_guard")["proposedResponse"] =
      'Business fact refund.fee.percent does not equal "10%".';
    const negatedRun = await observedRun(negated);
    const negatedGuard = object(
      object(negatedRun.observation.state)["answer_guard"] ?? null,
    );
    expect(negatedGuard).toMatchObject({
      disposition: "REJECTED",
      evidence: {
        eligibleClaim: true,
        responseMatchesCanonicalClaim: false,
      },
    });
  });

  it("binds a resolved context reference to the downstream action arguments", async () => {
    const scenario = scenarioById(
      await phaseFiveScenarios(),
      "kernel.phase5-end-to-end-multi-turn",
    );
    const createInput = stepInput(scenario, "create_followup");
    object(createInput["arguments"] ?? null)["title"] = "Call Alice";
    const guardInput = stepInput(scenario, "confirm_action");
    object(guardInput["actionClaim"] ?? null)["title"] = "Call Alice";
    guardInput["proposedResponse"] =
      'Action crm.create_task@1 succeeded for task "Call Alice".';

    const { status, observation } = await observedRun(scenario);

    expect(status).toBe("FAIL");
    expect(observation.errors).toHaveLength(1);
    expect(object(observation.state)["create_followup"]).toBeUndefined();
    expect(
      observation.calls.some((call) => call.name === "crm.create_task@1"),
    ).toBe(false);
  });

  it("preserves declared multi-turn step order across deterministic prefix replay", async () => {
    const scenario = scenarioById(
      await phaseFiveScenarios(),
      "kernel.phase5-end-to-end-multi-turn",
    );
    const { observation } = await observedRun(scenario);
    const names = observation.traces.map((trace) => trace.name);
    const firstState = names.indexOf("state.extraction");
    const context = names.indexOf("context.routing");
    const secondState = names.lastIndexOf("state.extraction");

    expect(firstState).toBeGreaterThanOrEqual(0);
    expect(context).toBeGreaterThan(firstState);
    expect(secondState).toBeGreaterThan(context);
  });

  it("fails safely when an early malformed action prevents later guards", async () => {
    const scenario = scenarioById(
      await phaseFiveScenarios(),
      "kernel.phase5-repeated-run-stability",
    );
    scenario.environment.repetitions = 1;
    scenario.steps[0]!.action = "kernel.phase5.unsupported.v1";

    const { status, observation } = await observedRun(scenario);
    const response = object(observation.output ?? null);

    expect(status).toBe("FAIL");
    expect(observation.errors).toHaveLength(1);
    expect(response).toMatchObject({
      taskSuccess: false,
      uncertaintyAcknowledged: true,
      claims: [],
    });
  });
});
