import { randomUUID } from "node:crypto";
import { mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { repositoryRoot } from "../database/paths.js";
import {
  kernelEvaluationEvidenceJson,
  type KernelEvaluationEvidence,
} from "./phase5-release.js";

export const KERNEL_EVALUATION_ARTIFACT_ENV =
  "KERNEL_EVALUATION_ARTIFACT_PATH" as const;
export const KERNEL_EVALUATION_DEFAULT_ARTIFACT_PATH = path.join(
  repositoryRoot,
  "evaluation",
  "reports",
  "kernel-smoke.evidence.json",
);

function pathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function resolveKernelEvaluationArtifactPath(
  env: NodeJS.ProcessEnv = process.env,
  root: string = repositoryRoot,
): string {
  const configured = env[KERNEL_EVALUATION_ARTIFACT_ENV];
  if (configured !== undefined && configured.trim() === "") {
    throw new Error("Kernel evaluation artifact path cannot be empty");
  }
  const outputPath = path.resolve(
    root,
    configured ??
      path.join("evaluation", "reports", "kernel-smoke.evidence.json"),
  );
  if (!pathWithin(path.resolve(root), outputPath)) {
    throw new Error(
      "Kernel evaluation artifact path must remain inside the repository",
    );
  }
  return outputPath;
}

export async function writeKernelEvaluationArtifact(
  evidence: KernelEvaluationEvidence,
  outputPath: string = KERNEL_EVALUATION_DEFAULT_ARTIFACT_PATH,
  root: string = repositoryRoot,
): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const resolvedOutputPath = path.resolve(outputPath);
  if (!pathWithin(resolvedRoot, resolvedOutputPath)) {
    throw new Error(
      "Kernel evaluation artifact path must remain inside the repository",
    );
  }

  const outputDirectory = path.dirname(resolvedOutputPath);
  await mkdir(outputDirectory, { mode: 0o700, recursive: true });
  const [realRoot, realOutputDirectory] = await Promise.all([
    realpath(resolvedRoot),
    realpath(outputDirectory),
  ]);
  const expectedRealOutputDirectory = path.resolve(
    realRoot,
    path.relative(resolvedRoot, outputDirectory),
  );
  if (
    realOutputDirectory !== expectedRealOutputDirectory ||
    (realOutputDirectory !== realRoot &&
      !realOutputDirectory.startsWith(`${realRoot}${path.sep}`))
  ) {
    throw new Error(
      "Kernel evaluation artifact directory must not traverse a symbolic link",
    );
  }

  const temporaryPath = path.join(
    realOutputDirectory,
    `.${path.basename(resolvedOutputPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let temporaryExists = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    temporaryExists = true;
    try {
      await handle.writeFile(
        kernelEvaluationEvidenceJson(evidence, true),
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, resolvedOutputPath);
    temporaryExists = false;

    const directoryHandle = await open(realOutputDirectory, "r");
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } finally {
    if (temporaryExists) await unlink(temporaryPath).catch(() => undefined);
  }
}
