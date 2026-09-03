import { execFile } from "node:child_process";

import type { EvaluationVersionMetadata } from "@durbash/evaluation";
import {
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_NINE_RERANKER_VERSION,
} from "@durbash/knowledge";

import {
  readDatabaseRuntimeVersion,
  type DatabaseRuntimeVersion,
} from "../database/runtime-version.js";
import { repositoryRoot } from "../database/paths.js";
import {
  authorizedEvaluationDatabaseUrl,
  type KernelEvaluationAuthorization,
} from "./evaluation-safety.js";

const SOURCE_REVISION_UNAVAILABLE = "source-revision-unavailable";
const UNIT_DATABASE_VERSION = "not-observed:unit-only";
const SOURCE_REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+:/-]{0,159}$/;
const GIT_COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;

export type KernelDatabaseRuntimeVersion = DatabaseRuntimeVersion;

export interface KernelPhase5RuntimeIdentity {
  readonly source_revision: string;
  readonly database: KernelDatabaseRuntimeVersion;
}

export type GitMetadataReader = (
  arguments_: readonly string[],
) => Promise<string>;

function evidenceValue(value: string, label: string): string {
  const normalized = value.trim();
  const containsControlCharacter = [...normalized].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
  if (
    normalized.length === 0 ||
    normalized.length > 160 ||
    containsControlCharacter
  ) {
    throw new Error(
      `Invalid ${label} returned while building evaluation metadata`,
    );
  }
  return normalized;
}

function sourceRevision(value: string): string {
  const normalized = evidenceValue(value, "source revision");
  if (!SOURCE_REVISION_PATTERN.test(normalized)) {
    throw new Error("Invalid source revision supplied for evaluation metadata");
  }
  return normalized;
}

function defaultGitMetadataReader(
  arguments_: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...arguments_],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 5_000,
      },
      (error, stdout) => {
        if (error !== null) {
          reject(
            new Error("Unable to read Git evaluation metadata", {
              cause: error,
            }),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function resolveKernelSourceRevision(
  env: NodeJS.ProcessEnv = process.env,
  readGitMetadata: GitMetadataReader = defaultGitMetadataReader,
): Promise<string> {
  const explicitRevision = [
    env["DURBASH_SOURCE_REVISION"],
    env["GITHUB_SHA"],
  ].find((candidate) => candidate !== undefined && candidate.trim() !== "");
  if (explicitRevision !== undefined) {
    return sourceRevision(explicitRevision);
  }

  try {
    const head = sourceRevision(
      await readGitMetadata(["rev-parse", "--verify", "HEAD"]),
    );
    try {
      const status = await readGitMetadata([
        "status",
        "--porcelain=v1",
        "--untracked-files=normal",
        "--",
      ]);
      return status.trim() === "" ? head : `${head}-dirty`;
    } catch {
      return `${head}-status-unknown`;
    }
  } catch {
    return SOURCE_REVISION_UNAVAILABLE;
  }
}

/**
 * A committed baseline must identify immutable source. Clean local Git commits
 * are already content-addressed; any other local state requires the reviewer to
 * supply its own digest through DURBASH_SOURCE_REVISION.
 */
export function assertKernelBaselineSourceRevision(
  revision: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const normalizedRevision = sourceRevision(revision);
  const explicitRevision = env["DURBASH_SOURCE_REVISION"]?.trim();

  if (explicitRevision !== undefined && explicitRevision !== "") {
    if (sourceRevision(explicitRevision) !== normalizedRevision) {
      throw new Error(
        "Baseline source revision does not match DURBASH_SOURCE_REVISION",
      );
    }
    return;
  }

  if (
    env["GITHUB_SHA"]?.trim() !== undefined &&
    env["GITHUB_SHA"]?.trim() !== ""
  ) {
    throw new Error(
      "Baseline updates require DURBASH_SOURCE_REVISION when GITHUB_SHA is set",
    );
  }

  if (!GIT_COMMIT_PATTERN.test(normalizedRevision)) {
    throw new Error(
      "Baseline updates from non-committed source require DURBASH_SOURCE_REVISION",
    );
  }
}

export function formatKernelDatabaseEngineVersion(
  version: KernelDatabaseRuntimeVersion,
): string {
  const postgresVersion = evidenceValue(
    version.postgres_server_version,
    "PostgreSQL server version",
  );
  const pgvectorVersion = evidenceValue(
    version.pgvector_extension_version,
    "pgvector extension version",
  );
  return `postgresql:${postgresVersion}+pgvector:${pgvectorVersion}`;
}

export async function readKernelDatabaseRuntimeVersion(
  authorization: KernelEvaluationAuthorization,
): Promise<KernelDatabaseRuntimeVersion> {
  const databaseUrl = authorizedEvaluationDatabaseUrl(authorization);
  const version = await readDatabaseRuntimeVersion(databaseUrl);
  return {
    postgres_server_version: evidenceValue(
      version.postgres_server_version,
      "PostgreSQL server version",
    ),
    pgvector_extension_version: evidenceValue(
      version.pgvector_extension_version,
      "pgvector extension version",
    ),
  };
}

export function buildKernelPhase5VersionMetadata(
  identity: KernelPhase5RuntimeIdentity,
): EvaluationVersionMetadata {
  const revision = sourceRevision(identity.source_revision);
  return {
    kernel_build: `kernel-mvp-phase11+${revision}`,
    source_revision: revision,
    database_engine_version: formatKernelDatabaseEngineVersion(
      identity.database,
    ),
    // Phase 11 closes the Phase 10 evidence gap with a durable ingestion
    // scenario. Retrieval algorithm identities remain independently pinned.
    evaluation_fixture_version: "phase10-governed-ingestion-fixtures-v1",
    tool_registry_version: "phase4-tool-registry-v2",
    agent_prompt_version: "agent-config-v7",
    model: "fake@1",
    model_parameters: { temperature: 0 },
    context_strategy_version: "phase2-context-plan-v1",
    memory_policy_version: "phase3-state-policy-v1",
    knowledge_pipeline_version: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
    embedding_model_version: PHASE_NINE_EMBEDDING_MODEL_VERSION,
    reranker_version: PHASE_NINE_RERANKER_VERSION,
    tool_versions: [
      "communications.send_email@1",
      "crm.create_task@1",
      "crm.update_contact_fields@1",
      "viewing.check_availability@1",
    ],
    judge_versions: ["kernel.trace-evidence-judge@2"],
  };
}

export async function captureKernelPhase5VersionMetadata(
  authorization: KernelEvaluationAuthorization,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EvaluationVersionMetadata> {
  const [revision, database] = await Promise.all([
    resolveKernelSourceRevision(env),
    readKernelDatabaseRuntimeVersion(authorization),
  ]);
  return buildKernelPhase5VersionMetadata({
    source_revision: revision,
    database,
  });
}

/**
 * Explicit metadata for database-independent unit evaluation only. The
 * database-backed suite replaces this with runtime-probed metadata.
 */
export const KERNEL_PHASE5_VERSION_METADATA: EvaluationVersionMetadata =
  buildKernelPhase5VersionMetadata({
    source_revision: "unit-fixture",
    database: {
      postgres_server_version: UNIT_DATABASE_VERSION,
      pgvector_extension_version: UNIT_DATABASE_VERSION,
    },
  });
