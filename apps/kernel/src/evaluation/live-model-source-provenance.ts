import { execFile } from "node:child_process";

import { repositoryRoot } from "../database/paths.js";
import {
  LiveModelEvaluationConfigurationError,
  validateLiveModelEvaluationSourceRevision,
} from "./live-model-evaluation.js";

const GIT_COMMIT_PATTERN = /^[0-9a-f]{40,64}$/u;
const REVIEWED_TREE_PATTERN = /^tree-[0-9a-f]{64}$/u;
const TRUSTED_GIT_EXECUTABLE = "/usr/bin/git";
const TRUSTED_GIT_PATH = "/usr/bin:/bin";
const GIT_EVIDENCE_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.hooksPath=/dev/null",
] as const;

export type LiveModelGitMetadataReader = (
  arguments_: readonly string[],
) => Promise<string>;

/** Exact non-secret environment inherited by Git evidence subprocesses. */
export function liveModelGitEvidenceEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return Object.freeze({
    PATH: TRUSTED_GIT_PATH,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
  });
}

/** Creates the fixed, scrubbed Git reader used for billed source evidence. */
export function createLiveModelGitMetadataReader(
  root: string = repositoryRoot,
): LiveModelGitMetadataReader {
  return (arguments_: readonly string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        TRUSTED_GIT_EXECUTABLE,
        [...GIT_EVIDENCE_CONFIG, ...arguments_],
        {
          cwd: root,
          encoding: "utf8",
          env: liveModelGitEvidenceEnvironment(),
          maxBuffer: 1024 * 1024,
          timeout: 5_000,
        },
        (error, stdout) => {
          if (error !== null) {
            reject(new Error("Unable to attest live evaluation Git metadata"));
            return;
          }
          resolve(stdout);
        },
      );
    });
}

const defaultGitMetadataReader = createLiveModelGitMetadataReader();

function configurationFailure(message: string): never {
  throw new LiveModelEvaluationConfigurationError(message);
}

function optionalEnvironmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

async function cleanGitHead(
  readGitMetadata: LiveModelGitMetadataReader,
): Promise<string> {
  let headBeforeStatus: string;
  let headAfterStatus: string;
  let status: string;
  try {
    headBeforeStatus = (
      await readGitMetadata(["rev-parse", "--verify", "HEAD"])
    ).trim();
    status = await readGitMetadata([
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--",
    ]);
    headAfterStatus = (
      await readGitMetadata(["rev-parse", "--verify", "HEAD"])
    ).trim();
  } catch {
    return configurationFailure(
      "Live model evaluation requires provably clean Git source or an explicit reviewed tree digest",
    );
  }
  if (
    !GIT_COMMIT_PATTERN.test(headBeforeStatus) ||
    headAfterStatus !== headBeforeStatus ||
    status.trim() !== ""
  ) {
    return configurationFailure(
      "Live model evaluation requires provably clean Git source or an explicit reviewed tree digest",
    );
  }
  return headAfterStatus;
}

/**
 * Resolves source identity for paid evaluation only.
 *
 * An explicit reviewed tree digest is the sole bypass for a dirty or unavailable
 * Git worktree. A CI-style commit value is accepted only when local Git proves
 * that the checkout is clean and HEAD is that exact commit.
 */
export async function resolveLiveModelEvaluationSourceRevision(
  env: NodeJS.ProcessEnv = process.env,
  readGitMetadata: LiveModelGitMetadataReader = defaultGitMetadataReader,
): Promise<string> {
  const reviewedTree = optionalEnvironmentValue(env, "DURBASH_SOURCE_REVISION");
  const githubSha = optionalEnvironmentValue(env, "GITHUB_SHA");
  if (reviewedTree !== undefined && githubSha !== undefined) {
    return configurationFailure(
      "Live model evaluation source identity must use exactly one explicit source revision",
    );
  }
  if (reviewedTree !== undefined) {
    if (!REVIEWED_TREE_PATTERN.test(reviewedTree)) {
      return configurationFailure(
        "DURBASH_SOURCE_REVISION must be an exact reviewed tree SHA-256 digest",
      );
    }
    return validateLiveModelEvaluationSourceRevision(reviewedTree);
  }

  if (githubSha !== undefined && !GIT_COMMIT_PATTERN.test(githubSha)) {
    return configurationFailure(
      "GITHUB_SHA must be a lowercase hexadecimal Git commit",
    );
  }
  const head = await cleanGitHead(readGitMetadata);
  if (githubSha !== undefined && githubSha !== head) {
    return configurationFailure(
      "GITHUB_SHA must match the clean live evaluation checkout",
    );
  }
  return validateLiveModelEvaluationSourceRevision(githubSha ?? head);
}
