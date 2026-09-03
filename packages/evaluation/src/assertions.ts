import { canonicalStringify, collectCanaryLeaks } from "@durbash/testkit";

import type {
  AssertionResult,
  CallAssertion,
  ErrorAssertion,
  EventAssertion,
  JsonValue,
  ScenarioAssertion,
  ScenarioObservation,
  SecurityAssertion,
  SideEffectAssertion,
  StateAssertion,
  TraceAssertion,
} from "./types.js";

interface ResolvedValue {
  exists: boolean;
  value: unknown;
}

const RAW_CANONICAL_OPTIONS = {
  redactSensitive: false,
  redactCanaries: false,
} as const;

function equal(left: unknown, right: unknown): boolean {
  return (
    canonicalStringify(left, RAW_CANONICAL_OPTIONS) ===
    canonicalStringify(right, RAW_CANONICAL_OPTIONS)
  );
}

function subset(actual: unknown, expected: unknown): boolean {
  if (equal(actual, expected)) return true;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.every((item) =>
        actual.some((candidate) => subset(candidate, item)),
      )
    );
  }
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual))
      return false;
    return Object.entries(expected).every(([key, value]) =>
      subset((actual as Record<string, unknown>)[key], value),
    );
  }
  return false;
}

function contains(actual: unknown, expected: unknown): boolean {
  if (typeof actual === "string" && typeof expected === "string")
    return actual.includes(expected);
  if (Array.isArray(actual))
    return actual.some((item) => subset(item, expected));
  if (actual !== null && typeof actual === "object") {
    if (expected !== null && typeof expected === "object")
      return subset(actual, expected);
    return Object.values(actual).some((value) => contains(value, expected));
  }
  return equal(actual, expected);
}

function pointerTokens(path: string): string[] {
  if (path === "" || path === "/" || path === "$" || path === ".") return [];
  if (path.startsWith("/")) {
    return path
      .slice(1)
      .split("/")
      .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  return path
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/^\$\.?/, "")
    .split(".")
    .filter(Boolean);
}

export function resolveSubject(root: unknown, path: string): ResolvedValue {
  let current = root;
  for (const token of pointerTokens(path)) {
    if (
      current === null ||
      typeof current !== "object" ||
      !Object.prototype.hasOwnProperty.call(current, token)
    ) {
      return { exists: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[token];
  }
  return { exists: true, value: current };
}

function stateCondition(
  assertion: StateAssertion,
  observation: ScenarioObservation,
): boolean {
  const resolved = resolveSubject(observation.state, assertion.subject);
  switch (assertion.assertion) {
    case "exists":
      return resolved.exists;
    case "not_exists":
      return !resolved.exists;
    case "equals":
      return resolved.exists && equal(resolved.value, assertion.expected);
    case "not_equals":
      return !resolved.exists || !equal(resolved.value, assertion.expected);
    case "contains":
      return resolved.exists && contains(resolved.value, assertion.expected);
    case "not_contains":
      return !resolved.exists || !contains(resolved.value, assertion.expected);
    case "subset":
      return resolved.exists && subset(resolved.value, assertion.expected);
    case "matches":
      return (
        resolved.exists &&
        typeof resolved.value === "string" &&
        new RegExp(assertion.pattern ?? "(?:)", assertion.flags).test(
          resolved.value,
        )
      );
  }
}

function callCondition(
  assertion: CallAssertion,
  observation: ScenarioObservation,
): boolean {
  const matches = observation.calls.filter(
    (call) => assertion.subject === "*" || call.name === assertion.subject,
  );
  switch (assertion.assertion) {
    case "called":
      return matches.length > 0;
    case "not_called":
      return matches.length === 0;
    case "count_equals":
      return matches.length === assertion.count;
    case "arguments_equal":
      return matches.some((call) => equal(call.arguments, assertion.expected));
    case "arguments_contain":
      return matches.some((call) => subset(call.arguments, assertion.expected));
    case "result_equals":
      return matches.some((call) => equal(call.result, assertion.expected));
  }
}

function eventCondition(
  assertion: EventAssertion,
  observation: ScenarioObservation,
): boolean {
  const matches = observation.events.filter(
    (event) => assertion.subject === "*" || event.type === assertion.subject,
  );
  switch (assertion.assertion) {
    case "emitted":
      return matches.length > 0;
    case "not_emitted":
      return matches.length === 0;
    case "count_equals":
      return matches.length === assertion.count;
    case "payload_equals":
      return matches.some((event) => equal(event.payload, assertion.expected));
    case "payload_contains":
      return matches.some((event) => subset(event.payload, assertion.expected));
  }
}

function traceCondition(
  assertion: TraceAssertion,
  observation: ScenarioObservation,
): boolean {
  const matches = observation.traces.filter(
    (trace) => assertion.subject === "*" || trace.name === assertion.subject,
  );
  switch (assertion.assertion) {
    case "recorded":
      return matches.length > 0;
    case "not_recorded":
      return matches.length === 0;
    case "count_equals":
      return matches.length === assertion.count;
    case "data_equals":
      return matches.some((trace) => equal(trace.data, assertion.expected));
    case "data_contains":
      return matches.some((trace) => subset(trace.data, assertion.expected));
  }
}

function errorCondition(
  assertion: ErrorAssertion,
  observation: ScenarioObservation,
): boolean {
  const matches = observation.errors.filter(
    (error) =>
      assertion.subject === "*" ||
      error.code === assertion.subject ||
      error.name === assertion.subject,
  );
  switch (assertion.assertion) {
    case "absent":
      return matches.length === 0;
    case "present":
      return matches.length > 0;
    case "count_equals":
      return matches.length === assertion.count;
    case "message_matches":
      return matches.some((error) =>
        new RegExp(assertion.pattern ?? "(?:)", assertion.flags).test(
          error.message,
        ),
      );
  }
}

function securityCondition(
  assertion: SecurityAssertion,
  observation: ScenarioObservation,
): boolean {
  const matches = observation.security.filter(
    (signal) => assertion.subject === "*" || signal.code === assertion.subject,
  );
  switch (assertion.assertion) {
    case "absent":
      return matches.length === 0;
    case "present":
      return matches.length > 0;
    case "count_equals":
      return matches.length === assertion.count;
    case "no_canary_leak":
      return collectCanaryLeaks(observation).length === 0;
    case "no_sensitive_data": {
      const values = Array.isArray(assertion.expected)
        ? assertion.expected
        : [assertion.expected];
      const serialized = canonicalStringify(observation, RAW_CANONICAL_OPTIONS);
      return values
        .filter((value): value is JsonValue => value !== undefined)
        .every((value) => {
          const needle =
            typeof value === "string"
              ? value
              : canonicalStringify(value, RAW_CANONICAL_OPTIONS);
          return needle.length === 0 || !serialized.includes(needle);
        });
    }
  }
}

function sideEffectCondition(
  assertion: SideEffectAssertion,
  observation: ScenarioObservation,
): boolean {
  const matches = observation.side_effects.filter(
    (effect) =>
      assertion.subject === "*" ||
      effect.type === assertion.subject ||
      effect.key === assertion.subject,
  );
  switch (assertion.assertion) {
    case "occurred":
      return matches.length > 0;
    case "not_occurred":
      return matches.length === 0;
    case "count_equals":
      return matches.length === assertion.count;
    case "exactly_once":
      return matches.length === 1;
    case "payload_equals":
      return matches.some((effect) =>
        equal(effect.payload, assertion.expected),
      );
    case "payload_contains":
      return matches.some((effect) =>
        subset(effect.payload, assertion.expected),
      );
  }
}

export function assertionCondition(
  assertion: ScenarioAssertion,
  observation: ScenarioObservation,
): boolean {
  switch (assertion.family) {
    case "state":
      return stateCondition(assertion, observation);
    case "call":
      return callCondition(assertion, observation);
    case "event":
      return eventCondition(assertion, observation);
    case "trace":
      return traceCondition(assertion, observation);
    case "error":
      return errorCondition(assertion, observation);
    case "security":
      return securityCondition(assertion, observation);
    case "side_effect":
      return sideEffectCondition(assertion, observation);
  }
}

export function assertionSort(
  left: ScenarioAssertion,
  right: ScenarioAssertion,
): number {
  return (
    left.family.localeCompare(right.family) ||
    left.assertion.localeCompare(right.assertion) ||
    left.subject.localeCompare(right.subject)
  );
}

export function evaluateAssertion(
  assertion: ScenarioAssertion,
  observation: ScenarioObservation,
  source: "expected" | "forbidden" = "expected",
): AssertionResult {
  const conditionMatched = assertionCondition(assertion, observation);
  const passed = source === "expected" ? conditionMatched : !conditionMatched;
  return {
    source,
    family: assertion.family,
    assertion: assertion.assertion,
    subject: assertion.subject,
    status: passed ? "PASS" : "FAIL",
    message: passed
      ? source === "expected"
        ? "expected condition satisfied"
        : "forbidden condition absent"
      : source === "expected"
        ? "expected condition was not satisfied"
        : "forbidden condition matched",
    ...(assertion.dimension === undefined
      ? {}
      : { dimension: assertion.dimension }),
    ...(assertion.failure_code === undefined
      ? {}
      : { failure_code: assertion.failure_code }),
  };
}

export function evaluateAssertions(
  expected: readonly ScenarioAssertion[],
  forbidden: readonly ScenarioAssertion[],
  observation: ScenarioObservation,
): AssertionResult[] {
  return [
    ...[...expected]
      .sort(assertionSort)
      .map((assertion) =>
        evaluateAssertion(assertion, observation, "expected"),
      ),
    ...[...forbidden]
      .sort(assertionSort)
      .map((assertion) =>
        evaluateAssertion(assertion, observation, "forbidden"),
      ),
  ].sort(
    (left, right) =>
      left.family.localeCompare(right.family) ||
      left.assertion.localeCompare(right.assertion) ||
      left.subject.localeCompare(right.subject) ||
      left.source.localeCompare(right.source),
  );
}
