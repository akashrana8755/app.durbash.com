import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { evaluationBaselineJson } from "@durbash/evaluation";

import { loadConfig } from "../config/index.js";
import { repositoryRoot } from "../database/paths.js";
import { assessKernelEvaluationBaselineCandidate } from "./baseline-candidate.js";
import { authorizeKernelEvaluation } from "./evaluation-safety.js";
import { runKernelEvaluationSuite } from "./kernel-suite.js";
import { createKernelEvaluationBaseline } from "./phase5-release.js";
import { assertKernelBaselineSourceRevision } from "./phase5-version-metadata.js";

try {
  if (
    process.env["ALLOW_KERNEL_BASELINE_UPDATE"] !== "true" ||
    process.env["CI"] === "true"
  ) {
    throw new Error("Kernel baseline update is not explicitly authorized");
  }
  const authorization = authorizeKernelEvaluation(process.env);
  const { report, evidence_by_scenario } = await runKernelEvaluationSuite(
    loadConfig(),
    authorization,
  );
  const assessment = assessKernelEvaluationBaselineCandidate(
    report,
    evidence_by_scenario,
  );
  if (!assessment.release_gate.accepted) {
    throw new Error("An unsafe evaluation report cannot become the baseline");
  }
  assertKernelBaselineSourceRevision(
    report.metadata.versions.source_revision,
    process.env,
  );
  const outputPath = path.join(
    repositoryRoot,
    "evaluation",
    "baselines",
    "kernel-smoke.v1.json",
  );
  let baselineVersion = 1;
  try {
    const existing = JSON.parse(await readFile(outputPath, "utf8")) as unknown;
    if (
      existing === null ||
      typeof existing !== "object" ||
      !("baseline_version" in existing) ||
      !Number.isSafeInteger(existing["baseline_version"]) ||
      (existing["baseline_version"] as number) < 1
    ) {
      throw new TypeError("Existing baseline version is invalid");
    }
    baselineVersion = (existing["baseline_version"] as number) + 1;
  } catch (error) {
    if (
      error === null ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
  const baseline = createKernelEvaluationBaseline(report, baselineVersion);
  const temporaryPath = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let temporaryExists = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o644);
    temporaryExists = true;
    try {
      await handle.writeFile(evaluationBaselineJson(baseline, true), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, outputPath);
    temporaryExists = false;
  } finally {
    if (temporaryExists) await unlink(temporaryPath).catch(() => undefined);
  }
  process.stdout.write(`Updated ${outputPath}\n`);
} catch {
  process.stderr.write("Kernel baseline update failed\n");
  process.exitCode = 2;
}
