import {
  assertKernelBaselineSourceRevision,
  buildKernelPhase5VersionMetadata,
  formatKernelDatabaseEngineVersion,
  KERNEL_PHASE5_VERSION_METADATA,
  resolveKernelSourceRevision,
} from "./phase5-version-metadata.js";
import { describe, expect, it } from "vitest";

describe("Phase 5 version metadata", () => {
  it("uses an explicit trusted revision before consulting Git", async () => {
    let gitCalled = false;
    const revision = await resolveKernelSourceRevision(
      { DURBASH_SOURCE_REVISION: "release-2026.09.02+abc123" },
      async () => {
        gitCalled = true;
        return "unused";
      },
    );

    expect(revision).toBe("release-2026.09.02+abc123");
    expect(gitCalled).toBe(false);
  });

  it("records Git HEAD and a dirty marker for local source identity", async () => {
    const calls: readonly string[][] = [];
    const mutableCalls = calls as string[][];
    const revision = await resolveKernelSourceRevision(
      {},
      async (arguments_) => {
        mutableCalls.push([...arguments_]);
        return arguments_[0] === "rev-parse"
          ? "0123456789abcdef0123456789abcdef01234567\n"
          : "?? local-change.ts\n";
      },
    );

    expect(revision).toBe("0123456789abcdef0123456789abcdef01234567-dirty");
    expect(calls).toEqual([
      ["rev-parse", "--verify", "HEAD"],
      ["status", "--porcelain=v1", "--untracked-files=normal", "--"],
    ]);
  });

  it("uses deterministic fallbacks when Git identity cannot be read", async () => {
    await expect(
      resolveKernelSourceRevision({}, async () => {
        throw new Error("git unavailable");
      }),
    ).resolves.toBe("source-revision-unavailable");
  });

  it("rejects control characters in an environment-supplied revision", async () => {
    await expect(
      resolveKernelSourceRevision({ GITHUB_SHA: "abc123\nforged" }),
    ).rejects.toThrow("Invalid source revision");
  });

  it("accepts immutable baseline source identities", () => {
    expect(() =>
      assertKernelBaselineSourceRevision("a".repeat(40), {}),
    ).not.toThrow();
    expect(() =>
      assertKernelBaselineSourceRevision("tree-reviewed-digest", {
        DURBASH_SOURCE_REVISION: "tree-reviewed-digest",
      }),
    ).not.toThrow();
  });

  it("rejects ambiguous baseline source identities", () => {
    expect(() =>
      assertKernelBaselineSourceRevision(`${"a".repeat(40)}-dirty`, {}),
    ).toThrow("non-committed source");
    expect(() =>
      assertKernelBaselineSourceRevision("a".repeat(40), {
        GITHUB_SHA: "a".repeat(40),
      }),
    ).toThrow("require DURBASH_SOURCE_REVISION");
    expect(() =>
      assertKernelBaselineSourceRevision("tree-one", {
        DURBASH_SOURCE_REVISION: "tree-two",
      }),
    ).toThrow("does not match");
  });

  it("records exact PostgreSQL and pgvector values in the report manifest", () => {
    const databaseEngineVersion = formatKernelDatabaseEngineVersion({
      postgres_server_version: "18.6 (Homebrew)",
      pgvector_extension_version: "0.8.6",
    });
    const metadata = buildKernelPhase5VersionMetadata({
      source_revision: "0123456789abcdef-dirty",
      database: {
        postgres_server_version: "18.6 (Homebrew)",
        pgvector_extension_version: "0.8.6",
      },
    });

    expect(databaseEngineVersion).toBe(
      "postgresql:18.6 (Homebrew)+pgvector:0.8.6",
    );
    expect(metadata).toMatchObject({
      kernel_build: "kernel-mvp-phase11+0123456789abcdef-dirty",
      source_revision: "0123456789abcdef-dirty",
      database_engine_version: "postgresql:18.6 (Homebrew)+pgvector:0.8.6",
      evaluation_fixture_version: "phase10-governed-ingestion-fixtures-v1",
      agent_prompt_version: "agent-config-v7",
      knowledge_pipeline_version: "phase9-hybrid-retrieval-v2",
      embedding_model_version: "durbash-local-hash-embedding-v1",
      reranker_version: "phase9-evidence-reranker-v1",
      judge_versions: ["kernel.trace-evidence-judge@2"],
    });
    expect(metadata.tool_versions).toContain("communications.send_email@1");
  });

  it("labels database-independent unit metadata as not observed", () => {
    expect(KERNEL_PHASE5_VERSION_METADATA.database_engine_version).toBe(
      "postgresql:not-observed:unit-only+pgvector:not-observed:unit-only",
    );
    expect(KERNEL_PHASE5_VERSION_METADATA.source_revision).toBe("unit-fixture");
  });
});
