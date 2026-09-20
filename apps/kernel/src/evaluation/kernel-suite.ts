import path from "node:path";

import {
  evaluationScenarioIdentity,
  loadScenarios,
  runEvaluation,
  type EvaluationReport,
  type EvaluationVersionMetadata,
  type ScenarioRunEvidence,
} from "@durbash/evaluation";

import type { KernelConfig } from "../config/index.js";
import { repositoryRoot } from "../database/paths.js";
import {
  createKernelToolPhase4V1Executor,
  KERNEL_TOOL_PHASE4_ADAPTER,
} from "./action-executor.js";
import {
  createKernelChannelPhase12V1Executor,
  KERNEL_CHANNEL_PHASE12_ADAPTER,
} from "./channel-executor.js";
import {
  createKernelContextPhase2V1Executor,
  KERNEL_CONTEXT_PHASE2_ADAPTER,
} from "./context-executor.js";
import type { KernelEvaluationAuthorization } from "./evaluation-safety.js";
import {
  createKernelPhase0V1Executor,
  KERNEL_PHASE0_ADAPTER,
} from "./kernel-executor.js";
import {
  createKernelKnowledgePhase9V1Executor,
  KERNEL_KNOWLEDGE_PHASE9_ADAPTER,
} from "./knowledge-executor.js";
import {
  createKernelKnowledgeIngestionPhase10V1Executor,
  KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
} from "./knowledge-ingestion-executor.js";
import {
  createKernelPhase5V1Executor,
  KERNEL_PHASE5_ADAPTER,
} from "./phase5-executor.js";
import {
  KERNEL_TRACE_EVIDENCE_JUDGE,
  kernelTraceEvidenceJudge,
} from "./phase5-judge.js";
import { captureKernelPhase5VersionMetadata } from "./phase5-version-metadata.js";
import {
  createKernelStatePhase3V1Executor,
  KERNEL_STATE_PHASE3_ADAPTER,
} from "./state-executor.js";

export const KERNEL_EVALUATION_SUITE_ID = "kernel-smoke" as const;
export const KERNEL_EVALUATION_SUITE_VERSION = "8" as const;

export interface KernelEvaluationSuiteResult {
  readonly report: EvaluationReport;
  readonly evidence_by_scenario: ReadonlyMap<
    string,
    readonly ScenarioRunEvidence[]
  >;
}

export interface KernelEvaluationSuiteOptions {
  /**
   * Unit-only callers may inject an explicit manifest to avoid opening a
   * database connection. Release runs omit this and capture runtime versions.
   */
  readonly version_metadata?: EvaluationVersionMetadata;
}

export async function runKernelEvaluationSuite(
  config: KernelConfig,
  evaluationAuthorization: KernelEvaluationAuthorization,
  options: KernelEvaluationSuiteOptions = {},
): Promise<KernelEvaluationSuiteResult> {
  const versionMetadata =
    options.version_metadata ??
    (await captureKernelPhase5VersionMetadata(evaluationAuthorization));
  const scenarios = await loadScenarios(
    path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
  );
  const evidenceByScenario = new Map<string, ScenarioRunEvidence[]>();
  const report = await runEvaluation(scenarios, {
    suite_id: KERNEL_EVALUATION_SUITE_ID,
    suite_version: KERNEL_EVALUATION_SUITE_VERSION,
    executors: {
      [KERNEL_PHASE0_ADAPTER]: createKernelPhase0V1Executor(
        config,
        evaluationAuthorization,
      ),
      [KERNEL_KNOWLEDGE_PHASE9_ADAPTER]:
        createKernelKnowledgePhase9V1Executor(),
      [KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER]:
        createKernelKnowledgeIngestionPhase10V1Executor(
          config,
          evaluationAuthorization,
        ),
      [KERNEL_CONTEXT_PHASE2_ADAPTER]: createKernelContextPhase2V1Executor(),
      [KERNEL_STATE_PHASE3_ADAPTER]: createKernelStatePhase3V1Executor(),
      [KERNEL_TOOL_PHASE4_ADAPTER]: createKernelToolPhase4V1Executor(),
      [KERNEL_PHASE5_ADAPTER]: createKernelPhase5V1Executor(),
      [KERNEL_CHANNEL_PHASE12_ADAPTER]: createKernelChannelPhase12V1Executor(
        config,
        evaluationAuthorization,
      ),
    },
    judges: {
      [KERNEL_TRACE_EVIDENCE_JUDGE]: kernelTraceEvidenceJudge,
    },
    version_metadata: versionMetadata,
    on_observation: ({ scenario, run_id, observation }) => {
      const identity = evaluationScenarioIdentity(scenario);
      const evidence = evidenceByScenario.get(identity) ?? [];
      evidence.push({
        run_id,
        calls: structuredClone(observation.calls),
        traces: structuredClone(observation.traces),
        errors: structuredClone(observation.errors),
        security: structuredClone(observation.security),
        side_effects: structuredClone(observation.side_effects),
      });
      evidenceByScenario.set(identity, evidence);
    },
  });
  return { report, evidence_by_scenario: evidenceByScenario };
}
