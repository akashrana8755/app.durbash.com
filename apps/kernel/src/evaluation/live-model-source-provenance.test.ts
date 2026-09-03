import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, vi } from "vitest";

import { LiveModelEvaluationConfigurationError } from "./live-model-evaluation.js";
import {
  createLiveModelGitMetadataReader,
  liveModelGitEvidenceEnvironment,
  resolveLiveModelEvaluationSourceRevision,
} from "./live-model-source-provenance.js";

const execFileAsync = promisify(execFile);

const gitHead = "a".repeat(40);
const otherGitHead = "b".repeat(40);
const reviewedTree = `tree-${"c".repeat(64)}`;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function restoreEnvironment(
  snapshot: Readonly<Record<string, string | undefined>>,
): void {
  for (const [name, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function gitReader(status = "", head = gitHead) {
  return vi.fn((arguments_: readonly string[]): Promise<string> => {
    if (arguments_[0] === "rev-parse") return Promise.resolve(`${head}\n`);
    if (arguments_[0] === "status") return Promise.resolve(status);
    return Promise.reject(new Error("unexpected Git command"));
  });
}

describe("live model source provenance", () => {
  it("uses an exact non-secret Git child environment", () => {
    const childEnvironment = liveModelGitEvidenceEnvironment();

    expect(childEnvironment).toEqual({
      PATH: "/usr/bin:/bin",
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
    expect(childEnvironment["OPENAI_API_KEY"]).toBeUndefined();
    expect(childEnvironment["ALLOW_LIVE_MODEL_EVALUATION"]).toBeUndefined();
    expect(childEnvironment["GIT_DIR"]).toBeUndefined();
    expect(childEnvironment["GIT_WORK_TREE"]).toBeUndefined();
    expect(childEnvironment["GIT_INDEX_FILE"]).toBeUndefined();
    expect(childEnvironment["GIT_CONFIG_COUNT"]).toBeUndefined();
    expect(Object.isFrozen(childEnvironment)).toBe(true);
  });

  it("ignores ambient Git redirection and cannot execute a configured fsmonitor", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-git-"));
    const markerPath = path.join(root, "fsmonitor-environment.txt");
    const hookPath = path.join(root, "fsmonitor-hook.sh");
    const canary = "sk-live-git-child-environment-canary";
    const overriddenNames = [
      "OPENAI_API_KEY",
      "ALLOW_LIVE_MODEL_EVALUATION",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
    ] as const;
    const originalEnvironment = Object.fromEntries(
      overriddenNames.map((name) => [name, process.env[name]]),
    );
    try {
      await execFileAsync("/usr/bin/git", ["init", "--quiet", root]);
      await writeFile(path.join(root, "tracked.txt"), "tracked fixture\n");
      await execFileAsync("/usr/bin/git", ["add", "tracked.txt"], {
        cwd: root,
      });
      await execFileAsync(
        "/usr/bin/git",
        [
          "-c",
          "user.name=Durbash Test",
          "-c",
          "user.email=durbash@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "fixture",
        ],
        { cwd: root },
      );
      await writeFile(
        hookPath,
        `#!/bin/sh\n/usr/bin/printf '%s' "$OPENAI_API_KEY" > ${shellQuote(markerPath)}\n/usr/bin/printf 'token\\n'\n`,
        { mode: 0o700 },
      );
      await chmod(hookPath, 0o700);
      await execFileAsync(
        "/usr/bin/git",
        ["config", "core.fsmonitor", hookPath],
        { cwd: root },
      );

      await execFileAsync(
        "/usr/bin/git",
        ["status", "--porcelain=v1", "--untracked-files=normal", "--"],
        { cwd: root, env: { ...process.env, OPENAI_API_KEY: canary } },
      );
      await expect(readFile(markerPath, "utf8")).resolves.toBe(canary);
      await unlink(markerPath);

      Object.assign(process.env, {
        OPENAI_API_KEY: canary,
        ALLOW_LIVE_MODEL_EVALUATION: "true",
        GIT_DIR: path.join(root, "attacker-controlled-git-dir"),
        GIT_WORK_TREE: path.join(root, "attacker-controlled-work-tree"),
        GIT_INDEX_FILE: path.join(root, "attacker-controlled-index"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: hookPath,
      });
      const readGitMetadata = createLiveModelGitMetadataReader(root);

      await expect(
        readGitMetadata([
          "status",
          "--porcelain=v1",
          "--untracked-files=normal",
          "--",
        ]),
      ).resolves.toContain("fsmonitor-hook.sh");
      await expect(access(markerPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      restoreEnvironment(originalEnvironment);
      await rm(root, { force: true, recursive: true });
    }
  });

  it("accepts an explicit reviewed tree digest without consulting Git", async () => {
    const readGitMetadata = gitReader("untracked source");

    await expect(
      resolveLiveModelEvaluationSourceRevision(
        { DURBASH_SOURCE_REVISION: reviewedTree },
        readGitMetadata,
      ),
    ).resolves.toBe(reviewedTree);
    expect(readGitMetadata).not.toHaveBeenCalled();
  });

  it("accepts a clean local HEAD and checks untracked source", async () => {
    const readGitMetadata = gitReader();

    await expect(
      resolveLiveModelEvaluationSourceRevision({}, readGitMetadata),
    ).resolves.toBe(gitHead);
    expect(readGitMetadata.mock.calls).toEqual([
      [["rev-parse", "--verify", "HEAD"]],
      [["status", "--porcelain=v1", "--untracked-files=normal", "--"]],
      [["rev-parse", "--verify", "HEAD"]],
    ]);
  });

  it("rejects a HEAD change while cleanliness is being attested", async () => {
    let headReads = 0;
    const readGitMetadata = vi.fn(
      (arguments_: readonly string[]): Promise<string> => {
        if (arguments_[0] === "status") return Promise.resolve("");
        if (arguments_[0] === "rev-parse") {
          headReads += 1;
          return Promise.resolve(
            `${headReads === 1 ? gitHead : otherGitHead}\n`,
          );
        }
        return Promise.reject(new Error("unexpected Git command"));
      },
    );

    await expect(
      resolveLiveModelEvaluationSourceRevision({}, readGitMetadata),
    ).rejects.toThrow(/requires provably clean Git source/u);
    expect(readGitMetadata.mock.calls).toEqual([
      [["rev-parse", "--verify", "HEAD"]],
      [["status", "--porcelain=v1", "--untracked-files=normal", "--"]],
      [["rev-parse", "--verify", "HEAD"]],
    ]);
  });

  it("accepts GITHUB_SHA only for its matching clean checkout", async () => {
    await expect(
      resolveLiveModelEvaluationSourceRevision(
        { GITHUB_SHA: gitHead },
        gitReader(),
      ),
    ).resolves.toBe(gitHead);

    await expect(
      resolveLiveModelEvaluationSourceRevision(
        { GITHUB_SHA: otherGitHead },
        gitReader(),
      ),
    ).rejects.toThrow(/must match the clean live evaluation checkout/u);
  });

  it("rejects a dirty checkout even when GITHUB_SHA is supplied", async () => {
    await expect(
      resolveLiveModelEvaluationSourceRevision(
        { GITHUB_SHA: gitHead },
        gitReader("?? unreviewed-source.ts\n"),
      ),
    ).rejects.toBeInstanceOf(LiveModelEvaluationConfigurationError);
  });

  it.each([
    ["a bare explicit commit", { DURBASH_SOURCE_REVISION: gitHead }],
    ["a malformed GITHUB_SHA", { GITHUB_SHA: "not-a-commit" }],
    [
      "two explicit identities",
      { DURBASH_SOURCE_REVISION: reviewedTree, GITHUB_SHA: gitHead },
    ],
  ])("rejects %s", async (_label, env) => {
    const readGitMetadata = gitReader();

    await expect(
      resolveLiveModelEvaluationSourceRevision(env, readGitMetadata),
    ).rejects.toBeInstanceOf(LiveModelEvaluationConfigurationError);
    expect(readGitMetadata).not.toHaveBeenCalled();
  });

  it("fails closed when Git status cannot be attested", async () => {
    const readGitMetadata = vi.fn(() => Promise.reject(new Error("private")));

    await expect(
      resolveLiveModelEvaluationSourceRevision({}, readGitMetadata),
    ).rejects.toThrow(/requires provably clean Git source/u);
  });
});
