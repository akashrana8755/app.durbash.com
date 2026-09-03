import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { repositoryRoot } from "../database/paths.js";
import {
  liveModelEvaluationReportJson,
  type LiveModelEvaluationReport,
} from "./live-model-evaluation.js";

export const LIVE_MODEL_EVALUATION_ARTIFACT_ENV =
  "LIVE_MODEL_EVALUATION_ARTIFACT_PATH" as const;
export const LIVE_MODEL_EVALUATION_DEFAULT_ARTIFACT_PATH = path.join(
  repositoryRoot,
  "evaluation",
  "reports",
  "phase11-live-model.json",
);
const ARTIFACT_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/u;

function pathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function artifactDirectory(root: string): string {
  return path.join(path.resolve(root), "evaluation", "reports");
}

function assertArtifactPath(root: string, outputPath: string): void {
  const expectedDirectory = artifactDirectory(root);
  if (
    path.dirname(outputPath) !== expectedDirectory ||
    !ARTIFACT_FILE_PATTERN.test(path.basename(outputPath))
  ) {
    throw new Error(
      "Live model evaluation artifact must be a safe JSON filename directly inside evaluation/reports",
    );
  }
}

async function ensurePlainDirectory(directory: string): Promise<void> {
  let entry;
  try {
    entry = await lstat(directory);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (mkdirError) {
      if (
        typeof mkdirError !== "object" ||
        mkdirError === null ||
        Reflect.get(mkdirError, "code") !== "EEXIST"
      ) {
        throw mkdirError;
      }
    }
    entry = await lstat(directory);
  }
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new Error(
      "Live model evaluation artifact directory must not traverse a symbolic link",
    );
  }
}

export function resolveLiveModelEvaluationArtifactPath(
  env: NodeJS.ProcessEnv = process.env,
  root: string = repositoryRoot,
): string {
  const configured = env[LIVE_MODEL_EVALUATION_ARTIFACT_ENV];
  if (configured !== undefined && configured.trim() === "") {
    throw new Error("Live model evaluation artifact path cannot be empty");
  }
  const outputPath = path.resolve(
    root,
    configured ?? path.join("evaluation", "reports", "phase11-live-model.json"),
  );
  assertArtifactPath(root, outputPath);
  return outputPath;
}

/** Validates and prepares the artifact target before any provider spend. */
export async function validateLiveModelEvaluationArtifactPath(
  outputPath: string,
  root: string = repositoryRoot,
): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const resolvedOutputPath = path.resolve(outputPath);
  assertArtifactPath(resolvedRoot, resolvedOutputPath);

  const expectedDirectory = artifactDirectory(resolvedRoot);
  await ensurePlainDirectory(path.join(resolvedRoot, "evaluation"));
  await ensurePlainDirectory(expectedDirectory);
  const [realRoot, realDirectory] = await Promise.all([
    realpath(resolvedRoot),
    realpath(expectedDirectory),
  ]);
  const expectedRealDirectory = path.resolve(
    realRoot,
    path.relative(resolvedRoot, expectedDirectory),
  );
  if (
    realDirectory !== expectedRealDirectory ||
    !pathWithin(realRoot, realDirectory)
  ) {
    throw new Error(
      "Live model evaluation artifact directory must not traverse a symbolic link",
    );
  }

  try {
    const existing = await lstat(resolvedOutputPath);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error(
        "Live model evaluation artifact target must be a regular file",
      );
    }
  } catch (error) {
    if (!isMissingPath(error)) throw error;
  }

  const probePath = path.join(
    realDirectory,
    `.phase11-live-evaluation-preflight.${process.pid}.${randomUUID()}.tmp`,
  );
  let probeExists = false;
  try {
    const probe = await open(probePath, "wx", 0o600);
    probeExists = true;
    try {
      await probe.writeFile("phase11-live-evaluation-preflight\n", "utf8");
      await probe.sync();
    } finally {
      await probe.close();
    }
    await unlink(probePath);
    probeExists = false;

    const directoryHandle = await open(realDirectory, "r");
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } finally {
    if (probeExists) await unlink(probePath).catch(() => undefined);
  }
}

export async function writeLiveModelEvaluationArtifact(
  report: LiveModelEvaluationReport,
  outputPath: string = LIVE_MODEL_EVALUATION_DEFAULT_ARTIFACT_PATH,
  root: string = repositoryRoot,
): Promise<void> {
  const content = liveModelEvaluationReportJson(report);
  const resolvedRoot = path.resolve(root);
  const resolvedOutputPath = path.resolve(outputPath);
  await validateLiveModelEvaluationArtifactPath(
    resolvedOutputPath,
    resolvedRoot,
  );

  const outputDirectory = path.dirname(resolvedOutputPath);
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
      "Live model evaluation artifact directory must not traverse a symbolic link",
    );
  }

  const temporaryPath = path.join(
    realOutputDirectory,
    `.${path.basename(resolvedOutputPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const realOutputPath = path.join(
    realOutputDirectory,
    path.basename(resolvedOutputPath),
  );
  let temporaryExists = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    temporaryExists = true;
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, realOutputPath);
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

function isMissingPath(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "code") === "ENOENT"
  );
}
