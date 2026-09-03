import {
  LlmProviderFailure,
  ScriptedLlmProvider,
  ValidatedLlmGateway,
  type LlmGateway,
  type LlmOutput,
  type LlmRequest,
  type LlmResponse,
} from "@durbash/llm";

export const PHASE_ONE_MODEL = "scripted-phase1";

export interface Phase1ModelGatewayPolicy {
  /** Exact composed provider allowlist; never selected from request content. */
  readonly provider: string;
  /** Exact composed model snapshot allowlist. */
  readonly model: string;
  readonly outputContractVersion: string;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly maxProviderInvocationIdBytes: number;
  readonly maxFinalTextBytes: number;
  readonly maxToolDefinitions: number;
  readonly maxToolCalls: number;
  readonly maxToolArgumentBytes: number;
}

export interface Phase1ModelAttemptPolicy {
  readonly invocationTimeoutMs: number;
  readonly leaseSafetyMarginMs: number;
  readonly retryBackoffMs: number;
}

export interface Phase1ModelInvocation {
  readonly request: LlmRequest;
  readonly deterministicOutput: LlmOutput;
  readonly attemptNumber: number;
  readonly signal?: AbortSignal;
}

/**
 * Test and future-provider seam. The supplied deterministic response is the
 * local fake adapter's response, not permission to bypass gateway validation.
 */
export type Phase1LlmAdapterFactory = (
  deterministicResponse: LlmResponse,
) => LlmGateway;

export interface Phase1ModelGateway {
  supports(provider: string, model: string): boolean;
  invoke(input: Phase1ModelInvocation): Promise<LlmResponse>;
}

/**
 * Composes exactly one physical adapter attempt behind the provider-neutral
 * validation boundary. The default remains the offline deterministic adapter;
 * a live adapter must be injected by trusted worker composition. Retry and
 * repair policy stays in Agent Runtime so each attempt can be durably recorded
 * before another attempt starts.
 */
export class ComposedPhase1ModelGateway implements Phase1ModelGateway {
  constructor(
    private readonly policy: Phase1ModelGatewayPolicy,
    private readonly adapterFactory: Phase1LlmAdapterFactory = deterministicAdapter,
  ) {}

  supports(provider: string, model: string): boolean {
    return provider === this.policy.provider && model === this.policy.model;
  }

  async invoke(input: Phase1ModelInvocation): Promise<LlmResponse> {
    if (!Number.isSafeInteger(input.attemptNumber) || input.attemptNumber < 1) {
      throw new LlmProviderFailure({
        code: "INVALID_REQUEST",
        retryable: false,
        safeMessage: "The model invocation attempt number is invalid",
      });
    }

    const deterministicResponse: LlmResponse = {
      providerInvocationId: `scripted-${input.request.invocationNumber}-${input.attemptNumber}`,
      output: structuredClone(input.deterministicOutput),
      usage: {
        inputTokens: 128 + input.request.invocationNumber,
        outputTokens: 32,
      },
      // The validation boundary replaces adapter-provided duration with a
      // local monotonic measurement.
      durationMs: 0,
    };
    const gateway = new ValidatedLlmGateway(
      this.adapterFactory(deterministicResponse),
      {
        allowedProvider: this.policy.provider,
        allowedModel: this.policy.model,
        allowedOutputContractVersion: this.policy.outputContractVersion,
        maxRequestBytes: this.policy.maxRequestBytes,
        maxResponseBytes: this.policy.maxResponseBytes,
        maxProviderInvocationIdBytes: this.policy.maxProviderInvocationIdBytes,
        maxFinalTextBytes: this.policy.maxFinalTextBytes,
        maxToolDefinitions: this.policy.maxToolDefinitions,
        maxToolCalls: this.policy.maxToolCalls,
        maxToolArgumentBytes: this.policy.maxToolArgumentBytes,
      },
    );
    return input.signal === undefined
      ? gateway.invoke(input.request)
      : gateway.invoke(input.request, { signal: input.signal });
  }
}

function deterministicAdapter(response: LlmResponse): LlmGateway {
  return new ScriptedLlmProvider([{ response }]);
}
