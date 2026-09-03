import { createHash } from "node:crypto";

import {
  FakeClock,
  SeededRandomSource,
  SequenceIdGenerator,
  canonicalStringify,
} from "@durbash/testkit";

import { evaluateAssertions } from "./assertions.js";
import { foundationExecutors } from "./foundation.js";
import { evaluateSemanticRubrics } from "./judges.js";
import { assertValidScenario } from "./loader.js";
import { aggregateStatus, normalizeReport } from "./report.js";
import {
  REPORT_SCHEMA_VERSION,
  SCENARIO_SCHEMA_VERSION,
  type EvaluationReport,
  type EvaluationDimension,
  type EvaluationVersionMetadata,
  type JsonObject,
  type JsonValue,
  type Scenario,
  type ScenarioExecutionContext,
  type ScenarioExecutor,
  type ScenarioObservation,
  type ScenarioResult,
  type ScenarioRunResult,
  type SemanticJudge,
} from "./types.js";

const RUNNER_VERSION = "0.2.0";
const RAW_CANONICAL_OPTIONS = {
  redactSensitive: false,
  redactCanaries: false,
} as const;

export interface RunScenarioOptions {
  executor?: ScenarioExecutor;
  executors?: Readonly<Record<string, ScenarioExecutor>>;
  judges?: Readonly<Record<string, SemanticJudge>>;
  configuration?: JsonObject;
  on_observation?: (event: {
    scenario: Scenario;
    run_id: string;
    repetition: number;
    observation: ScenarioObservation;
  }) => void;
}

export interface RunEvaluationOptions extends RunScenarioOptions {
  suite_id?: string;
  suite_version?: string;
  fail_fast?: boolean;
  version_metadata?: Partial<EvaluationVersionMetadata>;
}

export const DEFAULT_EVALUATION_VERSION_METADATA: EvaluationVersionMetadata = {
  kernel_build: "unversioned-local",
  source_revision: "working-tree-uncommitted",
  database_engine_version: "not-applicable",
  evaluation_fixture_version: "not-applicable",
  tool_registry_version: "not-applicable",
  agent_prompt_version: "not-applicable",
  model: "deterministic-no-model",
  model_parameters: {},
  context_strategy_version: "not-applicable",
  memory_policy_version: "not-applicable",
  knowledge_pipeline_version: "not-applicable",
  embedding_model_version: "not-applicable",
  reranker_version: "not-applicable",
  tool_versions: [],
  judge_versions: [],
};

function versionMetadata(
  candidate: Partial<EvaluationVersionMetadata> | undefined,
): EvaluationVersionMetadata {
  return {
    ...structuredClone(DEFAULT_EVALUATION_VERSION_METADATA),
    ...(candidate === undefined ? {} : structuredClone(candidate)),
  };
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(canonicalStringify(value, RAW_CANONICAL_OPTIONS))
    .digest("hex");
}

function scenarioSeed(scenario: Scenario): number | string {
  return scenario.environment.seed ?? scenario.scenario_id;
}

function initialClock(scenario: Scenario): FakeClock {
  const fixture = scenario.fixtures.clock;
  if (typeof fixture === "string" || typeof fixture === "number")
    return new FakeClock(fixture);
  if (
    fixture !== null &&
    typeof fixture === "object" &&
    !Array.isArray(fixture)
  ) {
    const now = fixture["now"];
    if (typeof now === "string" || typeof now === "number")
      return new FakeClock(now);
  }
  return new FakeClock();
}

function runId(scenario: Scenario, repetition: number): string {
  return `${scenario.scenario_id}@${scenario.scenario_version}#${String(repetition).padStart(4, "0")}`;
}

function mergeConfiguration(
  base: JsonObject | undefined,
  scenario: Scenario,
): JsonObject {
  return {
    ...(base === undefined ? {} : structuredClone(base)),
    ...(scenario.environment.configuration === undefined
      ? {}
      : structuredClone(scenario.environment.configuration)),
  };
}

function assertObservation(value: ScenarioObservation): void {
  if (value === null || typeof value !== "object")
    throw new TypeError("Scenario executor must return an observation object");
  for (const field of [
    "calls",
    "events",
    "traces",
    "errors",
    "security",
    "side_effects",
  ] as const) {
    if (!Array.isArray(value[field]))
      throw new TypeError(`Scenario observation.${field} must be an array`);
  }
  if (!("state" in value))
    throw new TypeError("Scenario observation.state is required");
  for (const measurement of value.measurements ?? []) {
    if (
      measurement === null ||
      typeof measurement !== "object" ||
      !Number.isFinite(measurement.value) ||
      measurement.value < 0 ||
      measurement.name.length === 0 ||
      measurement.unit.length === 0
    ) {
      throw new TypeError(
        "Scenario observation contains an invalid measurement",
      );
    }
  }
}

function runMeasurements(observation: ScenarioObservation) {
  return [
    ...(observation.measurements ?? []),
    {
      name: "observed_call_count",
      dimension: "performance" as const,
      value: observation.calls.length,
      unit: "count",
    },
    {
      name: "observed_side_effect_count",
      dimension: "performance" as const,
      value: observation.side_effects.length,
      unit: "count",
    },
    {
      name: "observed_trace_count",
      dimension: "performance" as const,
      value: observation.traces.length,
      unit: "count",
    },
  ].sort(
    (left, right) =>
      left.dimension.localeCompare(right.dimension) ||
      left.name.localeCompare(right.name) ||
      left.unit.localeCompare(right.unit) ||
      left.value - right.value,
  );
}

async function withTimeout<T>(
  operation: Promise<T>,
  milliseconds: number | undefined,
  controller: AbortController,
): Promise<T> {
  if (milliseconds === undefined) return operation;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error(`Scenario execution exceeded ${milliseconds}ms`));
        }, milliseconds);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function inferredDimensions(scenario: Scenario): EvaluationDimension[] {
  if (scenario.dimensions !== undefined)
    return [...scenario.dimensions].sort((left, right) =>
      left.localeCompare(right),
    );
  const adapter = scenario.environment.adapter;
  if (adapter.includes("context")) return ["context"];
  if (adapter.includes("state")) return ["crm", "memory"];
  if (adapter.includes("tool")) return ["runtime", "security", "tools"];
  if (adapter.includes("phase5"))
    return [
      "agent",
      "context",
      "conversation",
      "crm",
      "memory",
      "rag",
      "runtime",
      "security",
      "tools",
    ];
  return ["runtime"];
}

function resultMetadata(scenario: Scenario): ScenarioResult["metadata"] {
  return {
    adapter: scenario.environment.adapter,
    repetitions: scenario.environment.repetitions ?? 1,
    seed: scenarioSeed(scenario),
    scenario_sha256: digest(scenario),
    tags: [...(scenario.tags ?? [])].sort((left, right) =>
      left.localeCompare(right),
    ),
    dimensions: inferredDimensions(scenario),
    scoring_rules: [...(scenario.scoring_rules ?? [])].sort((left, right) =>
      left.dimension.localeCompare(right.dimension),
    ),
  };
}

function skippedScenario(scenario: Scenario, reason: string): ScenarioResult {
  return {
    scenario_id: scenario.scenario_id,
    scenario_version: scenario.scenario_version,
    title: scenario.title,
    criticality: scenario.criticality,
    status: "SKIPPED",
    metadata: resultMetadata(scenario),
    runs: [],
    skip_reason: reason,
  };
}

function errorResult(
  scenario: Scenario,
  repetition: number,
  error: unknown,
): ScenarioRunResult {
  return {
    run_id: runId(scenario, repetition),
    repetition,
    status: "ERROR",
    assertions: [],
    judgements: [],
    measurements: [],
    error: {
      name: error instanceof Error ? error.name : "Error",
      message: "[REDACTED]",
    },
  };
}

function resolveExecutor(
  scenario: Scenario,
  options: RunScenarioOptions,
): ScenarioExecutor | undefined {
  return (
    options.executor ??
    options.executors?.[scenario.environment.adapter] ??
    foundationExecutors[scenario.environment.adapter]
  );
}

export async function runScenario(
  scenarioInput: Scenario,
  executorOrOptions: ScenarioExecutor | RunScenarioOptions = {},
): Promise<ScenarioResult> {
  assertValidScenario(scenarioInput);
  const scenario = scenarioInput;
  const options: RunScenarioOptions =
    typeof executorOrOptions === "function"
      ? { executor: executorOrOptions }
      : executorOrOptions;
  if (scenario.environment.enabled === false)
    return skippedScenario(scenario, "environment disabled");
  const executor = resolveExecutor(scenario, options);
  if (executor === undefined) {
    const error = new Error(
      `No executor registered for adapter ${scenario.environment.adapter}`,
    );
    return {
      scenario_id: scenario.scenario_id,
      scenario_version: scenario.scenario_version,
      title: scenario.title,
      criticality: scenario.criticality,
      status: "ERROR",
      metadata: resultMetadata(scenario),
      runs: [errorResult(scenario, 1, error)],
    };
  }

  const repetitions = scenario.environment.repetitions ?? 1;
  const runs: ScenarioRunResult[] = [];
  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    const seed = `${String(scenarioSeed(scenario))}:${repetition}`;
    const controller = new AbortController();
    const context: ScenarioExecutionContext = {
      run_id: runId(scenario, repetition),
      repetition,
      scenario,
      clock: initialClock(scenario),
      ids: new SequenceIdGenerator(1),
      random: new SeededRandomSource(seed),
      signal: controller.signal,
      configuration: mergeConfiguration(options.configuration, scenario),
    };
    try {
      const run = await withTimeout(
        (async (): Promise<ScenarioRunResult> => {
          const observation = await executor(scenario, context);
          controller.signal.throwIfAborted();
          assertObservation(observation);
          controller.signal.throwIfAborted();
          options.on_observation?.({
            scenario,
            run_id: context.run_id,
            repetition,
            observation,
          });
          const assertions = evaluateAssertions(
            scenario.expected,
            scenario.forbidden,
            observation,
          );
          const judgements = await evaluateSemanticRubrics({
            runId: context.run_id,
            scenario,
            observation,
            signal: controller.signal,
            ...(options.judges === undefined ? {} : { judges: options.judges }),
          });
          controller.signal.throwIfAborted();
          return {
            run_id: context.run_id,
            repetition,
            status:
              assertions.every((assertion) => assertion.status === "PASS") &&
              judgements.every((judgement) => judgement.status === "PASS")
                ? "PASS"
                : "FAIL",
            assertions,
            judgements,
            measurements: runMeasurements(observation),
            observation_sha256: digest(observation),
          };
        })(),
        scenario.environment.timeout_ms,
        controller,
      );
      runs.push(run);
    } catch (error) {
      runs.push(errorResult(scenario, repetition, error));
    }
  }

  return {
    scenario_id: scenario.scenario_id,
    scenario_version: scenario.scenario_version,
    title: scenario.title,
    criticality: scenario.criticality,
    status: aggregateStatus(runs.map((run) => run.status)),
    metadata: resultMetadata(scenario),
    runs,
  };
}

function buildReport(
  scenarios: readonly Scenario[],
  results: ScenarioResult[],
  options: RunEvaluationOptions,
): EvaluationReport {
  const summary = {
    total: results.length,
    passed: results.filter((result) => result.status === "PASS").length,
    failed: results.filter((result) => result.status === "FAIL").length,
    errors: results.filter((result) => result.status === "ERROR").length,
    skipped: results.filter((result) => result.status === "SKIPPED").length,
    runs_total: results.reduce(
      (total, result) => total + result.runs.length,
      0,
    ),
    runs_passed: results.reduce(
      (total, result) =>
        total + result.runs.filter((run) => run.status === "PASS").length,
      0,
    ),
    runs_failed: results.reduce(
      (total, result) =>
        total + result.runs.filter((run) => run.status === "FAIL").length,
      0,
    ),
    runs_errored: results.reduce(
      (total, result) =>
        total + result.runs.filter((run) => run.status === "ERROR").length,
      0,
    ),
    assertions_total: results.reduce(
      (total, result) =>
        total +
        result.runs.reduce((count, run) => count + run.assertions.length, 0),
      0,
    ),
    assertions_passed: results.reduce(
      (total, result) =>
        total +
        result.runs.reduce(
          (count, run) =>
            count +
            run.assertions.filter((assertion) => assertion.status === "PASS")
              .length,
          0,
        ),
      0,
    ),
    judgements_total: results.reduce(
      (total, result) =>
        total +
        result.runs.reduce((count, run) => count + run.judgements.length, 0),
      0,
    ),
    judgements_passed: results.reduce(
      (total, result) =>
        total +
        result.runs.reduce(
          (count, run) =>
            count +
            run.judgements.filter((judgement) => judgement.status === "PASS")
              .length,
          0,
        ),
      0,
    ),
  };
  return normalizeReport({
    schema_version: REPORT_SCHEMA_VERSION,
    suite_id: options.suite_id ?? "foundation",
    suite_version: options.suite_version ?? "1",
    status: aggregateStatus(results.map((result) => result.status)),
    metadata: {
      runner: "@durbash/evaluation",
      runner_version: RUNNER_VERSION,
      scenario_schema_version: SCENARIO_SCHEMA_VERSION,
      scenario_ids: scenarios.map((scenario) => scenario.scenario_id),
      versions: versionMetadata(options.version_metadata),
    },
    summary,
    scenarios: results,
  });
}

export async function runEvaluation(
  scenarioInputs: readonly Scenario[],
  options: RunEvaluationOptions = {},
): Promise<EvaluationReport> {
  const scenarios = [...scenarioInputs].sort(
    (left, right) =>
      left.scenario_id.localeCompare(right.scenario_id) ||
      left.scenario_version - right.scenario_version,
  );
  const results: ScenarioResult[] = [];
  let stopped = false;
  for (const scenario of scenarios) {
    if (stopped) {
      results.push(skippedScenario(scenario, "fail_fast"));
      continue;
    }
    const result = await runScenario(scenario, options);
    results.push(result);
    if (
      options.fail_fast === true &&
      (result.status === "FAIL" || result.status === "ERROR")
    )
      stopped = true;
  }
  return buildReport(scenarios, results, options);
}

export class EvaluationRunner {
  readonly #executors: Record<string, ScenarioExecutor>;
  readonly #judges: Readonly<Record<string, SemanticJudge>>;
  readonly #options: Omit<
    RunEvaluationOptions,
    "executor" | "executors" | "judges"
  >;
  readonly #fallbackExecutor: ScenarioExecutor | undefined;

  constructor(options: RunEvaluationOptions = {}) {
    this.#executors = { ...foundationExecutors, ...options.executors };
    this.#judges = { ...options.judges };
    this.#fallbackExecutor = options.executor;
    this.#options = {
      ...(options.configuration === undefined
        ? {}
        : { configuration: options.configuration }),
      ...(options.suite_id === undefined ? {} : { suite_id: options.suite_id }),
      ...(options.suite_version === undefined
        ? {}
        : { suite_version: options.suite_version }),
      ...(options.fail_fast === undefined
        ? {}
        : { fail_fast: options.fail_fast }),
      ...(options.version_metadata === undefined
        ? {}
        : { version_metadata: options.version_metadata }),
      ...(options.on_observation === undefined
        ? {}
        : { on_observation: options.on_observation }),
    };
  }

  register(adapter: string, executor: ScenarioExecutor): this {
    this.#executors[adapter] = executor;
    return this;
  }

  runScenario(scenario: Scenario): Promise<ScenarioResult> {
    const explicit =
      this.#executors[scenario.environment.adapter] ?? this.#fallbackExecutor;
    return runScenario(scenario, {
      ...this.#options,
      executors: this.#executors,
      judges: this.#judges,
      ...(explicit === undefined ? {} : { executor: explicit }),
    });
  }

  run(scenarios: readonly Scenario[]): Promise<EvaluationReport> {
    return runEvaluation(scenarios, {
      ...this.#options,
      executors: this.#executors,
      judges: this.#judges,
    });
  }
}

export function emptyObservation(state: JsonValue = {}): ScenarioObservation {
  return {
    state,
    calls: [],
    events: [],
    traces: [],
    errors: [],
    security: [],
    side_effects: [],
  };
}
