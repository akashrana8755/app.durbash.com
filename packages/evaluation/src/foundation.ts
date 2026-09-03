import {
  collectCanaryLeaks,
  normalizeCanonical,
  type CanonicalNormalizerOptions,
} from "@durbash/testkit";

import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedEvent,
  ObservedSecuritySignal,
  ObservedSideEffect,
  ObservedTrace,
  Scenario,
  ScenarioExecutionContext,
  ScenarioExecutor,
  ScenarioObservation,
} from "./types.js";

function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson<T extends JsonValue>(value: T): T {
  return structuredClone(value);
}

function requireObject(
  value: JsonValue | undefined,
  action: string,
): JsonObject {
  if (!isObject(value))
    throw new TypeError(`${action} input must be an object`);
  return value;
}

function readString(
  value: JsonValue | undefined,
  field: string,
  action: string,
): string {
  if (typeof value !== "string" || value.length === 0)
    throw new TypeError(`${action}.${field} must be a non-empty string`);
  return value;
}

function normalizerOptions(
  value: JsonValue | undefined,
): CanonicalNormalizerOptions {
  if (!isObject(value)) return {};
  const result: CanonicalNormalizerOptions = {};
  if (typeof value["redactSensitive"] === "boolean")
    result.redactSensitive = value["redactSensitive"];
  if (typeof value["redactCanaries"] === "boolean")
    result.redactCanaries = value["redactCanaries"];
  if (typeof value["normalizeIds"] === "boolean")
    result.normalizeIds = value["normalizeIds"];
  if (typeof value["normalizeTimestamps"] === "boolean")
    result.normalizeTimestamps = value["normalizeTimestamps"];
  if (typeof value["redactionText"] === "string")
    result.redactionText = value["redactionText"];
  if (typeof value["canaryRedactionText"] === "string")
    result.canaryRedactionText = value["canaryRedactionText"];
  if (
    Array.isArray(value["dropKeys"]) &&
    value["dropKeys"].every((item) => typeof item === "string")
  ) {
    result.dropKeys = value["dropKeys"];
  }
  return result;
}

function json(value: unknown): JsonValue {
  return normalizeCanonical(value, {
    redactSensitive: false,
    redactCanaries: false,
  });
}

export const foundationExecutor: ScenarioExecutor = (
  scenario: Scenario,
  context: ScenarioExecutionContext,
): ScenarioObservation => {
  const state: JsonObject = {};
  const calls: ObservedCall[] = [];
  const events: ObservedEvent[] = [];
  const traces: ObservedTrace[] = [];
  const errors: ObservedError[] = [];
  const security: ObservedSecuritySignal[] = [];
  const sideEffects: ObservedSideEffect[] = [];
  let output: JsonValue | undefined;

  for (const step of scenario.steps) {
    try {
      switch (step.action) {
        case "echo": {
          output = cloneJson(step.input ?? null);
          state[step.step_id] = output;
          break;
        }
        case "deterministic.sample": {
          const input = requireObject(step.input, step.action);
          const count =
            typeof input["count"] === "number" &&
            Number.isSafeInteger(input["count"]) &&
            input["count"] > 0
              ? input["count"]
              : 3;
          output = {
            ids: Array.from({ length: count }, () => context.ids.nextId()),
            random: Array.from({ length: count }, () => context.random.next()),
            now: context.clock.nowIso(),
          };
          state[step.step_id] = output;
          break;
        }
        case "normalize": {
          const input = requireObject(step.input, step.action);
          output = normalizeCanonical(
            input["value"],
            normalizerOptions(input["options"]),
          );
          state[step.step_id] = output;
          const leaks = collectCanaryLeaks(output);
          if (leaks.length > 0)
            security.push({ code: "CANARY_LEAK", data: json(leaks) });
          break;
        }
        case "config.resolve": {
          const input = requireObject(step.input, step.action);
          if (!Array.isArray(input["levels"]))
            throw new TypeError("config.resolve.levels must be an array");
          const resolved: JsonObject = { ...context.configuration };
          const levelNames: JsonValue[] = [];
          for (const rawLevel of input["levels"]) {
            if (!isObject(rawLevel))
              throw new TypeError("config.resolve levels must be objects");
            const level = readString(rawLevel["level"], "level", step.action);
            if (!isObject(rawLevel["values"]))
              throw new TypeError(
                "config.resolve level values must be objects",
              );
            levelNames.push(level);
            Object.assign(resolved, cloneJson(rawLevel["values"]));
          }
          output = { levels: levelNames, resolved };
          state[step.step_id] = output;
          traces.push({ name: "config.resolve", data: { levels: levelNames } });
          break;
        }
        case "record.call": {
          const input = requireObject(step.input, step.action);
          calls.push({
            name: readString(input["name"], "name", step.action),
            ...(input["arguments"] === undefined
              ? {}
              : { arguments: cloneJson(input["arguments"]) }),
            ...(input["result"] === undefined
              ? {}
              : { result: cloneJson(input["result"]) }),
          });
          break;
        }
        case "record.event": {
          const input = requireObject(step.input, step.action);
          events.push({
            type: readString(input["type"], "type", step.action),
            ...(input["payload"] === undefined
              ? {}
              : { payload: cloneJson(input["payload"]) }),
          });
          break;
        }
        case "record.trace": {
          const input = requireObject(step.input, step.action);
          traces.push({
            name: readString(input["name"], "name", step.action),
            ...(input["data"] === undefined
              ? {}
              : { data: cloneJson(input["data"]) }),
          });
          break;
        }
        case "record.error": {
          const input = requireObject(step.input, step.action);
          errors.push({
            message: readString(input["message"], "message", step.action),
            ...(typeof input["name"] === "string"
              ? { name: input["name"] }
              : {}),
            ...(typeof input["code"] === "string"
              ? { code: input["code"] }
              : {}),
          });
          break;
        }
        case "record.security": {
          const input = requireObject(step.input, step.action);
          security.push({
            code: readString(input["code"], "code", step.action),
            ...(input["data"] === undefined
              ? {}
              : { data: cloneJson(input["data"]) }),
          });
          break;
        }
        case "record.side_effect": {
          const input = requireObject(step.input, step.action);
          sideEffects.push({
            type: readString(input["type"], "type", step.action),
            ...(typeof input["key"] === "string" ? { key: input["key"] } : {}),
            ...(input["payload"] === undefined
              ? {}
              : { payload: cloneJson(input["payload"]) }),
          });
          break;
        }
        case "throw": {
          const input = requireObject(step.input, step.action);
          throw new Error(
            typeof input["message"] === "string"
              ? input["message"]
              : "foundation step failed",
          );
        }
        default:
          throw new Error(`Unsupported foundation action: ${step.action}`);
      }
    } catch (error) {
      if (step.continue_on_error !== true) throw error;
      errors.push({
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    state,
    ...(output === undefined ? {} : { output }),
    calls,
    events,
    traces,
    errors,
    security,
    side_effects: sideEffects,
  };
};

export const foundationExecutors: Readonly<Record<string, ScenarioExecutor>> = {
  foundation: foundationExecutor,
};
