import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadScenarios, runEvaluation } from "@durbash/evaluation";

import { repositoryRoot } from "../database/paths.js";
import {
  createKernelStatePhase3V1Executor,
  KERNEL_STATE_PHASE3_ADAPTER,
} from "./state-executor.js";

describe("Phase 3 deterministic state evaluation", () => {
  it("runs checked-in extraction and consolidation scenarios without side effects", async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) =>
        scenario.environment.adapter === KERNEL_STATE_PHASE3_ADAPTER,
    );

    expect(scenarios.map((scenario) => scenario.scenario_id)).toEqual([
      "kernel.state-ambiguous-restricted-rejection",
      "kernel.state-duplicate-evidence",
      "kernel.state-equal-strength-conflict",
      "kernel.state-memory-create-reinforce",
      "kernel.state-preference-correction-supersession",
      "kernel.state-preferred-channel",
      "kernel.state-vague-budget-no-false-precision",
    ]);
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-state-phase3-unit",
      suite_version: "1",
      executors: {
        [KERNEL_STATE_PHASE3_ADAPTER]: createKernelStatePhase3V1Executor(),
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
