import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

import Ajv2020, { type ErrorObject } from "ajv/dist/2020.js";

import { scenarioSchema } from "./schema.js";
import type { Scenario, ScenarioAssertion } from "./types.js";

export interface ScenarioValidationIssue {
  instance_path: string;
  keyword: string;
  message: string;
}

export type ScenarioValidationResult =
  | { valid: true; scenario: Scenario; issues: [] }
  | { valid: false; issues: ScenarioValidationIssue[] };

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateWithSchema = ajv.compile<Scenario>(scenarioSchema);

function issueSort(
  left: ScenarioValidationIssue,
  right: ScenarioValidationIssue,
): number {
  return (
    left.instance_path.localeCompare(right.instance_path) ||
    left.keyword.localeCompare(right.keyword) ||
    left.message.localeCompare(right.message)
  );
}

function fromAjvError(error: ErrorObject): ScenarioValidationIssue {
  return {
    instance_path: error.instancePath || "/",
    keyword: error.keyword,
    message: error.message ?? "schema validation failed",
  };
}

const EXPECTED_VALUE_ASSERTIONS = new Set([
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "subset",
  "arguments_equal",
  "arguments_contain",
  "result_equals",
  "payload_equals",
  "payload_contains",
  "data_equals",
  "data_contains",
  "no_sensitive_data",
]);
const COUNT_ASSERTIONS = new Set(["count_equals"]);
const PATTERN_ASSERTIONS = new Set(["matches", "message_matches"]);

function semanticAssertionIssues(
  assertion: ScenarioAssertion,
  instancePath: string,
): ScenarioValidationIssue[] {
  const issues: ScenarioValidationIssue[] = [];
  if (
    EXPECTED_VALUE_ASSERTIONS.has(assertion.assertion) &&
    !("expected" in assertion)
  ) {
    issues.push({
      instance_path: instancePath,
      keyword: "required",
      message: `${assertion.assertion} requires expected`,
    });
  }
  if (
    !EXPECTED_VALUE_ASSERTIONS.has(assertion.assertion) &&
    "expected" in assertion
  ) {
    issues.push({
      instance_path: instancePath,
      keyword: "unevaluated",
      message: `${assertion.assertion} does not accept expected`,
    });
  }
  if (COUNT_ASSERTIONS.has(assertion.assertion) && !("count" in assertion)) {
    issues.push({
      instance_path: instancePath,
      keyword: "required",
      message: "count_equals requires count",
    });
  }
  if (!COUNT_ASSERTIONS.has(assertion.assertion) && "count" in assertion) {
    issues.push({
      instance_path: instancePath,
      keyword: "unevaluated",
      message: `${assertion.assertion} does not accept count`,
    });
  }
  if (
    PATTERN_ASSERTIONS.has(assertion.assertion) &&
    !("pattern" in assertion)
  ) {
    issues.push({
      instance_path: instancePath,
      keyword: "required",
      message: `${assertion.assertion} requires pattern`,
    });
  }
  if (!PATTERN_ASSERTIONS.has(assertion.assertion) && "pattern" in assertion) {
    issues.push({
      instance_path: instancePath,
      keyword: "unevaluated",
      message: `${assertion.assertion} does not accept pattern`,
    });
  }
  if (!PATTERN_ASSERTIONS.has(assertion.assertion) && "flags" in assertion) {
    issues.push({
      instance_path: instancePath,
      keyword: "unevaluated",
      message: `${assertion.assertion} does not accept flags`,
    });
  }
  if (PATTERN_ASSERTIONS.has(assertion.assertion) && "pattern" in assertion) {
    try {
      new RegExp(assertion.pattern, assertion.flags);
    } catch {
      issues.push({
        instance_path: instancePath,
        keyword: "pattern",
        message: `${assertion.assertion} must contain a valid regular expression`,
      });
    }
  }
  return issues;
}

function semanticIssues(scenario: Scenario): ScenarioValidationIssue[] {
  const issues: ScenarioValidationIssue[] = [];
  const stepIds = new Set<string>();
  scenario.steps.forEach((step, index) => {
    if (stepIds.has(step.step_id)) {
      issues.push({
        instance_path: `/steps/${index}/step_id`,
        keyword: "unique",
        message: `duplicate step_id ${step.step_id}`,
      });
    }
    stepIds.add(step.step_id);
  });
  scenario.expected.forEach((assertion, index) => {
    issues.push(...semanticAssertionIssues(assertion, `/expected/${index}`));
  });
  scenario.forbidden.forEach((assertion, index) => {
    issues.push(...semanticAssertionIssues(assertion, `/forbidden/${index}`));
  });
  const dimensions = new Set(scenario.dimensions ?? []);
  for (const [collectionName, assertions] of [
    ["expected", scenario.expected],
    ["forbidden", scenario.forbidden],
  ] as const) {
    assertions.forEach((assertion, index) => {
      if (
        assertion.dimension !== undefined &&
        dimensions.size > 0 &&
        !dimensions.has(assertion.dimension)
      ) {
        issues.push({
          instance_path: `/${collectionName}/${index}/dimension`,
          keyword: "reference",
          message: `assertion dimension ${assertion.dimension} must be declared in scenario dimensions`,
        });
      }
    });
  }
  const scoringDimensions = new Set<string>();
  scenario.scoring_rules?.forEach((rule, index) => {
    if (scoringDimensions.has(rule.dimension)) {
      issues.push({
        instance_path: `/scoring_rules/${index}/dimension`,
        keyword: "unique",
        message: `duplicate scoring dimension ${rule.dimension}`,
      });
    }
    scoringDimensions.add(rule.dimension);
    if (dimensions.size > 0 && !dimensions.has(rule.dimension)) {
      issues.push({
        instance_path: `/scoring_rules/${index}/dimension`,
        keyword: "reference",
        message: `scoring dimension ${rule.dimension} must be declared in scenario dimensions`,
      });
    }
    if (
      rule.required === true &&
      ![...scenario.expected, ...scenario.forbidden].some(
        (assertion) => assertion.dimension === rule.dimension,
      )
    ) {
      issues.push({
        instance_path: `/scoring_rules/${index}/dimension`,
        keyword: "reference",
        message: `required scoring dimension ${rule.dimension} must have an explicitly dimensioned assertion`,
      });
    }
  });
  const rubricIds = new Set<string>();
  scenario.semantic_rubrics?.forEach((rubric, index) => {
    if (rubricIds.has(rubric.rubric_id)) {
      issues.push({
        instance_path: `/semantic_rubrics/${index}/rubric_id`,
        keyword: "unique",
        message: `duplicate rubric_id ${rubric.rubric_id}`,
      });
    }
    rubricIds.add(rubric.rubric_id);
  });
  return issues;
}

export function validateScenario(input: unknown): ScenarioValidationResult {
  if (!validateWithSchema(input)) {
    return {
      valid: false,
      issues: (validateWithSchema.errors ?? [])
        .map(fromAjvError)
        .sort(issueSort),
    };
  }
  const issues = semanticIssues(input);
  return issues.length === 0
    ? { valid: true, scenario: input, issues: [] }
    : { valid: false, issues: issues.sort(issueSort) };
}

export function isScenario(input: unknown): input is Scenario {
  return validateScenario(input).valid;
}

export class ScenarioValidationError extends Error {
  readonly issues: ScenarioValidationIssue[];
  readonly source?: string;

  constructor(issues: ScenarioValidationIssue[], source?: string) {
    const prefix = source === undefined ? "Scenario" : `Scenario ${source}`;
    super(
      `${prefix} is invalid:\n${issues.map((issue) => `- ${issue.instance_path}: ${issue.message}`).join("\n")}`,
    );
    this.name = "ScenarioValidationError";
    this.issues = issues;
    if (source !== undefined) this.source = source;
  }
}

export function assertValidScenario(
  input: unknown,
  source?: string,
): asserts input is Scenario {
  const result = validateScenario(input);
  if (!result.valid) throw new ScenarioValidationError(result.issues, source);
}

export async function loadScenario(path: string): Promise<Scenario> {
  const absolutePath = resolve(path);
  let input: unknown;
  try {
    input = JSON.parse(await readFile(absolutePath, "utf8")) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read scenario ${absolutePath}: ${message}`, {
      cause: error,
    });
  }
  assertValidScenario(input, absolutePath);
  return input;
}

async function collectJsonFiles(path: string): Promise<string[]> {
  const details = await stat(path);
  if (details.isFile()) return path.endsWith(".json") ? [path] : [];
  if (!details.isDirectory()) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const child = resolve(path, entry.name);
      if (entry.isDirectory()) return collectJsonFiles(child);
      return entry.isFile() && entry.name.endsWith(".json") ? [child] : [];
    }),
  );
  return nested.flat().sort((left, right) => left.localeCompare(right));
}

export async function loadScenarios(path: string): Promise<Scenario[]> {
  const files = await collectJsonFiles(resolve(path));
  if (files.length === 0)
    throw new Error(`No JSON scenarios found at ${resolve(path)}`);
  const scenarios = await Promise.all(files.map(loadScenario));
  scenarios.sort(
    (left, right) =>
      left.scenario_id.localeCompare(right.scenario_id) ||
      left.scenario_version - right.scenario_version,
  );
  const identities = new Set<string>();
  for (const scenario of scenarios) {
    const identity = `${scenario.scenario_id}@${scenario.scenario_version}`;
    if (identities.has(identity))
      throw new Error(`Duplicate scenario identity: ${identity}`);
    identities.add(identity);
  }
  return scenarios;
}
