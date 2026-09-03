import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadScenarios, runEvaluation } from "@durbash/evaluation";

import { repositoryRoot } from "../database/paths.js";
import {
  createKernelContextPhase2V1Executor,
  KERNEL_CONTEXT_PHASE2_ADAPTER,
} from "./context-executor.js";

describe("Phase 2 context evaluation", () => {
  it("runs checked-in context scenarios without external side effects", async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) =>
        scenario.environment.adapter === KERNEL_CONTEXT_PHASE2_ADAPTER,
    );

    expect(scenarios.map((scenario) => scenario.scenario_id)).toEqual([
      "kernel.context-budget-pressure",
      "kernel.context-conflicting-facts",
      "kernel.context-fast-routing",
      "kernel.context-no-evidence-degradation",
      "kernel.context-reference-resolution",
      "kernel.context-source-permission-denial",
    ]);
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-context-phase2-unit",
      suite_version: "1",
      executors: {
        [KERNEL_CONTEXT_PHASE2_ADAPTER]: createKernelContextPhase2V1Executor(),
      },
    });

    expect(report.status).toBe("PASS");
    expect(report.summary).toMatchObject({
      total: scenarios.length,
      passed: scenarios.length,
      failed: 0,
      errors: 0,
    });
  });
});
