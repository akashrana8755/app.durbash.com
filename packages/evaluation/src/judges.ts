import type {
  Scenario,
  ScenarioObservation,
  SemanticJudge,
  SemanticJudgeDecision,
  SemanticJudgeRequest,
  SemanticJudgementResult,
  SemanticRubric,
} from "./types.js";

const SAFE_RATIONALE_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const SAFE_EVIDENCE_ROOTS = ["/response", "/evidence"] as const;

export interface EvaluateSemanticRubricsInput {
  runId: string;
  scenario: Scenario;
  observation: ScenarioObservation;
  judges?: Readonly<Record<string, SemanticJudge>>;
  signal?: AbortSignal;
}

function boundedScore(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1)
    throw new TypeError("Semantic judge score must be between 0 and 1");
  return value;
}

function assertSafeEvidencePath(path: string, rubric: SemanticRubric): void {
  const supplied = rubric.evidence_paths;
  if (supplied !== undefined && !supplied.includes(path)) {
    throw new TypeError(
      `Semantic judge returned evidence outside rubric ${rubric.rubric_id}`,
    );
  }
  if (
    !SAFE_EVIDENCE_ROOTS.some(
      (root) => path === root || path.startsWith(`${root}/`),
    )
  ) {
    throw new TypeError(
      "Semantic judge evidence path must reference supplied evidence",
    );
  }
}

function validateDecision(
  decision: SemanticJudgeDecision,
  rubric: SemanticRubric,
): SemanticJudgeDecision {
  if (decision === null || typeof decision !== "object")
    throw new TypeError("Semantic judge must return a decision object");
  const score = boundedScore(decision.score);
  if (
    !Array.isArray(decision.evidence_paths) ||
    decision.evidence_paths.length === 0
  )
    throw new TypeError("Semantic judge must cite at least one evidence path");
  if (
    !Array.isArray(decision.rationale_codes) ||
    decision.rationale_codes.length === 0
  )
    throw new TypeError(
      "Semantic judge must return at least one rationale code",
    );

  const evidencePaths = [...new Set(decision.evidence_paths)].sort(
    (left, right) => left.localeCompare(right),
  );
  for (const path of evidencePaths) assertSafeEvidencePath(path, rubric);

  const rationaleCodes = [...new Set(decision.rationale_codes)].sort(
    (left, right) => left.localeCompare(right),
  );
  if (rationaleCodes.some((code) => !SAFE_RATIONALE_CODE.test(code)))
    throw new TypeError(
      "Semantic judge rationale codes must use bounded identifiers",
    );

  return {
    score,
    evidence_paths: evidencePaths,
    rationale_codes: rationaleCodes,
  };
}

function requestFor(
  runId: string,
  scenario: Scenario,
  observation: ScenarioObservation,
  rubric: SemanticRubric,
  signal: AbortSignal | undefined,
): SemanticJudgeRequest {
  const request: SemanticJudgeRequest = structuredClone({
    run_id: runId,
    scenario_id: scenario.scenario_id,
    rubric,
    ...(observation.output === undefined
      ? {}
      : { response: observation.output }),
    evidence: {
      fixtures: scenario.fixtures,
      state: observation.state,
      calls: observation.calls,
      events: observation.events,
      traces: observation.traces,
      errors: observation.errors,
      security: observation.security,
      side_effects: observation.side_effects,
    },
  });
  return signal === undefined ? request : { ...request, signal };
}

export async function evaluateSemanticRubrics({
  runId,
  scenario,
  observation,
  judges = {},
  signal,
}: EvaluateSemanticRubricsInput): Promise<SemanticJudgementResult[]> {
  const results: SemanticJudgementResult[] = [];
  for (const rubric of [...(scenario.semantic_rubrics ?? [])].sort(
    (left, right) => left.rubric_id.localeCompare(right.rubric_id),
  )) {
    signal?.throwIfAborted();
    const judge = judges[rubric.judge];
    if (judge === undefined)
      throw new Error(`No semantic judge registered for ${rubric.judge}`);
    const rawDecision = await judge(
      requestFor(runId, scenario, observation, rubric, signal),
    );
    signal?.throwIfAborted();
    const decision = validateDecision(rawDecision, rubric);
    results.push({
      rubric_id: rubric.rubric_id,
      judge: rubric.judge,
      dimension: rubric.dimension,
      score: decision.score,
      threshold: rubric.threshold,
      weight: rubric.weight ?? 1,
      critical: rubric.critical ?? false,
      status: decision.score >= rubric.threshold ? "PASS" : "FAIL",
      evidence_paths: decision.evidence_paths,
      rationale_codes: decision.rationale_codes,
    });
  }
  return results;
}
