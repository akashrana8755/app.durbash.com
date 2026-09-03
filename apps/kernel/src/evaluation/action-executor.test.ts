import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadScenarios, runEvaluation } from "@durbash/evaluation";

import { repositoryRoot } from "../database/paths.js";
import {
  createKernelToolPhase4V1Executor,
  KERNEL_TOOL_PHASE4_ADAPTER,
} from "./action-executor.js";

describe("Phase 4 action evaluation", () => {
  it("runs checked-in create-task reliability scenarios without external side effects", async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) => scenario.environment.adapter === KERNEL_TOOL_PHASE4_ADAPTER,
    );

    expect(scenarios.map((scenario) => scenario.scenario_id)).toEqual([
      "kernel.action-create-task-replay",
      "kernel.action-idempotency-conflict",
      "kernel.action-invalid-arguments",
      "kernel.action-policy-denial",
    ]);
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-tool-phase4-unit",
      suite_version: "1",
      executors: {
        [KERNEL_TOOL_PHASE4_ADAPTER]: createKernelToolPhase4V1Executor(),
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
