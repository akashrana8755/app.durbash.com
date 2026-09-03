import {
  LlmProviderFailure,
  type LlmFailureShape,
  type LlmGateway,
  type LlmInvocationOptions,
  type LlmRequest,
  type LlmResponse,
} from "./contracts.js";

export interface ScriptMatch {
  readonly agentRunId?: string;
  readonly invocationNumber?: number;
  readonly requiredToolResultCount?: number;
}

export type ScriptedInvocation =
  | {
      readonly match?: ScriptMatch;
      readonly response: LlmResponse;
    }
  | {
      readonly match?: ScriptMatch;
      readonly failure: LlmFailureShape;
    };

function matches(request: LlmRequest, match: ScriptMatch | undefined): boolean {
  if (match === undefined) {
    return true;
  }

  return (
    (match.agentRunId === undefined ||
      match.agentRunId === request.agentRunId) &&
    (match.invocationNumber === undefined ||
      match.invocationNumber === request.invocationNumber) &&
    (match.requiredToolResultCount === undefined ||
      match.requiredToolResultCount === request.toolResults.length)
  );
}

/**
 * A deterministic provider for unit, integration, and evaluation scenarios.
 * It consumes exactly one immutable script entry per invocation and records a
 * defensive copy of each normalized request. It performs no network I/O.
 */
export class ScriptedLlmProvider implements LlmGateway {
  readonly #script: readonly ScriptedInvocation[];
  readonly #requests: LlmRequest[] = [];
  #cursor = 0;

  constructor(script: readonly ScriptedInvocation[]) {
    this.#script = structuredClone(script);
  }

  get consumedInvocations(): number {
    return this.#cursor;
  }

  get remainingInvocations(): number {
    return this.#script.length - this.#cursor;
  }

  capturedRequests(): readonly LlmRequest[] {
    return structuredClone(this.#requests);
  }

  async invoke(
    request: LlmRequest,
    options: LlmInvocationOptions = {},
  ): Promise<LlmResponse> {
    if (options.signal?.aborted === true) {
      throw new LlmProviderFailure({
        code: "TIMEOUT",
        retryable: true,
        safeMessage: "The model invocation timed out",
      });
    }

    const step = this.#script[this.#cursor];
    if (step === undefined) {
      throw new LlmProviderFailure({
        code: "SCRIPT_EXHAUSTED",
        retryable: false,
        safeMessage: "The deterministic model script has no remaining step",
      });
    }

    if (!matches(request, step.match)) {
      throw new LlmProviderFailure({
        code: "SCRIPT_MISMATCH",
        retryable: false,
        safeMessage: "The model invocation did not match the scripted step",
      });
    }

    this.#requests.push(structuredClone(request));
    this.#cursor += 1;

    if ("failure" in step) {
      throw new LlmProviderFailure(step.failure);
    }

    return structuredClone(step.response);
  }
}
