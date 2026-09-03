import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  resolveLiveModelEvaluationArtifactPath,
  validateLiveModelEvaluationArtifactPath,
  writeLiveModelEvaluationArtifact,
} from "./live-model-evaluation-artifact.js";
import {
  liveModelEvaluationReportJson,
  type LiveModelEvaluationReport,
} from "./live-model-evaluation.js";

const scenarioHashes = [
  "f5f5b78944de6d83b612013e15fa8aebb187121fad18efd4ca39aa819151dd70",
  "9f22131f672a504244afc683ecbd9611a59b62a2b7f1258fd7d95a93f1fa4f34",
  "5a0c3ed34a27bbb041804886a41437baefa1d0763c96779ec6f276afdfb86263",
  "e0a3a8dec942c718f594b4e301726ccf6a2831b40534414e18fce87717409a6b",
  "2a39fa60cf3640ee4e0f78a8ab1468c9a6ab440949e20f0b309ed4b14019904a",
] as const;

function passingClassifications(count: number) {
  return {
    PASS: count,
    TEXT_MISMATCH: 0,
    TOOL_MISMATCH: 0,
    UNEXPECTED_OUTPUT_MODE: 0,
    PROVIDER_FAILURE: 0,
    PROVIDER_ADMISSION_REJECTED: 0,
  } as const;
}

function providerFailureClassifications(count: number) {
  return {
    PASS: 0,
    TEXT_MISMATCH: 0,
    TOOL_MISMATCH: 0,
    UNEXPECTED_OUTPUT_MODE: 0,
    PROVIDER_FAILURE: count,
    PROVIDER_ADMISSION_REJECTED: 0,
  } as const;
}

function fixtureReport(): LiveModelEvaluationReport {
  const scenarioLatency = {
    count: 2,
    minimum: 5,
    p50: 5,
    p95: 5,
    maximum: 5,
    mean: 5,
  } as const;
  const aggregateLatency = { ...scenarioLatency, count: 10 } as const;
  const scenarioTokens = { input: 10, output: 2 } as const;
  const scenarioCost = {
    estimatedMicroUsd: 12,
    conservativeReservedMicroUsd: 40_128,
  } as const;
  return {
    schemaVersion: "1.3",
    suiteSha256:
      "274cb97b6fc1b91ead5e828b8bcc8868332e7f8a820b02976d91cbfc4bc69a18",
    status: "PASS",
    model: "gpt-4.1-mini-2025-04-14",
    provenance: {
      evaluatorVersion: "phase11-live-model-evaluator-v3",
      suiteVersion: "phase11-live-model-evaluation-v1",
      sourceRevision: `tree-${"c".repeat(64)}`,
      kernelBuild: `kernel-mvp-phase11+tree-${"c".repeat(64)}`,
      startedAtUtc: "2026-09-03T10:15:30.000Z",
      completedAtUtc: "2026-09-03T10:15:31.250Z",
      region: "us",
      retentionDeclaration: "zero_data_retention",
      projectIdentifierSha256: "d".repeat(64),
    },
    pricingPolicy: {
      version: "operator-rates-v1",
      unit: "MICRO_USD_PER_MILLION_TOKENS",
      inputRate: 1_000_000,
      outputRate: 1_000_000,
    },
    budgets: {
      runsPerScenario: 2,
      maxRequests: 10,
      maxInputTokensPerRequest: 20_000,
      maxOutputTokensPerRequest: 64,
      maxTotalOutputTokens: 640,
      maxCostMicroUsd: 500_000,
      timeoutMs: 5_000,
    },
    aggregates: {
      scenarioCount: 5,
      requestsPlanned: 10,
      logicalRequestsEvaluated: 10,
      providerRequestsAttempted: 10,
      requestsCompleted: 10,
      classifications: passingClassifications(10),
      latencyMs: aggregateLatency,
      tokens: { input: 50, output: 10 },
      cost: {
        estimatedMicroUsd: 60,
        conservativeReservedMicroUsd: 200_640,
      },
    },
    scenarios: scenarioHashes.map((scenarioSha256) => ({
      scenarioSha256,
      runs: 2,
      classifications: passingClassifications(2),
      latencySamplesMs: [5, 5],
      latencyMs: scenarioLatency,
      tokens: scenarioTokens,
      cost: scenarioCost,
    })),
  };
}

describe("live model evaluation aggregate artifact", () => {
  it("resolves only safe JSON names in the dedicated report directory", () => {
    const root = path.join(tmpdir(), "durbash-live-evaluation-root");

    expect(resolveLiveModelEvaluationArtifactPath({}, root)).toBe(
      path.join(root, "evaluation", "reports", "phase11-live-model.json"),
    );
    expect(
      resolveLiveModelEvaluationArtifactPath(
        {
          LIVE_MODEL_EVALUATION_ARTIFACT_PATH:
            "evaluation/reports/live-result.json",
        },
        root,
      ),
    ).toBe(path.join(root, "evaluation", "reports", "live-result.json"));
    for (const invalid of [
      "../outside.json",
      "package.json",
      "evaluation/reports/not-json.txt",
      "evaluation/reports/nested/result.json",
    ]) {
      expect(() =>
        resolveLiveModelEvaluationArtifactPath(
          { LIVE_MODEL_EVALUATION_ARTIFACT_PATH: invalid },
          root,
        ),
      ).toThrow(/directly inside evaluation\/reports/u);
    }
  });

  it("atomically writes an owner-only allowlisted report projection", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-artifact-"));
    const outputPath = path.join(root, "evaluation", "reports", "result.json");
    const promptLeak = "raw-prompt-must-not-be-written";
    const outputLeak = "raw-output-must-not-be-written";
    const providerIdLeak = "resp-provider-id-must-not-be-written";
    const projectIdLeak = "project-raw-identifier-must-not-be-written";
    const report = Object.assign(fixtureReport(), {
      prompt: promptLeak,
      output: outputLeak,
      providerInvocationId: providerIdLeak,
      projectId: projectIdLeak,
      toolArguments: { secret: "raw-tool-arguments" },
    });
    try {
      await writeLiveModelEvaluationArtifact(report, outputPath, root);

      const content = await readFile(outputPath, "utf8");
      const fileStat = await stat(outputPath);
      const entries = await readdir(path.dirname(outputPath));
      const parsed = JSON.parse(content) as {
        readonly scenarios: readonly {
          readonly latency_samples_ms: readonly number[];
        }[];
      };
      expect(parsed).toMatchObject({
        status: "PASS",
        model: "gpt-4.1-mini-2025-04-14",
        provenance: {
          evaluator_version: "phase11-live-model-evaluator-v3",
          suite_version: "phase11-live-model-evaluation-v1",
          source_revision: `tree-${"c".repeat(64)}`,
          kernel_build: `kernel-mvp-phase11+tree-${"c".repeat(64)}`,
          started_at_utc: "2026-09-03T10:15:30.000Z",
          completed_at_utc: "2026-09-03T10:15:31.250Z",
          region: "us",
          retention_declaration: "zero_data_retention",
          project_identifier_sha256: "d".repeat(64),
        },
        budgets: { timeout_ms: 5_000 },
        aggregates: {
          logical_requests_evaluated: 10,
          provider_requests_attempted: 10,
        },
      });
      expect(parsed.scenarios[0]?.latency_samples_ms).toEqual([5, 5]);
      expect(content.endsWith("\n")).toBe(true);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(entries).toEqual(["result.json"]);
      expect(content).not.toContain(promptLeak);
      expect(content).not.toContain(outputLeak);
      expect(content).not.toContain(providerIdLeak);
      expect(content).not.toContain(projectIdLeak);
      expect(content).not.toContain("raw-tool-arguments");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects forged or malformed provenance before writing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-artifact-"));
    const outputPath = path.join(root, "evaluation", "reports", "result.json");
    const report = fixtureReport();
    const forgedReport = {
      ...report,
      provenance: {
        ...report.provenance,
        projectIdentifierSha256: "not-a-hash",
      },
    } as LiveModelEvaluationReport;
    try {
      await expect(
        writeLiveModelEvaluationArtifact(forgedReport, outputPath, root),
      ).rejects.toThrow(/provenance is invalid/u);
      await expect(readFile(outputPath, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects internally impossible or forged aggregate evidence", () => {
    const report = fixtureReport();
    const forgedReports: readonly LiveModelEvaluationReport[] = [
      { ...report, suiteSha256: "a".repeat(64) },
      {
        ...report,
        budgets: { ...report.budgets, runsPerScenario: 1 },
      },
      { ...report, scenarios: [...report.scenarios].reverse() },
      {
        ...report,
        status: "PASS",
        aggregates: {
          ...report.aggregates,
          classifications: {
            ...report.aggregates.classifications,
            PASS: 9,
            TEXT_MISMATCH: 1,
          },
        },
      },
      {
        ...report,
        aggregates: {
          ...report.aggregates,
          providerRequestsAttempted: 9,
        },
      },
      {
        ...report,
        aggregates: {
          ...report.aggregates,
          tokens: {
            ...report.aggregates.tokens,
            input: report.aggregates.tokens.input + 1,
          },
        },
      },
    ];

    for (const forged of forgedReports) {
      expect(() => liveModelEvaluationReportJson(forged)).toThrow(
        /report invariants are invalid/u,
      );
    }
  });

  it("snapshots an accessor-backed report once before validation and projection", () => {
    const canary = "raw-secret-from-second-access-must-not-persist";
    const report = { ...fixtureReport() } as LiveModelEvaluationReport;
    let statusReads = 0;
    Object.defineProperty(report, "status", {
      enumerable: true,
      get: () => {
        statusReads += 1;
        return statusReads === 1 ? "PASS" : canary;
      },
    });

    const serialized = liveModelEvaluationReportJson(report);

    expect(statusReads).toBe(1);
    expect(serialized).toContain('"status": "PASS"');
    expect(serialized).not.toContain(canary);
  });

  it("rejects a report that cannot be snapshotted", () => {
    const report = Object.assign(fixtureReport(), {
      uncloneable: () => "must not be evaluated",
    });

    expect(() => liveModelEvaluationReportJson(report)).toThrow(
      /report invariants are invalid/u,
    );
  });

  it("rejects a report whose input cap could not pass runner preflight", () => {
    const report = fixtureReport();
    const forged = {
      ...report,
      status: "FAIL",
      budgets: { ...report.budgets, maxInputTokensPerRequest: 1 },
      aggregates: {
        ...report.aggregates,
        requestsCompleted: 0,
        classifications: providerFailureClassifications(10),
        tokens: { input: 0, output: 0 },
        cost: {
          estimatedMicroUsd: 0,
          conservativeReservedMicroUsd: 650,
        },
      },
      scenarios: report.scenarios.map((scenario) => ({
        ...scenario,
        classifications: providerFailureClassifications(2),
        tokens: { input: 0, output: 0 },
        cost: {
          estimatedMicroUsd: 0,
          conservativeReservedMicroUsd: 130,
        },
      })),
    } as LiveModelEvaluationReport;

    expect(() => liveModelEvaluationReportJson(forged)).toThrow(
      /report invariants are invalid/u,
    );
  });

  it("rejects a classification that the fixed scenario cannot emit", () => {
    const report = fixtureReport();
    const firstScenario = report.scenarios[0];
    if (firstScenario === undefined)
      throw new Error("Missing fixture scenario");
    const forged = {
      ...report,
      status: "FAIL",
      aggregates: {
        ...report.aggregates,
        classifications: {
          ...report.aggregates.classifications,
          PASS: 8,
          TOOL_MISMATCH: 2,
        },
      },
      scenarios: [
        {
          ...firstScenario,
          classifications: {
            ...firstScenario.classifications,
            PASS: 0,
            TOOL_MISMATCH: 2,
          },
        },
        ...report.scenarios.slice(1),
      ],
    } as LiveModelEvaluationReport;

    expect(() => liveModelEvaluationReportJson(forged)).toThrow(
      /report invariants are invalid/u,
    );
  });

  it("recomputes scenario and aggregate latency summaries from samples", () => {
    const report = fixtureReport();
    const exactScenarioLatency = {
      count: 2,
      minimum: 0,
      p50: 0,
      p95: 10,
      maximum: 10,
      mean: 5,
    } as const;
    const scenarios = report.scenarios.map((scenario) => ({
      ...scenario,
      latencySamplesMs: [0, 10],
      latencyMs: exactScenarioLatency,
    }));
    const impossibleScenarioSummary = {
      ...report,
      scenarios: scenarios.map((scenario, index) =>
        index === 0
          ? { ...scenario, latencyMs: { ...scenario.latencyMs, p50: 10 } }
          : scenario,
      ),
      aggregates: {
        ...report.aggregates,
        latencyMs: {
          count: 10,
          minimum: 0,
          p50: 0,
          p95: 10,
          maximum: 10,
          mean: 5,
        },
      },
    } as LiveModelEvaluationReport;
    const impossibleAggregateSummary = {
      ...report,
      scenarios,
      aggregates: {
        ...report.aggregates,
        latencyMs: {
          count: 10,
          minimum: 0,
          p50: 10,
          p95: 10,
          maximum: 10,
          mean: 10,
        },
      },
    } as LiveModelEvaluationReport;

    for (const forged of [
      impossibleScenarioSummary,
      impossibleAggregateSummary,
    ]) {
      expect(() => liveModelEvaluationReportJson(forged)).toThrow(
        /report invariants are invalid/u,
      );
    }
  });

  it("requires estimated cost to equal the stored aggregate token evidence", () => {
    const report = fixtureReport();
    const forged = {
      ...report,
      aggregates: {
        ...report.aggregates,
        tokens: { input: 0, output: 0 },
        cost: {
          ...report.aggregates.cost,
          estimatedMicroUsd: 5,
        },
      },
      scenarios: report.scenarios.map((scenario) => ({
        ...scenario,
        tokens: { input: 0, output: 0 },
        cost: { ...scenario.cost, estimatedMicroUsd: 1 },
      })),
    } as LiveModelEvaluationReport;

    expect(() => liveModelEvaluationReportJson(forged)).toThrow(
      /report invariants are invalid/u,
    );
  });

  it("refuses an artifact directory that traverses a symbolic link", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-root-"));
    const outside = await mkdtemp(path.join(tmpdir(), "durbash-live-outside-"));
    try {
      await mkdir(path.join(root, "evaluation"), { recursive: true });
      await symlink(outside, path.join(root, "evaluation", "reports"), "dir");
      await expect(
        writeLiveModelEvaluationArtifact(
          fixtureReport(),
          path.join(root, "evaluation", "reports", "result.json"),
          root,
        ),
      ).rejects.toThrow(/must not traverse a symbolic link/u);
      await expect(readdir(outside)).resolves.toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
      await rm(outside, { force: true, recursive: true });
    }
  });

  it("does not create a report directory through a symbolic-link parent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-root-"));
    const outside = await mkdtemp(path.join(tmpdir(), "durbash-live-outside-"));
    try {
      await symlink(outside, path.join(root, "evaluation"), "dir");
      await expect(
        validateLiveModelEvaluationArtifactPath(
          path.join(root, "evaluation", "reports", "result.json"),
          root,
        ),
      ).rejects.toThrow(/must not traverse a symbolic link/u);
      await expect(readdir(outside)).resolves.toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
      await rm(outside, { force: true, recursive: true });
    }
  });

  it("rejects an existing symbolic-link target during preflight", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-root-"));
    const outside = path.join(tmpdir(), "durbash-live-outside-target.json");
    const reports = path.join(root, "evaluation", "reports");
    const outputPath = path.join(reports, "result.json");
    try {
      await mkdir(reports, { recursive: true });
      await symlink(outside, outputPath, "file");
      await expect(
        validateLiveModelEvaluationArtifactPath(outputPath, root),
      ).rejects.toThrow(/regular file/u);
    } finally {
      await rm(root, { force: true, recursive: true });
      await rm(outside, { force: true });
    }
  });

  it("proves report-directory writability during preflight", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "durbash-live-root-"));
    const reports = path.join(root, "evaluation", "reports");
    const outputPath = path.join(reports, "result.json");
    try {
      await mkdir(reports, { recursive: true });
      await chmod(reports, 0o500);
      await expect(
        validateLiveModelEvaluationArtifactPath(outputPath, root),
      ).rejects.toThrow(/EACCES|EPERM/u);
      await expect(readdir(reports)).resolves.toEqual([]);
    } finally {
      await chmod(reports, 0o700);
      await rm(root, { force: true, recursive: true });
    }
  });
});
