import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";

import type {
  ToolDefinition,
  ToolExecutionPolicy,
  ToolExecutionScope,
  ToolHandler,
  ToolJsonObject,
  ToolRegistration,
  ToolValidationIssue,
  ResolvedToolDefinition,
} from "./types.js";

const VERSIONED_TOOL_NAME =
  /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+@[1-9][0-9]*$/;
const RESERVED_ARGUMENT_KEYS = new Set([
  "workspaceid",
  "agentid",
  "agentrunid",
  "conversationid",
  "contactid",
  "authenticatedprincipalid",
  "principalid",
  "actorid",
  "messageid",
  "toolexecutionid",
  "tenantid",
  "workspace",
  "tenant",
]);

interface CompiledRegistration {
  readonly definition: ResolvedToolDefinition;
  readonly handler: ToolHandler;
  readonly validateInput: ValidateFunction;
  readonly validateOutput: ValidateFunction;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_TOOL_MAX_RESULT_BYTES = 256 * 1024;
const MAX_TOOL_TIMEOUT_MS = 120_000;
const MAX_TOOL_RESULT_BYTES = 1024 * 1024;
const MAX_TOOL_ATTEMPTS = 5;
const MAX_TOOL_RETRY_BACKOFF_MS = 30_000;
const STABLE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,127}$/;

export class ToolRegistryFailure extends Error {
  readonly code: "INVALID_DEFINITION" | "DUPLICATE_TOOL" | "REGISTRY_CLOSED";

  constructor(code: ToolRegistryFailure["code"], message: string) {
    super(message);
    this.name = "ToolRegistryFailure";
    this.code = code;
  }
}

function normalizedKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function containsServerDerivedKeyInner(
  value: unknown,
  visited: WeakSet<object>,
): boolean {
  if (Array.isArray(value)) {
    if (visited.has(value)) {
      return false;
    }
    visited.add(value);
    return value.some((entry) => containsServerDerivedKeyInner(entry, visited));
  }
  if (value === null || typeof value !== "object") {
    return false;
  }
  if (visited.has(value)) {
    return false;
  }
  visited.add(value);
  return Object.entries(value).some(
    ([key, nested]) =>
      RESERVED_ARGUMENT_KEYS.has(normalizedKey(key)) ||
      containsServerDerivedKeyInner(nested, visited),
  );
}

export function containsServerDerivedKey(value: unknown): boolean {
  try {
    return containsServerDerivedKeyInner(value, new WeakSet<object>());
  } catch {
    // Objects with throwing accessors are not valid model JSON. Reject them
    // through the same trusted-scope guard without evaluating them again here.
    return true;
  }
}

export function defaultToolExecutionPolicy(): ToolExecutionPolicy {
  return {
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    maxResultBytes: DEFAULT_TOOL_MAX_RESULT_BYTES,
    retry: {
      maxAttempts: 1,
      retryableErrorCodes: [],
      backoffMs: 0,
    },
    idempotency: {
      identity: "AGENT_RUN_TOOL_CALL",
      replay: "EXACT_INPUT",
    },
  };
}

function resolveDefinition(definition: ToolDefinition): ResolvedToolDefinition {
  return {
    ...structuredClone(definition),
    executionPolicy: structuredClone(
      definition.executionPolicy ?? defaultToolExecutionPolicy(),
    ),
  };
}

function assertPositiveInteger(
  definition: ResolvedToolDefinition,
  field: string,
  value: number,
  maximum: number,
): void {
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} has an invalid ${field}`,
    );
  }
}

function assertDefinition(definition: ResolvedToolDefinition): void {
  if (!VERSIONED_TOOL_NAME.test(definition.name)) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} must use a namespaced, versioned name`,
    );
  }
  if (definition.description.trim().length === 0) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} must have a description`,
    );
  }
  if (
    definition.inputSchema["type"] !== "object" ||
    definition.inputSchema["additionalProperties"] !== false
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} must have a closed object input schema`,
    );
  }
  if (containsServerDerivedKey(definition.inputSchema)) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} exposes server-derived identity in model arguments`,
    );
  }
  if (definition.risk === "READ" && definition.sideEffect !== "NONE") {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Read tool ${definition.name} cannot declare a side effect`,
    );
  }
  if (definition.allowedEnvironments.length === 0) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} must allow at least one environment`,
    );
  }

  const policy = definition.executionPolicy;
  if (
    typeof policy !== "object" ||
    policy === null ||
    typeof policy.retry !== "object" ||
    policy.retry === null ||
    !Array.isArray(policy.retry.retryableErrorCodes) ||
    typeof policy.idempotency !== "object" ||
    policy.idempotency === null
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} has a malformed execution policy`,
    );
  }
  assertPositiveInteger(
    definition,
    "executionPolicy.timeoutMs",
    policy.timeoutMs,
    MAX_TOOL_TIMEOUT_MS,
  );
  assertPositiveInteger(
    definition,
    "executionPolicy.maxResultBytes",
    policy.maxResultBytes,
    MAX_TOOL_RESULT_BYTES,
  );
  assertPositiveInteger(
    definition,
    "executionPolicy.retry.maxAttempts",
    policy.retry.maxAttempts,
    MAX_TOOL_ATTEMPTS,
  );
  if (
    !Number.isInteger(policy.retry.backoffMs) ||
    policy.retry.backoffMs < 0 ||
    policy.retry.backoffMs > MAX_TOOL_RETRY_BACKOFF_MS
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} has an invalid executionPolicy.retry.backoffMs`,
    );
  }
  if (
    policy.idempotency.identity !== "AGENT_RUN_TOOL_CALL" ||
    policy.idempotency.replay !== "EXACT_INPUT"
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} must use exact tool-call idempotency`,
    );
  }
  if (
    new Set(policy.retry.retryableErrorCodes).size !==
      policy.retry.retryableErrorCodes.length ||
    policy.retry.retryableErrorCodes.some(
      (code) => typeof code !== "string" || !STABLE_ERROR_CODE.test(code),
    )
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Tool ${definition.name} has invalid retryable error codes`,
    );
  }
  if (
    definition.sideEffect !== "NONE" &&
    (policy.retry.maxAttempts !== 1 ||
      policy.retry.retryableErrorCodes.length !== 0 ||
      policy.retry.backoffMs !== 0)
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Write tool ${definition.name} cannot declare automatic retries`,
    );
  }
  if (
    policy.retry.maxAttempts > 1 &&
    policy.retry.retryableErrorCodes.length === 0
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Retrying tool ${definition.name} must declare retryable error codes`,
    );
  }
  if (
    policy.retry.maxAttempts === 1 &&
    (policy.retry.retryableErrorCodes.length > 0 ||
      policy.retry.backoffMs !== 0)
  ) {
    throw new ToolRegistryFailure(
      "INVALID_DEFINITION",
      `Single-attempt tool ${definition.name} cannot declare retry behavior`,
    );
  }
}

function issues(
  errors: ErrorObject[] | null | undefined,
): ToolValidationIssue[] {
  return (errors ?? []).map((error) => ({
    path: error.instancePath || "/",
    keyword: error.keyword,
    message: error.message ?? "Schema validation failed",
  }));
}

/** A closed registry: registrations can only be provided at construction. */
export class ToolRegistry {
  readonly #registrations: ReadonlyMap<string, CompiledRegistration>;

  constructor(registrations: readonly ToolRegistration[]) {
    const ajv = new Ajv({
      allErrors: true,
      coerceTypes: false,
      removeAdditional: false,
      useDefaults: false,
      strict: true,
    });
    const compiled = new Map<string, CompiledRegistration>();
    for (const registration of registrations) {
      const definition = resolveDefinition(registration.definition);
      assertDefinition(definition);
      if (compiled.has(definition.name)) {
        throw new ToolRegistryFailure(
          "DUPLICATE_TOOL",
          `Tool ${definition.name} is already registered`,
        );
      }
      let validateInput: ValidateFunction;
      let validateOutput: ValidateFunction;
      try {
        validateInput = ajv.compile(definition.inputSchema);
        validateOutput = ajv.compile(definition.outputSchema);
      } catch (error) {
        throw new ToolRegistryFailure(
          "INVALID_DEFINITION",
          `Tool ${definition.name} has an invalid JSON schema: ${error instanceof Error ? error.message : "unknown schema error"}`,
        );
      }
      compiled.set(definition.name, {
        definition,
        handler: registration.handler,
        validateInput,
        validateOutput,
      });
    }
    this.#registrations = compiled;
  }

  getDefinition(name: string): ResolvedToolDefinition | undefined {
    const definition = this.#registrations.get(name)?.definition;
    return definition === undefined ? undefined : structuredClone(definition);
  }

  listVisible(scope: ToolExecutionScope): readonly ResolvedToolDefinition[] {
    return [...this.#registrations.values()]
      .filter(({ definition }) => this.isVisible(scope, definition.name))
      .map(({ definition }) => structuredClone(definition))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  isVisible(scope: ToolExecutionScope, name: string): boolean {
    const registration = this.#registrations.get(name);
    if (registration === undefined) {
      return false;
    }
    const definition = registration.definition;
    return (
      scope.allowedTools.includes(definition.name) &&
      definition.allowedEnvironments.includes(scope.environment) &&
      definition.requiredCapabilities.every((capability) =>
        scope.workspaceCapabilities.includes(capability),
      ) &&
      definition.requiredPermissions.every((permission) =>
        scope.actorPermissions.includes(permission),
      )
    );
  }

  validateInput(name: string, value: unknown): readonly ToolValidationIssue[] {
    const registration = this.#registrations.get(name);
    if (registration === undefined) {
      return [
        { path: "/", keyword: "registered", message: "Tool is unavailable" },
      ];
    }
    return registration.validateInput(value)
      ? []
      : issues(registration.validateInput.errors);
  }

  validateOutput(name: string, value: unknown): readonly ToolValidationIssue[] {
    const registration = this.#registrations.get(name);
    if (registration === undefined) {
      return [
        { path: "/", keyword: "registered", message: "Tool is unavailable" },
      ];
    }
    return registration.validateOutput(value)
      ? []
      : issues(registration.validateOutput.errors);
  }

  async executeHandler(
    name: string,
    context: Parameters<ToolHandler["execute"]>[0],
    argumentsValue: ToolJsonObject,
  ): Promise<Awaited<ReturnType<ToolHandler["execute"]>>> {
    const registration = this.#registrations.get(name);
    if (registration === undefined) {
      return {
        ok: false,
        error: {
          code: "TOOL_UNAVAILABLE",
          safeMessage: "The requested tool is unavailable",
          retryable: false,
          outcome: "NOT_EXECUTED",
        },
      };
    }
    return registration.handler.execute(context, argumentsValue);
  }
}
