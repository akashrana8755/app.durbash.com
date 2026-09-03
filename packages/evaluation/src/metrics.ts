import type {
  AssertionFamily,
  AssertionResult,
  EvaluationDimension,
  EvaluationReport,
  ObservedMeasurement,
  ScenarioResult,
  ScenarioRunResult,
  SemanticJudgementResult,
  SemanticRubricDimension,
} from "./types.js";

export const KERNEL_EVALUATION_DIMENSIONS = [
  "crm",
  "memory",
  "rag",
  "context",
  "tools",
  "agent",
] as const;

export type KernelEvaluationDimension =
  (typeof KERNEL_EVALUATION_DIMENSIONS)[number];

export const EVALUATION_ASSERTION_FAMILIES = [
  "state",
  "call",
  "event",
  "trace",
  "error",
  "security",
  "side_effect",
] as const satisfies readonly AssertionFamily[];

export interface DeterministicRate {
  readonly assessed: number;
  readonly passed: number;
  readonly failed: number;
  /** Null means that no assertions were assessed. */
  readonly pass_rate: number | null;
}

export interface AssertionFamilyMetric extends DeterministicRate {
  readonly family: AssertionFamily;
}

export interface DimensionMetric extends DeterministicRate {
  readonly dimension: KernelEvaluationDimension;
}

export interface ScenarioDimensionMetrics {
  readonly scenario_id: string;
  readonly dimensions: Readonly<
    Record<KernelEvaluationDimension, DimensionMetric>
  >;
  readonly weighted_score: number | null;
  readonly required_dimensions_passed: boolean;
}

export interface ScenarioRunStatistics {
  readonly scenario_id: string;
  readonly configured_repetitions: number;
  readonly observed_runs: number;
  readonly passed_runs: number;
  readonly failed_runs: number;
  readonly error_runs: number;
  readonly success_rate: number | null;
  /** PASS and FAIL both count as completed; ERROR does not. */
  readonly completion_rate: number | null;
  /** Share of runs having the most common structured outcome signature. */
  readonly stability_rate: number | null;
  readonly unique_outcomes: number;
  /** Null means that no runs were observed. */
  readonly stable: boolean | null;
}

export interface RepeatedRunStatistics {
  readonly configured_runs: number;
  readonly observed_runs: number;
  readonly passed_runs: number;
  readonly failed_runs: number;
  readonly error_runs: number;
  readonly success_rate: number | null;
  readonly completion_rate: number | null;
  readonly repeated_scenarios: number;
  readonly stable_repeated_scenarios: number;
  readonly unstable_repeated_scenarios: number;
  /** Share of repeated scenarios whose structured run outcomes were stable. */
  readonly scenario_stability_rate: number | null;
  readonly scenarios: readonly ScenarioRunStatistics[];
}

export interface EvaluationMetrics {
  readonly assertion_families: Readonly<
    Record<AssertionFamily, AssertionFamilyMetric>
  >;
  readonly dimensions: Readonly<
    Record<KernelEvaluationDimension, DimensionMetric>
  >;
  readonly scenario_dimensions: readonly ScenarioDimensionMetrics[];
  readonly semantic_rubrics: Readonly<
    Record<SemanticRubricDimension, SemanticRubricMetric>
  >;
  readonly measurements: readonly MeasurementMetric[];
  readonly scores: EvaluationScoreSummary;
  readonly repeated_runs: RepeatedRunStatistics;
}

export interface SemanticRubricMetric extends DeterministicRate {
  readonly dimension: SemanticRubricDimension;
  readonly mean_score: number | null;
}

export interface MeasurementMetric {
  readonly dimension: EvaluationDimension;
  readonly name: string;
  readonly unit: string;
  readonly count: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly mean: number;
  readonly sum: number;
}

export interface EvaluationScoreSummary {
  readonly task_success: number;
  readonly quality: number;
  readonly subsystem_scores: Readonly<
    Record<KernelEvaluationDimension, number>
  >;
}

export type AssertionDimensionClassifier = (
  assertion: AssertionResult,
) => KernelEvaluationDimension;

export interface EvaluationMetricOptions {
  readonly classify_dimension?: AssertionDimensionClassifier;
}

interface MutableRate {
  assessed: number;
  passed: number;
  failed: number;
}

const SUBJECT_DIMENSIONS: Readonly<Record<string, KernelEvaluationDimension>> =
  {
    crm: "crm",
    contact: "crm",
    contacts: "crm",
    lead: "crm",
    leads: "crm",
    opportunity: "crm",
    opportunities: "crm",
    memory: "memory",
    memories: "memory",
    rag: "rag",
    knowledge: "rag",
    retrieval: "rag",
    source: "rag",
    sources: "rag",
    chunk: "rag",
    chunks: "rag",
    citation: "rag",
    citations: "rag",
    groundedness: "rag",
    context: "context",
    planner: "context",
    composer: "context",
    reference: "context",
    resolution: "context",
    tool: "tools",
    tools: "tools",
    execution: "tools",
    authorization: "tools",
    approval: "tools",
    agent: "agent",
    runtime: "agent",
    conversation: "agent",
    response: "agent",
    output: "agent",
    handoff: "agent",
    takeover: "agent",
  };

const DECLARED_DIMENSIONS: Readonly<
  Record<EvaluationDimension, KernelEvaluationDimension>
> = {
  conversation: "agent",
  agent: "agent",
  context: "context",
  crm: "crm",
  memory: "memory",
  rag: "rag",
  tools: "tools",
  runtime: "agent",
  security: "tools",
  performance: "agent",
};

/**
 * Maps the scenario contract's public dimensions onto the six stable kernel
 * metric dimensions. Release gates use this same mapping when enforcing
 * scenario-level scoring rules.
 */
export function mapEvaluationDimensionToKernelDimension(
  dimension: EvaluationDimension,
): KernelEvaluationDimension {
  return DECLARED_DIMENSIONS[dimension];
}

function emptyRate(): MutableRate {
  return { assessed: 0, passed: 0, failed: 0 };
}

function roundedRate(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return Number((numerator / denominator).toFixed(6));
}

function rounded(value: number): number {
  return Number(value.toFixed(6));
}

function finishRate(rate: MutableRate): DeterministicRate {
  return {
    assessed: rate.assessed,
    passed: rate.passed,
    failed: rate.failed,
    pass_rate: roundedRate(rate.passed, rate.assessed),
  };
}

function recordAssertion(rate: MutableRate, assertion: AssertionResult): void {
  rate.assessed += 1;
  if (assertion.status === "PASS") rate.passed += 1;
  else rate.failed += 1;
}

function assertionResults(
  scenarios: readonly ScenarioResult[],
): readonly AssertionResult[] {
  return scenarios.flatMap((scenario) =>
    scenario.runs.flatMap((run) => run.assertions),
  );
}

/**
 * Assigns an assertion to exactly one kernel subsystem. An explicit scenario
 * dimension is authoritative. Otherwise, call and side-effect assertions are
 * Tool metrics even when a tool mutates CRM; remaining assertions use subject
 * namespace tokens and then fall back to Agent.
 */
export function classifyAssertionDimension(
  assertion: AssertionResult,
): KernelEvaluationDimension {
  if (assertion.dimension !== undefined)
    return mapEvaluationDimensionToKernelDimension(assertion.dimension);
  if (assertion.family === "call" || assertion.family === "side_effect")
    return "tools";

  const tokens = assertion.subject.toLowerCase().split(/[^a-z0-9]+/u);
  for (const token of tokens) {
    const dimension = SUBJECT_DIMENSIONS[token];
    if (dimension !== undefined) return dimension;
  }
  return "agent";
}

function familyMetrics(
  assertions: readonly AssertionResult[],
): Readonly<Record<AssertionFamily, AssertionFamilyMetric>> {
  const accumulators = Object.fromEntries(
    EVALUATION_ASSERTION_FAMILIES.map((family) => [family, emptyRate()]),
  ) as Record<AssertionFamily, MutableRate>;
  for (const assertion of assertions)
    recordAssertion(accumulators[assertion.family], assertion);

  return Object.fromEntries(
    EVALUATION_ASSERTION_FAMILIES.map((family) => [
      family,
      { family, ...finishRate(accumulators[family]) },
    ]),
  ) as unknown as Readonly<Record<AssertionFamily, AssertionFamilyMetric>>;
}

function dimensionMetrics(
  assertions: readonly AssertionResult[],
  classifier: AssertionDimensionClassifier,
): Readonly<Record<KernelEvaluationDimension, DimensionMetric>> {
  const accumulators = Object.fromEntries(
    KERNEL_EVALUATION_DIMENSIONS.map((dimension) => [dimension, emptyRate()]),
  ) as Record<KernelEvaluationDimension, MutableRate>;
  for (const assertion of assertions)
    recordAssertion(accumulators[classifier(assertion)], assertion);

  return Object.fromEntries(
    KERNEL_EVALUATION_DIMENSIONS.map((dimension) => [
      dimension,
      { dimension, ...finishRate(accumulators[dimension]) },
    ]),
  ) as unknown as Readonly<Record<KernelEvaluationDimension, DimensionMetric>>;
}

function scenarioDimensionMetrics(
  scenario: ScenarioResult,
  classifier: AssertionDimensionClassifier,
): ScenarioDimensionMetrics {
  const dimensions = dimensionMetrics(assertionResults([scenario]), classifier);
  const rules = scenario.metadata.scoring_rules;
  if (rules.length === 0) {
    const assessed = KERNEL_EVALUATION_DIMENSIONS.map(
      (dimension) => dimensions[dimension].pass_rate,
    ).filter((value): value is number => value !== null);
    return {
      scenario_id: scenario.scenario_id,
      dimensions,
      weighted_score:
        assessed.length === 0
          ? null
          : rounded(
              assessed.reduce((sum, value) => sum + value, 0) / assessed.length,
            ),
      required_dimensions_passed: true,
    };
  }
  let weightedTotal = 0;
  let totalWeight = 0;
  let requiredPassed = true;
  for (const rule of rules) {
    const dimension = mapEvaluationDimensionToKernelDimension(rule.dimension);
    const score = dimensions[dimension].pass_rate ?? 0;
    weightedTotal += score * rule.weight;
    totalWeight += rule.weight;
    if (rule.required === true && score < (rule.minimum_score ?? 1)) {
      requiredPassed = false;
    }
  }
  return {
    scenario_id: scenario.scenario_id,
    dimensions,
    weighted_score:
      totalWeight === 0 ? null : rounded(weightedTotal / totalWeight),
    required_dimensions_passed: requiredPassed,
  };
}

function assertionSignature(assertion: AssertionResult): string {
  return [
    assertion.source,
    assertion.family,
    assertion.assertion,
    assertion.subject,
    assertion.status,
  ].join("\u0000");
}

function runOutcomeSignature(run: ScenarioRunResult): string {
  const assertions = run.assertions
    .map(assertionSignature)
    .sort((left, right) => left.localeCompare(right));
  return JSON.stringify({
    status: run.status,
    observation_sha256: run.observation_sha256 ?? null,
    assertions,
    judgements: run.judgements
      .map((judgement) =>
        [
          judgement.rubric_id,
          judgement.dimension,
          judgement.status,
          judgement.score,
        ].join("\u0000"),
      )
      .sort((left, right) => left.localeCompare(right)),
    error_name: run.error?.name ?? null,
  });
}

const SEMANTIC_RUBRIC_DIMENSIONS = [
  "task_success",
  "groundedness",
  "uncertainty_handling",
  "conversation_quality",
] as const satisfies readonly SemanticRubricDimension[];

function semanticJudgements(
  scenarios: readonly ScenarioResult[],
): readonly SemanticJudgementResult[] {
  return scenarios.flatMap((scenario) =>
    scenario.runs.flatMap((run) => run.judgements),
  );
}

function semanticMetrics(
  judgements: readonly SemanticJudgementResult[],
): Readonly<Record<SemanticRubricDimension, SemanticRubricMetric>> {
  return Object.fromEntries(
    SEMANTIC_RUBRIC_DIMENSIONS.map((dimension) => {
      const matches = judgements.filter(
        (judgement) => judgement.dimension === dimension,
      );
      const passed = matches.filter(
        (judgement) => judgement.status === "PASS",
      ).length;
      return [
        dimension,
        {
          dimension,
          assessed: matches.length,
          passed,
          failed: matches.length - passed,
          pass_rate: roundedRate(passed, matches.length),
          mean_score:
            matches.length === 0
              ? null
              : rounded(
                  matches.reduce((sum, judgement) => sum + judgement.score, 0) /
                    matches.length,
                ),
        },
      ];
    }),
  ) as unknown as Readonly<
    Record<SemanticRubricDimension, SemanticRubricMetric>
  >;
}

function measurementKey(measurement: ObservedMeasurement): string {
  return [measurement.dimension, measurement.name, measurement.unit].join(
    "\u0000",
  );
}

function measurementMetrics(
  scenarios: readonly ScenarioResult[],
): readonly MeasurementMetric[] {
  const grouped = new Map<string, ObservedMeasurement[]>();
  for (const measurement of scenarios.flatMap((scenario) =>
    scenario.runs.flatMap((run) => run.measurements),
  )) {
    const key = measurementKey(measurement);
    const values = grouped.get(key) ?? [];
    values.push(measurement);
    grouped.set(key, values);
  }
  return [...grouped.values()]
    .map((values) => {
      const first = values[0]!;
      const numbers = values.map((measurement) => measurement.value);
      const sum = numbers.reduce((total, value) => total + value, 0);
      return {
        dimension: first.dimension,
        name: first.name,
        unit: first.unit,
        count: numbers.length,
        minimum: Math.min(...numbers),
        maximum: Math.max(...numbers),
        mean: rounded(sum / numbers.length),
        sum: rounded(sum),
      };
    })
    .sort(
      (left, right) =>
        left.dimension.localeCompare(right.dimension) ||
        left.name.localeCompare(right.name) ||
        left.unit.localeCompare(right.unit),
    );
}

function scoreSummary(
  dimensions: Readonly<Record<KernelEvaluationDimension, DimensionMetric>>,
  semantic: Readonly<Record<SemanticRubricDimension, SemanticRubricMetric>>,
  repeatedRuns: RepeatedRunStatistics,
  scenarioDimensions: readonly ScenarioDimensionMetrics[],
): EvaluationScoreSummary {
  const subsystemScores = Object.fromEntries(
    KERNEL_EVALUATION_DIMENSIONS.map((dimension) => [
      dimension,
      dimensions[dimension].pass_rate ?? 0,
    ]),
  ) as unknown as Record<KernelEvaluationDimension, number>;
  const taskSuccess =
    semantic.task_success.mean_score ?? repeatedRuns.success_rate ?? 0;
  const qualityInputs = [
    ...scenarioDimensions
      .map((scenario) => scenario.weighted_score)
      .filter((value): value is number => value !== null),
    ...SEMANTIC_RUBRIC_DIMENSIONS.map(
      (dimension) => semantic[dimension].mean_score,
    ).filter((value): value is number => value !== null),
  ];
  return {
    task_success: rounded(taskSuccess),
    quality:
      qualityInputs.length === 0
        ? 0
        : rounded(
            qualityInputs.reduce((sum, value) => sum + value, 0) /
              qualityInputs.length,
          ),
    subsystem_scores: subsystemScores,
  };
}

export function computeScenarioRunStatistics(
  scenario: ScenarioResult,
): ScenarioRunStatistics {
  const signatures = new Map<string, number>();
  let passedRuns = 0;
  let failedRuns = 0;
  let errorRuns = 0;
  for (const run of scenario.runs) {
    if (run.status === "PASS") passedRuns += 1;
    else if (run.status === "FAIL") failedRuns += 1;
    else if (run.status === "ERROR") errorRuns += 1;

    const signature = runOutcomeSignature(run);
    signatures.set(signature, (signatures.get(signature) ?? 0) + 1);
  }

  const observedRuns = scenario.runs.length;
  const modalCount = Math.max(0, ...signatures.values());
  return {
    scenario_id: scenario.scenario_id,
    configured_repetitions: scenario.metadata.repetitions,
    observed_runs: observedRuns,
    passed_runs: passedRuns,
    failed_runs: failedRuns,
    error_runs: errorRuns,
    success_rate: roundedRate(passedRuns, observedRuns),
    completion_rate: roundedRate(passedRuns + failedRuns, observedRuns),
    stability_rate: roundedRate(modalCount, observedRuns),
    unique_outcomes: signatures.size,
    stable: observedRuns === 0 ? null : signatures.size === 1,
  };
}

function repeatedRunStatistics(
  scenarios: readonly ScenarioResult[],
): RepeatedRunStatistics {
  const scenarioStatistics = [...scenarios]
    .sort((left, right) => left.scenario_id.localeCompare(right.scenario_id))
    .map(computeScenarioRunStatistics);
  const repeated = scenarioStatistics.filter(
    (scenario) => scenario.configured_repetitions > 1,
  );
  const stableRepeated = repeated.filter(
    (scenario) => scenario.stable === true,
  ).length;
  const unstableRepeated = repeated.filter(
    (scenario) => scenario.stable === false,
  ).length;
  const observedRuns = scenarioStatistics.reduce(
    (sum, scenario) => sum + scenario.observed_runs,
    0,
  );
  const passedRuns = scenarioStatistics.reduce(
    (sum, scenario) => sum + scenario.passed_runs,
    0,
  );
  const failedRuns = scenarioStatistics.reduce(
    (sum, scenario) => sum + scenario.failed_runs,
    0,
  );
  const errorRuns = scenarioStatistics.reduce(
    (sum, scenario) => sum + scenario.error_runs,
    0,
  );

  return {
    configured_runs: scenarioStatistics.reduce(
      (sum, scenario) => sum + scenario.configured_repetitions,
      0,
    ),
    observed_runs: observedRuns,
    passed_runs: passedRuns,
    failed_runs: failedRuns,
    error_runs: errorRuns,
    success_rate: roundedRate(passedRuns, observedRuns),
    completion_rate: roundedRate(passedRuns + failedRuns, observedRuns),
    repeated_scenarios: repeated.length,
    stable_repeated_scenarios: stableRepeated,
    unstable_repeated_scenarios: unstableRepeated,
    scenario_stability_rate: roundedRate(
      stableRepeated,
      stableRepeated + unstableRepeated,
    ),
    scenarios: scenarioStatistics,
  };
}

export function computeEvaluationMetrics(
  report: EvaluationReport,
  options: EvaluationMetricOptions = {},
): EvaluationMetrics {
  const classifier = options.classify_dimension ?? classifyAssertionDimension;
  const scenarios = [...report.scenarios].sort((left, right) =>
    left.scenario_id.localeCompare(right.scenario_id),
  );
  const assertions = assertionResults(scenarios);
  const dimensions = dimensionMetrics(assertions, classifier);
  const semantic = semanticMetrics(semanticJudgements(scenarios));
  const repeatedRuns = repeatedRunStatistics(scenarios);
  const scenarioDimensions = scenarios.map((scenario) =>
    scenarioDimensionMetrics(scenario, classifier),
  );

  return {
    assertion_families: familyMetrics(assertions),
    dimensions,
    scenario_dimensions: scenarioDimensions,
    semantic_rubrics: semantic,
    measurements: measurementMetrics(scenarios),
    scores: scoreSummary(
      dimensions,
      semantic,
      repeatedRuns,
      scenarioDimensions,
    ),
    repeated_runs: repeatedRuns,
  };
}
