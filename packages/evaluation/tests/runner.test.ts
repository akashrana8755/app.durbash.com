import { resolve } from "node:path";

import { assertNoCanaryLeaks } from "@durbash/testkit";
import { describe, expect, it } from "vitest";

import {
  EvaluationRunner,
  aggregateStatus,
  emptyObservation,
  findDefaultScenarioDirectory,
  loadScenarios,
  reportJson,
  runEvaluation,
  runScenario,
} from "../src/index.js";
import type { Scenario } from "../src/index.js";

describe("foundation evaluation runner", () => {
  it("loads and passes the checked-in foundation scenarios deterministically", async () => {
    const directory = await findDefaultScenarioDirectory(
      resolve(import.meta.dirname, ".."),
    );
    const scenarios = await loadScenarios(directory);
    const first = reportJson(await runEvaluation(scenarios));
    const second = reportJson(await runEvaluation([...scenarios].reverse()));

    expect(scenarios).toHaveLength(3);
    expect(second).toBe(first);
    expect(JSON.parse(first)).toMatchObject({
      status: "PASS",
      metadata: {
        versions: {
          kernel_build: "unversioned-local",
          model: "deterministic-no-model",
        },
      },
      summary: {
        total: 3,
        passed: 3,
        failed: 0,
        errors: 0,
        skipped: 0,
        runs_total: 4,
        runs_passed: 4,
      },
    });
    expect(() => assertNoCanaryLeaks(first)).not.toThrow();
    expect(first).not.toContain("should-never-appear");
  });

  it("distinguishes FAIL, ERROR, and SKIPPED", async () => {
    const base: Scenario = {
      schema_version: "1.0",
      scenario_id: "foundation.status",
      scenario_version: 1,
      title: "Status",
      criticality: "low",
      environment: { adapter: "foundation" },
      fixtures: {},
      steps: [{ step_id: "value", action: "echo", input: 1 }],
      expected: [
        {
          family: "state",
          assertion: "equals",
          subject: "/value",
          expected: 2,
        },
      ],
      forbidden: [],
    };

    await expect(runScenario(base)).resolves.toMatchObject({ status: "FAIL" });
    await expect(
      runScenario({
        ...base,
        scenario_id: "foundation.error",
        steps: [{ step_id: "bad", action: "unsupported" }],
      }),
    ).resolves.toMatchObject({ status: "ERROR" });
    await expect(
      runScenario({
        ...base,
        scenario_id: "foundation.skipped",
        environment: { adapter: "foundation", enabled: false },
      }),
    ).resolves.toMatchObject({ status: "SKIPPED" });
    expect(aggregateStatus(["PASS", "SKIPPED"])).toBe("PASS");
  });

  it("uses a runner fallback executor for custom adapter names", async () => {
    const scenario: Scenario = {
      schema_version: "1.0",
      scenario_id: "foundation.custom-adapter",
      scenario_version: 1,
      title: "Custom adapter",
      criticality: "low",
      environment: { adapter: "custom" },
      fixtures: {},
      steps: [{ step_id: "ignored", action: "custom" }],
      expected: [
        {
          family: "state",
          assertion: "equals",
          subject: "/ok",
          expected: true,
        },
      ],
      forbidden: [],
    };
    const runner = new EvaluationRunner({
      executor: () => emptyObservation({ ok: true }),
    });

    await expect(runner.runScenario(scenario)).resolves.toMatchObject({
      status: "PASS",
    });
  });

  it("records exact version metadata, repeated runs, and measurements", async () => {
    const scenario: Scenario = {
      schema_version: "1.0",
      scenario_id: "foundation.repeated-measurement",
      scenario_version: 1,
      title: "Repeated measurement",
      criticality: "medium",
      tags: ["repeated-run"],
      dimensions: ["agent", "performance"],
      environment: {
        adapter: "measured",
        repetitions: 3,
        seed: "stable",
      },
      fixtures: {},
      steps: [{ step_id: "measure", action: "measure" }],
      expected: [
        {
          family: "state",
          assertion: "equals",
          subject: "/ok",
          expected: true,
          dimension: "agent",
        },
      ],
      forbidden: [],
    };

    const report = await runEvaluation([scenario], {
      executor: () => ({
        ...emptyObservation({ ok: true }),
        measurements: [
          {
            name: "model_calls",
            dimension: "performance",
            value: 1,
            unit: "count",
          },
        ],
      }),
      version_metadata: {
        kernel_build: "phase5-test",
        agent_prompt_version: "prompt-v6",
        model: "fake@1",
        judge_versions: ["judge-b", "judge-a"],
      },
    });

    expect(report).toMatchObject({
      status: "PASS",
      metadata: {
        versions: {
          kernel_build: "phase5-test",
          agent_prompt_version: "prompt-v6",
          model: "fake@1",
          judge_versions: ["judge-a", "judge-b"],
        },
      },
      summary: {
        runs_total: 3,
        runs_passed: 3,
        assertions_total: 3,
        assertions_passed: 3,
      },
      scenarios: [
        {
          metadata: {
            tags: ["repeated-run"],
            dimensions: ["agent", "performance"],
          },
          runs: [{}, {}, {}],
        },
      ],
    });
    expect(
      report.scenarios[0]?.runs.every((run) =>
        run.measurements.some(
          (measurement) =>
            measurement.name === "model_calls" && measurement.value === 1,
        ),
      ),
    ).toBe(true);
  });

  it("does not publish late evidence after a non-cooperative executor times out", async () => {
    const scenario: Scenario = {
      schema_version: "1.0",
      scenario_id: "foundation.non-cooperative-timeout",
      scenario_version: 1,
      title: "Non-cooperative timeout",
      criticality: "critical",
      environment: { adapter: "late", timeout_ms: 5 },
      fixtures: {},
      steps: [{ step_id: "late", action: "late" }],
      expected: [
        {
          family: "state",
          assertion: "equals",
          subject: "/late",
          expected: true,
        },
      ],
      forbidden: [],
    };
    const observations: unknown[] = [];
    const result = await runScenario(scenario, {
      executor: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        return emptyObservation({ late: true });
      },
      on_observation: (event) => observations.push(event),
    });

    expect(result.status).toBe("ERROR");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(observations).toEqual([]);
  });
});
