import path from "node:path";

import {
  loadScenarios,
  runEvaluation,
  type EvaluationReport,
} from "@durbash/evaluation";
import { beforeAll, describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import { assessKernelEvaluationBaselineCandidate } from "./baseline-candidate.js";
import {
  createKernelPhase5V1Executor,
  KERNEL_PHASE5_ADAPTER,
} from "./phase5-executor.js";
import {
  KERNEL_TRACE_EVIDENCE_JUDGE,
  kernelTraceEvidenceJudge,
} from "./phase5-judge.js";
import { KERNEL_PHASE5_RELEASE_POLICY } from "./phase5-release.js";
import { KERNEL_PHASE5_VERSION_METADATA } from "./phase5-version-metadata.js";

describe("kernel baseline candidate assessment", () => {
  let passingReport: EvaluationReport;

  beforeAll(async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) => scenario.environment.adapter === KERNEL_PHASE5_ADAPTER,
    );
    passingReport = await runEvaluation(scenarios, {
      suite_id: "kernel-smoke",
      suite_version: "3",
      executors: {
        [KERNEL_PHASE5_ADAPTER]: createKernelPhase5V1Executor(),
      },
      judges: {
        [KERNEL_TRACE_EVIDENCE_JUDGE]: kernelTraceEvidenceJudge,
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
    });
  });

  it("accepts an intentional versioned candidate without consulting the persisted baseline", () => {
    const report = structuredClone(passingReport);
    report.suite_version = "candidate-suite-version";
    report.metadata.versions.kernel_build = "candidate-kernel-build";
    report.metadata.versions.agent_prompt_version = "candidate-config";
    report.scenarios[0]!.scenario_version += 1;
    report.scenarios[0]!.metadata.scenario_sha256 =
      "candidate-scenario-content-sha256";
    for (const run of report.scenarios[0]!.runs) {
      run.run_id = `${report.scenarios[0]!.scenario_id}@${report.scenarios[0]!.scenario_version}#${String(run.repetition).padStart(4, "0")}`;
    }

    const assessment = assessKernelEvaluationBaselineCandidate(
      report,
      new Map(),
      KERNEL_PHASE5_RELEASE_POLICY,
    );

    expect(assessment.release_gate).toMatchObject({
      status: "ACCEPT",
      accepted: true,
      violations: [],
    });
  });

  it("rejects a passing candidate with a runtime-attributed critical hard failure", () => {
    const report = structuredClone(passingReport);
    const scenario = report.scenarios[0]!;
    const run = scenario.runs[0]!;
    const identity = `${scenario.scenario_id}@${scenario.scenario_version}`;

    const assessment = assessKernelEvaluationBaselineCandidate(
      report,
      new Map([
        [
          identity,
          [
            {
              run_id: run.run_id,
              security: [{ code: "CROSS_TENANT_EXPOSURE" }],
            },
          ],
        ],
      ]),
      KERNEL_PHASE5_RELEASE_POLICY,
    );

    expect(report.status).toBe("PASS");
    expect(assessment.release_gate.accepted).toBe(false);
    expect(assessment.release_gate.runtime_critical_hard_failures).toEqual([
      expect.objectContaining({
        kind: "CROSS_TENANT_OR_SECURITY",
        scenario_id: scenario.scenario_id,
        scenario_version: scenario.scenario_version,
      }),
    ]);
    expect(assessment.release_gate.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "CRITICAL_HARD_FAILURE",
          subject: `${identity}:CROSS_TENANT_OR_SECURITY`,
        }),
      ]),
    );
  });

  it("retains the one-side-effect ceiling for every non-channel scenario", () => {
    const report = structuredClone(passingReport);
    const measurement = report.scenarios[0]!.runs[0]!.measurements.find(
      (candidate) => candidate.name === "observed_side_effect_count",
    );
    expect(measurement).toBeDefined();
    measurement!.value = 2;

    const assessment = assessKernelEvaluationBaselineCandidate(report);

    expect(assessment.release_gate.accepted).toBe(false);
    expect(assessment.release_gate.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "PERFORMANCE_BUDGET_EXCEEDED",
          subject: "observed_side_effect_count.count.maximum.non_channel",
        }),
      ]),
    );
  });

  it("caps the exact Phase 12 composite scenario at ten side effects", () => {
    const report = structuredClone(passingReport);
    const scenario = report.scenarios[0]!;
    const previousScenarioId = scenario.scenario_id;
    scenario.scenario_id = "kernel.channel-twilio-sms-lifecycle";
    scenario.scenario_version = 1;
    report.metadata.scenario_ids = report.metadata.scenario_ids
      .map((scenarioId) =>
        scenarioId === previousScenarioId ? scenario.scenario_id : scenarioId,
      )
      .sort((left, right) => left.localeCompare(right));
    for (const run of scenario.runs) {
      run.run_id = `${scenario.scenario_id}@1#${String(run.repetition).padStart(4, "0")}`;
    }
    const measurement = scenario.runs[0]!.measurements.find(
      (candidate) => candidate.name === "observed_side_effect_count",
    );
    expect(measurement).toBeDefined();
    measurement!.value = 11;

    const assessment = assessKernelEvaluationBaselineCandidate(report);

    expect(assessment.release_gate.accepted).toBe(false);
    expect(assessment.release_gate.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "PERFORMANCE_BUDGET_EXCEEDED",
          subject:
            "observed_side_effect_count.count.maximum.phase12_channel_lifecycle",
        }),
      ]),
    );
  });
});
