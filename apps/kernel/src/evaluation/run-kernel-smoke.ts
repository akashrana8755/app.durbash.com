import path from "node:path";

import { loadConfig } from "../config/index.js";
import { repositoryRoot } from "../database/paths.js";
import {
  resolveKernelEvaluationArtifactPath,
  writeKernelEvaluationArtifact,
} from "./evaluation-artifact.js";
import { authorizeKernelEvaluation } from "./evaluation-safety.js";
import { runKernelEvaluationSuite } from "./kernel-suite.js";
import {
  buildKernelEvaluationEvidence,
  loadKernelEvaluationBaseline,
} from "./phase5-release.js";

try {
  const evaluationAuthorization = authorizeKernelEvaluation(process.env);
  const config = loadConfig();
  const baseline = await loadKernelEvaluationBaseline(
    path.join(
      repositoryRoot,
      "evaluation",
      "baselines",
      "kernel-smoke.v1.json",
    ),
  );
  const { report, evidence_by_scenario } = await runKernelEvaluationSuite(
    config,
    evaluationAuthorization,
  );
  const evidence = buildKernelEvaluationEvidence(
    report,
    baseline,
    undefined,
    evidence_by_scenario,
  );
  const artifactPath = resolveKernelEvaluationArtifactPath(process.env);
  await writeKernelEvaluationArtifact(evidence, artifactPath);
  process.stdout.write(
    `Kernel evaluation ${report.status}; release gate ${evidence.release_gate.status}; evidence ${artifactPath}\n`,
  );
  process.exitCode =
    report.status === "PASS" && evidence.release_gate.accepted ? 0 : 1;
} catch {
  process.stderr.write("Kernel evaluation setup failed\n");
  process.exitCode = 2;
}
