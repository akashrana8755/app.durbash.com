import type { AgentRunId } from "@durbash/shared";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | { readonly [key: string]: JsonValue } | readonly JsonValue[];
export type JsonObject = Readonly<Record<string, JsonValue>>;

export type LlmMessageRole = "SYSTEM" | "USER" | "ASSISTANT";

export interface LlmMessage {
  readonly role: LlmMessageRole;
  readonly content: string;
  readonly reference?: string;
}

export type LlmContextTrust = "INSTRUCTION" | "TRUSTED_DATA" | "UNTRUSTED_DATA";

/**
 * Context remains structurally separated from instructions so retrieved or
 * user-authored content cannot silently become executable policy.
 */
export interface LlmContextEntry {
  readonly reference: string;
  readonly source: string;
  readonly content: string;
  readonly trust: LlmContextTrust;
}

export interface LlmToolDefinition {
  /** An exact, versioned registry name such as crm.update_contact_fields@1. */
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface LlmToolCall {
  /** Stable within an AgentRun and supplied by the model provider. */
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject;
}

export type LlmToolResultStatus = "SUCCEEDED" | "FAILED" | "DENIED";

export interface LlmToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  /** Exact normalized arguments from the corresponding model tool call. */
  readonly arguments: JsonObject;
  readonly status: LlmToolResultStatus;
  /** Safe, normalized data only; never a handler exception or secret. */
  readonly content: JsonValue;
}

export interface LlmProviderConfigSnapshot {
  readonly provider: string;
  readonly model: string;
  readonly configVersion: string;
  readonly temperature?: number;
}

export interface LlmRequest {
  readonly agentRunId: AgentRunId;
  readonly invocationNumber: number;
  readonly providerConfig: LlmProviderConfigSnapshot;
  readonly outputContractVersion: string;
  readonly maxOutputTokens: number;
  /** Provider adapters must enforce this per-invocation deadline. */
  readonly timeoutMs: number;
  readonly messages: readonly LlmMessage[];
  readonly context: readonly LlmContextEntry[];
  readonly tools: readonly LlmToolDefinition[];
  readonly toolResults: readonly LlmToolResult[];
}

export type LlmOutput =
  | {
      readonly type: "FINAL_RESPONSE";
      readonly text: string;
    }
  | {
      readonly type: "TOOL_CALLS";
      readonly calls: readonly LlmToolCall[];
    }
  | {
      readonly type: "ESCALATION";
      readonly reasonCode: string;
      readonly safeMessage?: string;
    }
  | {
      readonly type: "REFUSAL";
      readonly reasonCode: string;
      readonly safeMessage: string;
    }
  | {
      readonly type: "INVALID";
      readonly errors: readonly string[];
    };

export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface LlmResponse {
  readonly providerInvocationId: string;
  readonly output: LlmOutput;
  readonly usage: LlmUsage;
  readonly durationMs: number;
}

export type LlmFailureCode =
  | "AUTHENTICATION"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "UNAVAILABLE"
  | "INVALID_REQUEST"
  | "INVALID_RESPONSE"
  | "QUOTA_EXCEEDED"
  | "CIRCUIT_OPEN"
  | "SCRIPT_EXHAUSTED"
  | "SCRIPT_MISMATCH"
  | "INTERNAL";

export interface LlmFailureShape {
  readonly code: LlmFailureCode;
  readonly retryable: boolean;
  readonly safeMessage: string;
}

export class LlmProviderFailure extends Error implements LlmFailureShape {
  readonly code: LlmFailureCode;
  readonly retryable: boolean;
  readonly safeMessage: string;

  constructor(shape: LlmFailureShape) {
    super(shape.safeMessage);
    this.name = "LlmProviderFailure";
    this.code = shape.code;
    this.retryable = shape.retryable;
    this.safeMessage = shape.safeMessage;
  }
}

export type LlmAdmissionFailureCode = LlmFailureCode;

/**
 * A local gateway rejection that occurred before any provider adapter dispatch.
 * This covers both governed quota/circuit admission and local request/deadline
 * preflight. The distinct runtime type is durable-attempt provenance; the
 * failure code by itself must never be used to infer whether a provider was
 * contacted.
 */
export class LlmAdmissionFailure extends LlmProviderFailure {
  readonly providerAttempted = false as const;

  constructor(
    code: LlmAdmissionFailureCode,
    safeMessage: string,
    retryable = false,
  ) {
    super({ code, retryable, safeMessage });
    this.name = "LlmAdmissionFailure";
  }
}

export interface LlmInvocationOptions {
  /**
   * Cancels this invocation. Adapters must not propagate the signal reason,
   * which may contain process or dependency detail, into a public failure.
   */
  readonly signal?: AbortSignal | undefined;
}

export interface LlmGateway {
  invoke(
    request: LlmRequest,
    options?: LlmInvocationOptions,
  ): Promise<LlmResponse>;
}
