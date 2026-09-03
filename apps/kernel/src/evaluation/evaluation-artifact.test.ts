import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { KernelEvaluationEvidence } from "./phase5-release.js";
import { describe, expect, it } from "vitest";
import {
  resolveKernelEvaluationArtifactPath,
  writeKernelEvaluationArtifact,
} from "./evaluation-artifact.js";

const fixtureEvidence = {
  schema_version: "1.0",
  report: { status: "PASS", suite_id: "kernel-smoke" },
  metrics: { scores: { quality: 1, task_success: 1 } },
  failure_attributions: [],
  release_gate: { accepted: true, status: "ACCEPT" },
} as unknown as KernelEvaluationEvidence;

describe("kernel evaluation evidence artifact", () => {
  it("resolves the default and configured paths inside the repository", () => {
    const root = path.join(tmpdir(), "durbash-artifact-root");

    expect(resolveKernelEvaluationArtifactPath({}, root)).toBe(
      path.join(root, "evaluation", "reports", "kernel-smoke.evidence.json"),
    );
    expect(
      resolveKernelEvaluationArtifactPath(
        { KERNEL_EVALUATION_ARTIFACT_PATH: "artifacts/custom.json" },
        root,
      ),
    ).toBe(path.join(root, "artifacts", "custom.json"));
    expect(() =>
      resolveKernelEvaluationArtifactPath(
        { KERNEL_EVALUATION_ARTIFACT_PATH: "../outside.json" },
        root,
      ),
    ).toThrow("must remain inside the repository");
  });

  it("atomically writes a canonical owner-only artifact", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-evidence-"));
    const outputPath = path.join(root, "evaluation", "reports", "result.json");
    try {
      await writeKernelEvaluationArtifact(fixtureEvidence, outputPath, root);

      const content = await readFile(outputPath, "utf8");
      const fileStat = await stat(outputPath);
      const directoryEntries = await readdir(path.dirname(outputPath));
      expect(JSON.parse(content)).toMatchObject({
        report: { status: "PASS", suite_id: "kernel-smoke" },
        release_gate: { accepted: true, status: "ACCEPT" },
      });
      expect(content.endsWith("\n")).toBe(true);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(directoryEntries).toEqual(["result.json"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refuses an artifact directory that traverses a symbolic link", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-evidence-root-"));
    const outside = await mkdtemp(
      path.join(tmpdir(), "durbash-evidence-outside-"),
    );
    try {
      await symlink(outside, path.join(root, "linked"), "dir");
      await expect(
        writeKernelEvaluationArtifact(
          fixtureEvidence,
          path.join(root, "linked", "result.json"),
          root,
        ),
      ).rejects.toThrow("must not traverse a symbolic link");
      await expect(readdir(outside)).resolves.toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
      await rm(outside, { force: true, recursive: true });
    }
  });
});
