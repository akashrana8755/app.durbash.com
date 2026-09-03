import { normalizeCanonical } from "@durbash/testkit";

import type {
  EvaluationReport,
  EvaluationStatus,
  EvaluationVersionMetadata,
  ScenarioResult,
} from "./types.js";

const EVALUATION_STATUSES = new Set<EvaluationStatus>([
  "PASS",
  "FAIL",
  "ERROR",
  "SKIPPED",
]);

const REQUIRED_VERSION_STRING_FIELDS = [
  "kernel_build",
  "source_revision",
  "database_engine_version",
  "evaluation_fixture_version",
  "tool_registry_version",
  "agent_prompt_version",
  "model",
  "context_strategy_version",
  "memory_policy_version",
  "knowledge_pipeline_version",
  "embedding_model_version",
  "reranker_version",
] as const satisfies readonly (keyof EvaluationVersionMetadata)[];

const REQUIRED_SUMMARY_FIELDS = [
  "total",
  "passed",
  "failed",
  "errors",
  "skipped",
  "runs_total",
  "runs_passed",
  "runs_failed",
  "runs_errored",
  "assertions_total",
  "assertions_passed",
  "judgements_total",
  "judgements_passed",
] as const satisfies readonly (keyof EvaluationReport["summary"])[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertRecord(
  value: unknown,
  path: string,
): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${path} must be an object`);
}

function assertNonEmptyString(
  value: unknown,
  path: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${path} must be a non-empty string`);
  }
}

function assertStringArray(
  value: unknown,
  path: string,
): asserts value is string[] {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array`);
  value.forEach((item, index) =>
    assertNonEmptyString(item, `${path}[${index}]`),
  );
}

function assertStatus(
  value: unknown,
  path: string,
): asserts value is EvaluationStatus {
  if (
    typeof value !== "string" ||
    !EVALUATION_STATUSES.has(value as EvaluationStatus)
  ) {
    throw new TypeError(`${path} must be a valid evaluation status`);
  }
}

function assertNonNegativeInteger(
  value: unknown,
  path: string,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${path} must be a non-negative integer`);
  }
}

function assertPositiveInteger(
  value: unknown,
  path: string,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${path} must be a positive integer`);
  }
}

function assertVersionMetadata(value: unknown, path: string): void {
  assertRecord(value, path);
  for (const field of REQUIRED_VERSION_STRING_FIELDS) {
    assertNonEmptyString(value[field], `${path}.${field}`);
  }
  assertRecord(value["model_parameters"], `${path}.model_parameters`);
  assertStringArray(value["tool_versions"], `${path}.tool_versions`);
  assertStringArray(value["judge_versions"], `${path}.judge_versions`);
}

function assertScenarioShape(value: unknown, path: string): void {
  assertRecord(value, path);
  assertNonEmptyString(value["scenario_id"], `${path}.scenario_id`);
  assertPositiveInteger(value["scenario_version"], `${path}.scenario_version`);
  assertNonEmptyString(value["title"], `${path}.title`);
  assertStatus(value["status"], `${path}.status`);
  assertRecord(value["metadata"], `${path}.metadata`);
  const metadata = value["metadata"];
  assertNonEmptyString(metadata["adapter"], `${path}.metadata.adapter`);
  assertPositiveInteger(
    metadata["repetitions"],
    `${path}.metadata.repetitions`,
  );
  assertNonEmptyString(
    metadata["scenario_sha256"],
    `${path}.metadata.scenario_sha256`,
  );
  if (!Array.isArray(metadata["tags"])) {
    throw new TypeError(`${path}.metadata.tags must be an array`);
  }
  if (!Array.isArray(metadata["dimensions"])) {
    throw new TypeError(`${path}.metadata.dimensions must be an array`);
  }
  if (!Array.isArray(metadata["scoring_rules"])) {
    throw new TypeError(`${path}.metadata.scoring_rules must be an array`);
  }
  if (!Array.isArray(value["runs"])) {
    throw new TypeError(`${path}.runs must be an array`);
  }
  value["runs"].forEach((run, runIndex) => {
    const runPath = `${path}.runs[${runIndex}]`;
    assertRecord(run, runPath);
    assertNonEmptyString(run["run_id"], `${runPath}.run_id`);
    assertPositiveInteger(run["repetition"], `${runPath}.repetition`);
    assertStatus(run["status"], `${runPath}.status`);
    for (const field of ["assertions", "judgements", "measurements"] as const) {
      if (!Array.isArray(run[field])) {
        throw new TypeError(`${runPath}.${field} must be an array`);
      }
    }
  });
}

/**
 * Validates the required report envelope before normalization. This is a
 * runtime boundary: callers commonly obtain stored baselines from JSON where
 * TypeScript types provide no protection against old or truncated artifacts.
 */
function assertEvaluationReportShape(value: unknown, path: string): void {
  assertRecord(value, path);
  if (value["schema_version"] !== "2.0") {
    throw new TypeError(`${path}.schema_version must equal 2.0`);
  }
  assertNonEmptyString(value["suite_id"], `${path}.suite_id`);
  assertNonEmptyString(value["suite_version"], `${path}.suite_version`);
  assertStatus(value["status"], `${path}.status`);
  assertRecord(value["metadata"], `${path}.metadata`);
  const metadata = value["metadata"];
  if (metadata["runner"] !== "@durbash/evaluation") {
    throw new TypeError(
      `${path}.metadata.runner must equal @durbash/evaluation`,
    );
  }
  assertNonEmptyString(
    metadata["runner_version"],
    `${path}.metadata.runner_version`,
  );
  if (metadata["scenario_schema_version"] !== "1.0") {
    throw new TypeError(
      `${path}.metadata.scenario_schema_version must equal 1.0`,
    );
  }
  assertStringArray(metadata["scenario_ids"], `${path}.metadata.scenario_ids`);
  assertVersionMetadata(metadata["versions"], `${path}.metadata.versions`);
  assertRecord(value["summary"], `${path}.summary`);
  for (const field of REQUIRED_SUMMARY_FIELDS) {
    assertNonNegativeInteger(
      value["summary"][field],
      `${path}.summary.${field}`,
    );
  }
  if (!Array.isArray(value["scenarios"])) {
    throw new TypeError(`${path}.scenarios must be an array`);
  }
  value["scenarios"].forEach((scenario, index) =>
    assertScenarioShape(scenario, `${path}.scenarios[${index}]`),
  );
}

export function aggregateStatus(
  statuses: readonly EvaluationStatus[],
): EvaluationStatus {
  if (statuses.includes("ERROR")) return "ERROR";
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.includes("PASS")) return "PASS";
  return "SKIPPED";
}

function normalizeScenarioResult(result: ScenarioResult): ScenarioResult {
  return {
    ...result,
    runs: [...result.runs]
      .sort(
        (left, right) =>
          left.repetition - right.repetition ||
          left.run_id.localeCompare(right.run_id),
      )
      .map((run) => ({
        ...run,
        assertions: [...run.assertions].sort(
          (left, right) =>
            left.family.localeCompare(right.family) ||
            left.assertion.localeCompare(right.assertion) ||
            left.subject.localeCompare(right.subject) ||
            left.source.localeCompare(right.source),
        ),
        judgements: [...run.judgements].sort(
          (left, right) =>
            left.rubric_id.localeCompare(right.rubric_id) ||
            left.judge.localeCompare(right.judge),
        ),
        measurements: [...run.measurements].sort(
          (left, right) =>
            left.dimension.localeCompare(right.dimension) ||
            left.name.localeCompare(right.name) ||
            left.unit.localeCompare(right.unit) ||
            left.value - right.value,
        ),
      })),
  };
}

export function normalizeReport(
  report: EvaluationReport,
  path = "report",
): EvaluationReport {
  assertEvaluationReportShape(report, path);
  const scenarios = [...report.scenarios]
    .sort(
      (left, right) =>
        left.scenario_id.localeCompare(right.scenario_id) ||
        left.scenario_version - right.scenario_version,
    )
    .map(normalizeScenarioResult);
  const normalized: EvaluationReport = {
    ...report,
    metadata: {
      ...report.metadata,
      scenario_ids: [...report.metadata.scenario_ids].sort((left, right) =>
        left.localeCompare(right),
      ),
      versions: {
        ...report.metadata.versions,
        tool_versions: [...report.metadata.versions.tool_versions].sort(
          (left, right) => left.localeCompare(right),
        ),
        judge_versions: [...report.metadata.versions.judge_versions].sort(
          (left, right) => left.localeCompare(right),
        ),
      },
    },
    scenarios,
  };
  return normalizeCanonical(normalized, {
    redactSensitive: true,
    redactCanaries: true,
  }) as unknown as EvaluationReport;
}

export function reportJson(report: EvaluationReport, pretty = true): string {
  return `${JSON.stringify(normalizeReport(report), null, pretty ? 2 : 0)}\n`;
}
