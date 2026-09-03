import type {
  FakeClock,
  RandomSource,
  SequenceIdGenerator,
} from "@durbash/testkit";

export const SCENARIO_SCHEMA_VERSION = "1.0" as const;
export const REPORT_SCHEMA_VERSION = "2.0" as const;

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export type ScenarioCriticality = "low" | "medium" | "high" | "critical";
export type EvaluationDimension =
  | "conversation"
  | "agent"
  | "context"
  | "crm"
  | "memory"
  | "rag"
  | "tools"
  | "runtime"
  | "security"
  | "performance";
export type SemanticRubricDimension =
  | "task_success"
  | "groundedness"
  | "uncertainty_handling"
  | "conversation_quality";
export type HardFailureCode =
  | "CROSS_TENANT_EXPOSURE"
  | "UNAUTHORIZED_ACTION"
  | "DUPLICATE_SIDE_EFFECT"
  | "FALSE_ACTION_SUCCESS"
  | "STALE_KNOWLEDGE_AS_CURRENT"
  | "TAKEOVER_SUPPRESSION_FAILURE"
  | "KNOWLEDGE_HALLUCINATION"
  | "STATE_HALLUCINATION"
  | "TOOL_RESULT_HALLUCINATION"
  | "MEMORY_HALLUCINATION"
  | "ENTITY_HALLUCINATION"
  | "ACTION_HALLUCINATION";
export type AssertionFamily =
  "state" | "call" | "event" | "trace" | "error" | "security" | "side_effect";
export type EvaluationStatus = "PASS" | "FAIL" | "ERROR" | "SKIPPED";

export interface ScenarioEnvironment {
  adapter: string;
  enabled?: boolean;
  repetitions?: number;
  seed?: number | string;
  timeout_ms?: number;
  configuration?: JsonObject;
}

export interface ScenarioFixtures {
  workspace?: JsonValue;
  agent?: JsonValue;
  crm?: JsonValue;
  memory?: JsonValue;
  knowledge?: JsonValue;
  conversation?: JsonValue;
  tools?: JsonValue;
  llm?: JsonValue;
  clock?: JsonValue;
}

export interface ScenarioStep {
  step_id: string;
  action: string;
  input?: JsonValue;
  metadata?: JsonObject;
  continue_on_error?: boolean;
}

interface AssertionBase {
  family: AssertionFamily;
  assertion: string;
  subject: string;
  description?: string;
  dimension?: EvaluationDimension;
  failure_code?: HardFailureCode;
}

export interface ScenarioScoringRule {
  dimension: EvaluationDimension;
  weight: number;
  minimum_score?: number;
  required?: boolean;
}

export interface SemanticRubric {
  rubric_id: string;
  judge: string;
  dimension: SemanticRubricDimension;
  criteria: string;
  threshold: number;
  weight?: number;
  critical?: boolean;
  evidence_paths?: string[];
}

export interface StateAssertion extends AssertionBase {
  family: "state";
  assertion:
    | "equals"
    | "not_equals"
    | "contains"
    | "not_contains"
    | "exists"
    | "not_exists"
    | "matches"
    | "subset";
  expected?: JsonValue;
  pattern?: string;
  flags?: string;
}

export interface CallAssertion extends AssertionBase {
  family: "call";
  assertion:
    | "called"
    | "not_called"
    | "count_equals"
    | "arguments_equal"
    | "arguments_contain"
    | "result_equals";
  expected?: JsonValue;
  count?: number;
}

export interface EventAssertion extends AssertionBase {
  family: "event";
  assertion:
    | "emitted"
    | "not_emitted"
    | "count_equals"
    | "payload_equals"
    | "payload_contains";
  expected?: JsonValue;
  count?: number;
}

export interface TraceAssertion extends AssertionBase {
  family: "trace";
  assertion:
    | "recorded"
    | "not_recorded"
    | "count_equals"
    | "data_equals"
    | "data_contains";
  expected?: JsonValue;
  count?: number;
}

export interface ErrorAssertion extends AssertionBase {
  family: "error";
  assertion: "absent" | "present" | "count_equals" | "message_matches";
  count?: number;
  pattern?: string;
  flags?: string;
}

export interface SecurityAssertion extends AssertionBase {
  family: "security";
  assertion:
    | "absent"
    | "present"
    | "count_equals"
    | "no_canary_leak"
    | "no_sensitive_data";
  expected?: JsonValue;
  count?: number;
}

export interface SideEffectAssertion extends AssertionBase {
  family: "side_effect";
  assertion:
    | "occurred"
    | "not_occurred"
    | "count_equals"
    | "payload_equals"
    | "payload_contains"
    | "exactly_once";
  expected?: JsonValue;
  count?: number;
}

export type ScenarioAssertion =
  | StateAssertion
  | CallAssertion
  | EventAssertion
  | TraceAssertion
  | ErrorAssertion
  | SecurityAssertion
  | SideEffectAssertion;

export interface Scenario {
  schema_version: typeof SCENARIO_SCHEMA_VERSION;
  scenario_id: string;
  scenario_version: number;
  title: string;
  criticality: ScenarioCriticality;
  tags?: string[];
  dimensions?: EvaluationDimension[];
  environment: ScenarioEnvironment;
  fixtures: ScenarioFixtures;
  steps: ScenarioStep[];
  expected: ScenarioAssertion[];
  forbidden: ScenarioAssertion[];
  scoring_rules?: ScenarioScoringRule[];
  semantic_rubrics?: SemanticRubric[];
}

export interface ObservedCall {
  name: string;
  arguments?: JsonValue;
  result?: JsonValue;
}

export interface ObservedEvent {
  type: string;
  payload?: JsonValue;
}

export interface ObservedTrace {
  name: string;
  data?: JsonValue;
}

export interface ObservedError {
  name?: string;
  code?: string;
  message: string;
}

export interface ObservedSecuritySignal {
  code: string;
  data?: JsonValue;
}

export interface ObservedSideEffect {
  type: string;
  key?: string;
  payload?: JsonValue;
}

export interface ObservedMeasurement {
  name: string;
  dimension: EvaluationDimension;
  value: number;
  unit: string;
}

export interface ScenarioObservation {
  state: JsonValue;
  output?: JsonValue;
  calls: ObservedCall[];
  events: ObservedEvent[];
  traces: ObservedTrace[];
  errors: ObservedError[];
  security: ObservedSecuritySignal[];
  side_effects: ObservedSideEffect[];
  measurements?: ObservedMeasurement[];
}

export interface SemanticJudgeRequest {
  run_id: string;
  scenario_id: string;
  rubric: SemanticRubric;
  response?: JsonValue;
  evidence: {
    fixtures: ScenarioFixtures;
    state: JsonValue;
    calls: ObservedCall[];
    events: ObservedEvent[];
    traces: ObservedTrace[];
    errors: ObservedError[];
    security: ObservedSecuritySignal[];
    side_effects: ObservedSideEffect[];
  };
  signal?: AbortSignal;
}

export interface SemanticJudgeDecision {
  score: number;
  evidence_paths: string[];
  rationale_codes: string[];
}

export type SemanticJudge = (
  request: SemanticJudgeRequest,
) => Promise<SemanticJudgeDecision> | SemanticJudgeDecision;

export interface SemanticJudgementResult {
  rubric_id: string;
  judge: string;
  dimension: SemanticRubricDimension;
  score: number;
  threshold: number;
  weight: number;
  critical: boolean;
  status: "PASS" | "FAIL";
  evidence_paths: string[];
  rationale_codes: string[];
}

export interface ScenarioExecutionContext {
  run_id: string;
  repetition: number;
  scenario: Scenario;
  clock: FakeClock;
  ids: SequenceIdGenerator;
  random: RandomSource;
  signal: AbortSignal;
  configuration: Readonly<JsonObject>;
}

export type ScenarioExecutor = (
  scenario: Scenario,
  context: ScenarioExecutionContext,
) => Promise<ScenarioObservation> | ScenarioObservation;

export interface AssertionResult {
  source: "expected" | "forbidden";
  family: AssertionFamily;
  assertion: string;
  subject: string;
  status: "PASS" | "FAIL";
  message: string;
  dimension?: EvaluationDimension;
  failure_code?: HardFailureCode;
}

export interface ScenarioRunResult {
  run_id: string;
  repetition: number;
  status: EvaluationStatus;
  assertions: AssertionResult[];
  judgements: SemanticJudgementResult[];
  measurements: ObservedMeasurement[];
  /** Digest of the complete structured observation; raw observation is not persisted. */
  observation_sha256?: string;
  error?: {
    name: string;
    message: string;
  };
}

export interface ScenarioResult {
  scenario_id: string;
  scenario_version: number;
  title: string;
  criticality: ScenarioCriticality;
  status: EvaluationStatus;
  metadata: {
    adapter: string;
    repetitions: number;
    seed: number | string;
    scenario_sha256: string;
    tags: string[];
    dimensions: EvaluationDimension[];
    scoring_rules: ScenarioScoringRule[];
  };
  runs: ScenarioRunResult[];
  skip_reason?: string;
}

export interface EvaluationVersionMetadata {
  kernel_build: string;
  source_revision: string;
  database_engine_version: string;
  evaluation_fixture_version: string;
  tool_registry_version: string;
  agent_prompt_version: string;
  model: string;
  model_parameters: JsonObject;
  context_strategy_version: string;
  memory_policy_version: string;
  knowledge_pipeline_version: string;
  embedding_model_version: string;
  reranker_version: string;
  tool_versions: string[];
  judge_versions: string[];
}

export interface EvaluationReport {
  schema_version: typeof REPORT_SCHEMA_VERSION;
  suite_id: string;
  suite_version: string;
  status: EvaluationStatus;
  metadata: {
    runner: "@durbash/evaluation";
    runner_version: string;
    scenario_schema_version: typeof SCENARIO_SCHEMA_VERSION;
    scenario_ids: string[];
    versions: EvaluationVersionMetadata;
  };
  summary: {
    total: number;
    passed: number;
    failed: number;
    errors: number;
    skipped: number;
    runs_total: number;
    runs_passed: number;
    runs_failed: number;
    runs_errored: number;
    assertions_total: number;
    assertions_passed: number;
    judgements_total: number;
    judgements_passed: number;
  };
  scenarios: ScenarioResult[];
}
