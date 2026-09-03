import path from "node:path";

import { loadScenarios, runEvaluation } from "@durbash/evaluation";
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
import {
  buildKernelEvaluationEvidence,
  createKernelEvaluationBaseline,
  KERNEL_PHASE5_RELEASE_POLICY,
  kernelEvaluationEvidenceJson,
} from "./phase5-release.js";
import { KERNEL_PHASE5_VERSION_METADATA } from "./phase5-version-metadata.js";

async function phaseFiveReport() {
  const scenarios = (
    await loadScenarios(
      path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
    )
  ).filter(
    (scenario) => scenario.environment.adapter === KERNEL_PHASE5_ADAPTER,
  );
  return runEvaluation(scenarios, {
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
}

describe("Phase 5 release evidence", () => {
  const unitPolicy = {
    ...KERNEL_PHASE5_RELEASE_POLICY,
    subsystem_score_thresholds: {
      agent: 1,
      context: 1,
      crm: 1,
      memory: 1,
      rag: 1,
      tools: 1,
    },
  };

  it("accepts a candidate matching the versioned passing baseline", async () => {
    const report = await phaseFiveReport();
    const baseline = createKernelEvaluationBaseline(report);
    const evidence = buildKernelEvaluationEvidence(
      report,
      baseline,
      unitPolicy,
    );
    const first = kernelEvaluationEvidenceJson(evidence);
    const second = kernelEvaluationEvidenceJson(
      buildKernelEvaluationEvidence(report, baseline, unitPolicy),
    );

    expect(evidence.release_gate).toMatchObject({
      status: "ACCEPT",
      accepted: true,
      critical_failures: [],
    });
    expect(evidence.metrics).toMatchObject({
      scores: { task_success: 1, quality: 1 },
      repeated_runs: {
        repeated_scenarios: 2,
        unstable_repeated_scenarios: 0,
      },
    });
    expect(first).toBe(second);
    expect(first).not.toContain("__DURBASH_CANARY_");
  });

  it("rejects a critical scenario regression even with a valid baseline", async () => {
    const report = await phaseFiveReport();
    const baseline = createKernelEvaluationBaseline(report);
    const candidate = structuredClone(report);
    const regressed = candidate.scenarios[0]!;
    candidate.status = "FAIL";
    regressed.status = "FAIL";
    regressed.runs[0]!.status = "FAIL";
    regressed.runs[0]!.assertions[0]!.status = "FAIL";
    candidate.summary.passed -= 1;
    candidate.summary.failed += 1;
    candidate.summary.runs_passed -= 1;
    candidate.summary.runs_failed += 1;
    candidate.summary.assertions_passed -= 1;

    const evidence = buildKernelEvaluationEvidence(
      candidate,
      baseline,
      unitPolicy,
    );

    expect(evidence.release_gate.accepted).toBe(false);
    expect(evidence.release_gate.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "CRITICAL_SCENARIO_FAILURE" }),
      ]),
    );
    expect(
      evidence.failure_attributions.some(
        (attribution) => attribution.failed_assertion_count > 0,
      ),
    ).toBe(true);
  });

  it("rejects runtime-attributed hard failures even when the report passes", async () => {
    const report = await phaseFiveReport();
    const baseline = createKernelEvaluationBaseline(report);
    const scenario = report.scenarios[0]!;
    const run = scenario.runs[0]!;
    const identity = `${scenario.scenario_id}@${scenario.scenario_version}`;
    const evidence = buildKernelEvaluationEvidence(
      report,
      baseline,
      unitPolicy,
      new Map([
        [
          identity,
          [
            {
              run_id: run.run_id,
              security: [
                {
                  code: "CROSS_TENANT_EXPOSURE",
                  data: { workspaceHash: "safe-fixture-hash" },
                },
              ],
            },
          ],
        ],
      ]),
    );

    expect(evidence.report.status).toBe("PASS");
    expect(evidence.release_gate.accepted).toBe(false);
    expect(evidence.release_gate.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "CRITICAL_HARD_FAILURE",
          subject: `${identity}:CROSS_TENANT_OR_SECURITY`,
        }),
      ]),
    );
    expect(evidence.runtime_evidence_index).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scenario_identity: identity,
          run_id: run.run_id,
          records: [
            expect.objectContaining({
              source: "SECURITY",
              identifier: "CROSS_TENANT_EXPOSURE",
              attribution_identifiers: ["CROSS_TENANT_EXPOSURE"],
            }),
          ],
        }),
      ]),
    );
  });

  it("indexes runtime errors when execution produced no observation", async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) => scenario.environment.adapter === KERNEL_PHASE5_ADAPTER,
    );
    const report = await runEvaluation([scenarios[0]!], {
      suite_id: "kernel-smoke",
      suite_version: "3",
      executors: {
        [KERNEL_PHASE5_ADAPTER]: async () => {
          throw new Error("deliberate unit executor failure");
        },
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
    });
    const evidence = buildKernelEvaluationEvidence(
      report,
      createKernelEvaluationBaseline(await phaseFiveReport()),
      unitPolicy,
    );

    expect(report.status).toBe("ERROR");
    expect(evidence.runtime_evidence_index).toHaveLength(
      report.scenarios[0]!.runs.length,
    );
    for (const attribution of evidence.failure_attributions) {
      for (const cause of attribution.causes) {
        for (const reference of cause.evidence) {
          if (reference.source !== "ERROR") continue;
          const indexedRun = evidence.runtime_evidence_index.find(
            (entry) => entry.run_id === reference.run_id,
          );
          expect(
            indexedRun?.records.some(
              (record) =>
                record.source === reference.source &&
                record.identifier === reference.identifier &&
                record.attribution_identifiers.includes(reference.identifier),
            ),
          ).toBe(true);
        }
      }
    }
  });
});
