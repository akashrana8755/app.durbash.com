import { performance } from "node:perf_hooks";

import {
  LlmProviderFailure,
  type JsonObject,
  type JsonValue,
  type LlmAdmissionFailure,
  type LlmFailureCode,
  type LlmGateway,
  type LlmInvocationOptions,
  type LlmRequest,
  type LlmResponse,
} from "./contracts.js";
import {
  isTransportAttemptAwareGateway,
  isTrustedLlmAdmissionFailure,
  registerTransportAttemptAwareGateway,
  trustedAdmissionFailure,
} from "./admission-failure-provenance.js";

const MAX_TIMER_MILLISECONDS = 2_147_483_647;
const MAX_JSON_DEPTH = 64;

const fixedFailures: Readonly<
  Record<
    LlmFailureCode,
    { readonly retryable: boolean; readonly safeMessage: string }
  >
> = Object.freeze({
  AUTHENTICATION: {
    retryable: false,
    safeMessage: "The model provider rejected authentication",
  },
  RATE_LIMITED: {
    retryable: true,
    safeMessage: "The model provider rate limit was reached",
  },
  TIMEOUT: {
    retryable: true,
    safeMessage: "The model invocation timed out",
  },
  UNAVAILABLE: {
    retryable: true,
    safeMessage: "The model provider is unavailable",
  },
  INVALID_REQUEST: {
    retryable: false,
    safeMessage: "The model request was invalid",
  },
  INVALID_RESPONSE: {
    retryable: false,
    safeMessage: "The model provider returned an invalid response",
  },
  QUOTA_EXCEEDED: {
    retryable: false,
    safeMessage: "The model invocation quota was exceeded",
  },
  CIRCUIT_OPEN: {
    retryable: false,
    safeMessage: "The model provider circuit is open",
  },
  SCRIPT_EXHAUSTED: {
    retryable: false,
    safeMessage: "The deterministic model script has no remaining step",
  },
  SCRIPT_MISMATCH: {
    retryable: false,
    safeMessage: "The model invocation did not match the scripted step",
  },
  INTERNAL: {
    retryable: false,
    safeMessage: "The model provider failed unexpectedly",
  },
});

export interface ValidatedLlmGatewayOptions {
  readonly allowedProvider: string;
  readonly allowedModel: string;
  readonly allowedOutputContractVersion: string;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly maxProviderInvocationIdBytes: number;
  readonly maxFinalTextBytes: number;
  /** Bounds the tool-definition registry sent with one request. */
  readonly maxToolDefinitions: number;
  /** Bounds calls returned in one response. */
  readonly maxToolCalls: number;
  readonly maxToolArgumentBytes: number;
  /** Monotonic test seam. Production callers should use the default clock. */
  readonly now?: () => number;
}

/**
 * A single-attempt, provider-neutral validation and deadline boundary.
 *
 * Retry policy deliberately remains outside this decorator so every physical
 * provider attempt can be fenced, counted, and traced by Agent Runtime.
 */
export class ValidatedLlmGateway implements LlmGateway {
  readonly #now: () => number;
  readonly #adapter: LlmGateway;
  readonly #options: ValidatedLlmGatewayOptions;
  readonly #transportAttemptAware: boolean;

  constructor(adapter: LlmGateway, options: ValidatedLlmGatewayOptions) {
    requireNonEmpty(options.allowedProvider, "allowedProvider");
    requireNonEmpty(options.allowedModel, "allowedModel");
    requireNonEmpty(
      options.allowedOutputContractVersion,
      "allowedOutputContractVersion",
    );
    requirePositiveSafeInteger(options.maxRequestBytes, "maxRequestBytes");
    requirePositiveSafeInteger(options.maxResponseBytes, "maxResponseBytes");
    requirePositiveSafeInteger(
      options.maxProviderInvocationIdBytes,
      "maxProviderInvocationIdBytes",
    );
    requirePositiveSafeInteger(options.maxFinalTextBytes, "maxFinalTextBytes");
    requirePositiveSafeInteger(
      options.maxToolDefinitions,
      "maxToolDefinitions",
    );
    requirePositiveSafeInteger(options.maxToolCalls, "maxToolCalls");
    requirePositiveSafeInteger(
      options.maxToolArgumentBytes,
      "maxToolArgumentBytes",
    );
    this.#adapter = adapter;
    this.#options = Object.freeze({ ...options });
    this.#now = options.now ?? performance.now.bind(performance);
    this.#transportAttemptAware = isTransportAttemptAwareGateway(adapter);
    if (this.#transportAttemptAware) {
      registerTransportAttemptAwareGateway(this);
    }
  }

  async invoke(
    request: LlmRequest,
    invocationOptions: LlmInvocationOptions = {},
  ): Promise<LlmResponse> {
    const normalizedRequest = this.#validatedRequest(request);
    if (invocationOptions.signal?.aborted === true) {
      throw preDispatchFailure("TIMEOUT");
    }

    const controller = new AbortController();
    let providerAttempted = false;
    let rejectOnAbort: ((reason: LlmProviderFailure) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    const abortInvocation = (): void => {
      if (this.#transportAttemptAware) return;
      rejectOnAbort?.(
        providerAttempted
          ? fixedFailure("TIMEOUT")
          : preDispatchFailure("TIMEOUT"),
      );
    };
    controller.signal.addEventListener("abort", abortInvocation, {
      once: true,
    });

    const parentSignal = invocationOptions.signal;
    const forwardParentAbort = (): void => controller.abort();
    parentSignal?.addEventListener("abort", forwardParentAbort, { once: true });
    if (parentSignal?.aborted === true) controller.abort();

    const deadline = setTimeout(
      () => controller.abort(),
      normalizedRequest.timeoutMs,
    );
    deadline.unref();
    const startedAt = this.#now();

    try {
      // Keep the validated snapshot used for response checks isolated from an
      // adapter that mutates its input despite the readonly TypeScript shape.
      const adapterRequest = structuredClone(normalizedRequest);
      const adapterInvocation = Promise.resolve().then(() => {
        if (controller.signal.aborted) throw preDispatchFailure("TIMEOUT");
        providerAttempted = true;
        return this.#adapter.invoke(adapterRequest, {
          signal: controller.signal,
        });
      });
      const rawResponse = await Promise.race([adapterInvocation, aborted]);
      const completedAt = this.#now();
      const response = this.#validatedResponse(rawResponse, normalizedRequest);
      return {
        ...response,
        durationMs: measuredMilliseconds(startedAt, completedAt),
      };
    } catch (error) {
      if (isTrustedLlmAdmissionFailure(error)) {
        throw normalizeAdapterFailure(error);
      }
      if (controller.signal.aborted) {
        throw providerAttempted
          ? fixedFailure("TIMEOUT")
          : preDispatchFailure("TIMEOUT");
      }
      throw normalizeAdapterFailure(error);
    } finally {
      clearTimeout(deadline);
      controller.signal.removeEventListener("abort", abortInvocation);
      parentSignal?.removeEventListener("abort", forwardParentAbort);
      rejectOnAbort = undefined;
    }
  }

  #validatedRequest(request: LlmRequest): LlmRequest {
    const cloned = cloneUnknown(request, invalidRequestFailure);
    if (!isValidRequest(cloned, this.#options.maxToolDefinitions)) {
      throw invalidRequestFailure();
    }
    const bytes = jsonBytes(cloned);
    if (bytes === null || bytes > this.#options.maxRequestBytes) {
      throw invalidRequestFailure();
    }
    if (
      cloned.providerConfig.provider !== this.#options.allowedProvider ||
      cloned.providerConfig.model !== this.#options.allowedModel
    ) {
      throw trustedAdmissionFailure(
        "INVALID_REQUEST",
        "The model provider configuration is not allowed",
      );
    }
    if (
      cloned.outputContractVersion !==
      this.#options.allowedOutputContractVersion
    ) {
      throw trustedAdmissionFailure(
        "INVALID_REQUEST",
        "The model output contract is not allowed",
      );
    }
    return cloned;
  }

  #validatedResponse(response: LlmResponse, request: LlmRequest): LlmResponse {
    const cloned = cloneUnknown(response, invalidResponseFailure);
    if (!isValidResponse(cloned, request, this.#options)) {
      throw invalidResponseFailure();
    }
    const bytes = jsonBytes(cloned);
    if (bytes === null || bytes > this.#options.maxResponseBytes) {
      throw invalidResponseFailure();
    }
    return cloned;
  }
}

function requireNonEmpty(value: string, name: string): void {
  if (value.trim() === "") throw new RangeError(`${name} must not be empty`);
}

function requirePositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function fixedFailure(code: LlmFailureCode): LlmProviderFailure {
  return new LlmProviderFailure({ code, ...fixedFailures[code] });
}

function invalidRequestFailure(): LlmProviderFailure {
  return preDispatchFailure("INVALID_REQUEST");
}

function invalidResponseFailure(): LlmProviderFailure {
  return fixedFailure("INVALID_RESPONSE");
}

function preDispatchFailure(code: LlmFailureCode): LlmAdmissionFailure {
  const normalized = fixedFailures[code];
  return trustedAdmissionFailure(code, normalized.safeMessage);
}

function normalizeAdapterFailure(error: unknown): LlmProviderFailure {
  if (!(error instanceof LlmProviderFailure)) return fixedFailure("INTERNAL");
  try {
    if (!isFailureCode(error.code)) return fixedFailure("INTERNAL");
    const normalized = fixedFailures[error.code];
    if (isTrustedLlmAdmissionFailure(error)) {
      return trustedAdmissionFailure(
        error.code,
        normalized.safeMessage,
        normalized.retryable && error.retryable,
      );
    }
    return new LlmProviderFailure({
      code: error.code,
      retryable: normalized.retryable && error.retryable,
      safeMessage: normalized.safeMessage,
    });
  } catch {
    return fixedFailure("INTERNAL");
  }
}

function isFailureCode(value: unknown): value is LlmFailureCode {
  return typeof value === "string" && Object.hasOwn(fixedFailures, value);
}

function cloneUnknown<T>(value: T, failure: () => Error): T {
  try {
    return structuredClone(value);
  } catch {
    throw failure();
  }
}

function jsonBytes(value: unknown): number | null {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? null : Buffer.byteLength(encoded, "utf8");
  } catch {
    return null;
  }
}

function measuredMilliseconds(startedAt: number, completedAt: number): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return 0;
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(0, Math.round(completedAt - startedAt)),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Reflect.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  return (
    keys.every((key) => typeof key === "string" && allowed.has(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isReasonCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isCanonicalArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, String(index))) return false;
  }
  return true;
}

function isJsonValue(value: unknown): value is JsonValue {
  return isJsonValueWithin(value, new WeakSet<object>(), 0);
}

function isJsonValueWithin(
  value: unknown,
  ancestors: WeakSet<object>,
  depth: number,
): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (
    depth >= MAX_JSON_DEPTH ||
    (!isCanonicalArray(value) && !isRecord(value))
  ) {
    return false;
  }
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (isCanonicalArray(value)) {
      return value.every((item) =>
        isJsonValueWithin(item, ancestors, depth + 1),
      );
    }
    for (const key of Reflect.ownKeys(value)) {
      if (
        typeof key !== "string" ||
        !isJsonValueWithin(value[key], ancestors, depth + 1)
      ) {
        return false;
      }
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value) && isJsonValue(value);
}

function isValidRequest(value: unknown, maxTools: number): value is LlmRequest {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "agentRunId",
      "invocationNumber",
      "providerConfig",
      "outputContractVersion",
      "maxOutputTokens",
      "timeoutMs",
      "messages",
      "context",
      "tools",
      "toolResults",
    ]) ||
    !isNonEmptyString(value["agentRunId"]) ||
    !isPositiveSafeInteger(value["invocationNumber"]) ||
    !isNonEmptyString(value["outputContractVersion"]) ||
    !isPositiveSafeInteger(value["maxOutputTokens"]) ||
    !isPositiveSafeInteger(value["timeoutMs"]) ||
    value["timeoutMs"] > MAX_TIMER_MILLISECONDS ||
    !isValidProviderConfig(value["providerConfig"]) ||
    !isValidMessages(value["messages"]) ||
    !isValidContext(value["context"]) ||
    !isValidTools(value["tools"], maxTools) ||
    !isValidToolResults(value["toolResults"])
  ) {
    return false;
  }
  return true;
}

function isValidProviderConfig(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      ["provider", "model", "configVersion"],
      ["temperature"],
    ) ||
    !isNonEmptyString(value["provider"]) ||
    !isNonEmptyString(value["model"]) ||
    !isNonEmptyString(value["configVersion"])
  ) {
    return false;
  }
  return (
    !Object.hasOwn(value, "temperature") ||
    (typeof value["temperature"] === "number" &&
      Number.isFinite(value["temperature"]))
  );
}

function isValidMessages(value: unknown): boolean {
  return (
    isCanonicalArray(value) &&
    value.every(
      (message) =>
        isRecord(message) &&
        hasExactKeys(message, ["role", "content"], ["reference"]) &&
        ["SYSTEM", "USER", "ASSISTANT"].includes(String(message["role"])) &&
        typeof message["content"] === "string" &&
        (!Object.hasOwn(message, "reference") ||
          isNonEmptyString(message["reference"])),
    )
  );
}

function isValidContext(value: unknown): boolean {
  return (
    isCanonicalArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        hasExactKeys(entry, ["reference", "source", "content", "trust"]) &&
        isNonEmptyString(entry["reference"]) &&
        isNonEmptyString(entry["source"]) &&
        typeof entry["content"] === "string" &&
        ["INSTRUCTION", "TRUSTED_DATA", "UNTRUSTED_DATA"].includes(
          String(entry["trust"]),
        ),
    )
  );
}

function isValidTools(value: unknown, maxTools: number): boolean {
  if (!isCanonicalArray(value) || value.length > maxTools) return false;
  const names = new Set<string>();
  for (const tool of value) {
    if (
      !isRecord(tool) ||
      !hasExactKeys(tool, ["name", "description", "inputSchema"]) ||
      !isNonEmptyString(tool["name"]) ||
      typeof tool["description"] !== "string" ||
      !isJsonObject(tool["inputSchema"]) ||
      names.has(tool["name"])
    ) {
      return false;
    }
    names.add(tool["name"]);
  }
  return true;
}

function isValidToolResults(value: unknown): boolean {
  if (!isCanonicalArray(value)) return false;
  const callIds = new Set<string>();
  for (const result of value) {
    if (
      !isRecord(result) ||
      !hasExactKeys(result, [
        "toolCallId",
        "toolName",
        "arguments",
        "status",
        "content",
      ]) ||
      !isNonEmptyString(result["toolCallId"]) ||
      !isNonEmptyString(result["toolName"]) ||
      !isJsonObject(result["arguments"]) ||
      !["SUCCEEDED", "FAILED", "DENIED"].includes(String(result["status"])) ||
      !isJsonValue(result["content"]) ||
      callIds.has(result["toolCallId"])
    ) {
      return false;
    }
    callIds.add(result["toolCallId"]);
  }
  return true;
}

function isValidResponse(
  value: unknown,
  request: LlmRequest,
  options: ValidatedLlmGatewayOptions,
): value is LlmResponse {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "providerInvocationId",
      "output",
      "usage",
      "durationMs",
    ]) ||
    !isNonEmptyString(value["providerInvocationId"]) ||
    Buffer.byteLength(value["providerInvocationId"], "utf8") >
      options.maxProviderInvocationIdBytes ||
    !isNonNegativeSafeInteger(value["durationMs"]) ||
    !isValidUsage(value["usage"], request.maxOutputTokens) ||
    !isValidOutput(value["output"], request, options)
  ) {
    return false;
  }
  return true;
}

function isValidUsage(value: unknown, maxOutputTokens: number): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["inputTokens", "outputTokens"]) &&
    isNonNegativeSafeInteger(value["inputTokens"]) &&
    isNonNegativeSafeInteger(value["outputTokens"]) &&
    value["outputTokens"] <= maxOutputTokens
  );
}

function isValidOutput(
  value: unknown,
  request: LlmRequest,
  options: ValidatedLlmGatewayOptions,
): boolean {
  if (!isRecord(value) || !isNonEmptyString(value["type"])) return false;
  switch (value["type"]) {
    case "FINAL_RESPONSE":
      return (
        hasExactKeys(value, ["type", "text"]) &&
        isBoundedText(value["text"], options.maxFinalTextBytes)
      );
    case "TOOL_CALLS":
      return (
        hasExactKeys(value, ["type", "calls"]) &&
        isValidToolCalls(value["calls"], request, options)
      );
    case "ESCALATION":
      return (
        hasExactKeys(value, ["type", "reasonCode"], ["safeMessage"]) &&
        isReasonCode(value["reasonCode"]) &&
        (!Object.hasOwn(value, "safeMessage") ||
          isBoundedText(value["safeMessage"], options.maxFinalTextBytes))
      );
    case "REFUSAL":
      return (
        hasExactKeys(value, ["type", "reasonCode", "safeMessage"]) &&
        isReasonCode(value["reasonCode"]) &&
        isBoundedText(value["safeMessage"], options.maxFinalTextBytes)
      );
    case "INVALID":
      return (
        hasExactKeys(value, ["type", "errors"]) &&
        isCanonicalArray(value["errors"]) &&
        value["errors"].length > 0 &&
        value["errors"].every(isNonEmptyString)
      );
    default:
      return false;
  }
}

function isBoundedText(value: unknown, maxBytes: number): value is string {
  return (
    isNonEmptyString(value) && Buffer.byteLength(value, "utf8") <= maxBytes
  );
}

function isValidToolCalls(
  value: unknown,
  request: LlmRequest,
  options: ValidatedLlmGatewayOptions,
): boolean {
  if (
    !isCanonicalArray(value) ||
    value.length === 0 ||
    value.length > options.maxToolCalls
  ) {
    return false;
  }
  const offered = new Set(request.tools.map((tool) => tool.name));
  const priorCallIds = new Set(
    request.toolResults.map((result) => result.toolCallId),
  );
  const callIds = new Set<string>();
  for (const call of value) {
    if (
      !isRecord(call) ||
      !hasExactKeys(call, ["id", "name", "arguments"]) ||
      !isNonEmptyString(call["id"]) ||
      !isNonEmptyString(call["name"]) ||
      !offered.has(call["name"]) ||
      priorCallIds.has(call["id"]) ||
      callIds.has(call["id"]) ||
      !isJsonObject(call["arguments"])
    ) {
      return false;
    }
    const argumentBytes = jsonBytes(call["arguments"]);
    if (
      argumentBytes === null ||
      argumentBytes > options.maxToolArgumentBytes
    ) {
      return false;
    }
    callIds.add(call["id"]);
  }
  return true;
}
