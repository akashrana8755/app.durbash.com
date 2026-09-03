import { describe, expect, it } from "vitest";

import {
  LlmAdmissionFailure,
  LlmProviderFailure,
  type LlmRequest,
  type LlmResponse,
} from "@durbash/llm";
import { agentRunId } from "@durbash/shared";

import {
  ComposedPhase1ModelGateway,
  PHASE_ONE_MODEL,
} from "./phase1-model-gateway.js";

const policy = {
  provider: "fake",
  model: PHASE_ONE_MODEL,
  outputContractVersion: "phase1-v1",
  maxRequestBytes: 16_384,
  maxResponseBytes: 8_192,
  maxProviderInvocationIdBytes: 128,
  maxFinalTextBytes: 2_048,
  maxToolDefinitions: 4,
  maxToolCalls: 1,
  maxToolArgumentBytes: 2_048,
} as const;

function request(): LlmRequest {
  return {
    agentRunId: agentRunId("10000000-0000-7000-8000-000000000001"),
    invocationNumber: 1,
    providerConfig: {
      provider: "fake",
      model: PHASE_ONE_MODEL,
      configVersion: "config-v1",
    },
    outputContractVersion: "phase1-v1",
    maxOutputTokens: 128,
    timeoutMs: 1_000,
    messages: [{ role: "USER", content: "Hello" }],
    context: [],
    tools: [],
    toolResults: [],
  };
}

describe("ComposedPhase1ModelGateway", () => {
  it("uses the deterministic adapter only through the validated boundary", async () => {
    const gateway = new ComposedPhase1ModelGateway(policy);

    const response = await gateway.invoke({
      request: request(),
      deterministicOutput: { type: "FINAL_RESPONSE", text: "Safe reply" },
      attemptNumber: 2,
    });
    expect(response).toMatchObject({
      providerInvocationId: "scripted-1-2",
      output: { type: "FINAL_RESPONSE", text: "Safe reply" },
      usage: { inputTokens: 129, outputTokens: 32 },
    });
    expect(typeof response.durationMs).toBe("number");
  });

  it("rejects unsupported snapshots before adapter dispatch", async () => {
    let dispatched = false;
    const gateway = new ComposedPhase1ModelGateway(policy, (response) => ({
      invoke: async () => {
        dispatched = true;
        return response;
      },
    }));
    const unsupported = {
      ...request(),
      providerConfig: {
        ...request().providerConfig,
        model: "unregistered-model",
      },
    };

    const failure = await gateway
      .invoke({
        request: unsupported,
        deterministicOutput: { type: "FINAL_RESPONSE", text: "Safe reply" },
        attemptNumber: 1,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LlmAdmissionFailure);
    expect(failure).toMatchObject({
      code: "INVALID_REQUEST",
      retryable: false,
      providerAttempted: false,
    });
    expect(dispatched).toBe(false);
  });

  it("performs exactly one physical adapter attempt and leaves retry policy to Agent Runtime", async () => {
    let factoryCalls = 0;
    let adapterCalls = 0;
    const gateway = new ComposedPhase1ModelGateway(policy, () => {
      factoryCalls += 1;
      return {
        invoke: async () => {
          adapterCalls += 1;
          throw new LlmProviderFailure({
            code: "RATE_LIMITED",
            retryable: false,
            safeMessage: "private provider response",
          });
        },
      };
    });

    await expect(
      gateway.invoke({
        request: request(),
        deterministicOutput: { type: "FINAL_RESPONSE", text: "Safe reply" },
        attemptNumber: 1,
      }),
    ).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: false,
      safeMessage: "The model provider rate limit was reached",
    });
    expect(factoryCalls).toBe(1);
    expect(adapterCalls).toBe(1);
  });

  it("forwards worker-drain cancellation through the composed gateway", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gateway = new ComposedPhase1ModelGateway(policy, () => ({
      invoke: async (_request, options) => {
        receivedSignal = options?.signal;
        markStarted();
        return new Promise<LlmResponse>(() => undefined);
      },
    }));
    const invocation = gateway.invoke({
      request: request(),
      deterministicOutput: { type: "FINAL_RESPONSE", text: "Safe reply" },
      attemptNumber: 1,
      signal: controller.signal,
    });

    await started;
    expect(receivedSignal?.aborted).toBe(false);
    controller.abort(new Error("private drain reason"));
    await expect(invocation).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      safeMessage: "The model invocation timed out",
    });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("does not let an injected adapter bypass the response contract", async () => {
    const malformed = {
      providerInvocationId: "provider-call-1",
      output: {
        type: "FINAL_RESPONSE",
        text: "Safe reply",
        privateField: "must not cross the boundary",
      },
      usage: { inputTokens: 1, outputTokens: 1 },
      durationMs: 1,
    } as unknown as LlmResponse;
    const gateway = new ComposedPhase1ModelGateway(policy, () => ({
      invoke: async () => malformed,
    }));

    await expect(
      gateway.invoke({
        request: request(),
        deterministicOutput: { type: "FINAL_RESPONSE", text: "Safe reply" },
        attemptNumber: 1,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      retryable: false,
      safeMessage: "The model provider returned an invalid response",
    });
  });

  it.each([
    {
      type: "REFUSAL" as const,
      reasonCode: "POLICY_BLOCK",
      safeMessage: "I cannot complete that request.",
    },
    {
      type: "ESCALATION" as const,
      reasonCode: "HUMAN_REQUIRED",
      safeMessage: "A person needs to review this request.",
    },
    {
      type: "INVALID" as const,
      errors: ["output contract mismatch"],
    },
  ])(
    "preserves normalized $type outcomes for runtime policy",
    async (output) => {
      const gateway = new ComposedPhase1ModelGateway(policy);

      await expect(
        gateway.invoke({
          request: request(),
          deterministicOutput: output,
          attemptNumber: 1,
        }),
      ).resolves.toMatchObject({ output });
    },
  );

  it.each([0, -1, 1.5, Number.NaN])(
    "rejects invalid attempt number %s before adapter dispatch",
    async (attemptNumber) => {
      let dispatched = false;
      const gateway = new ComposedPhase1ModelGateway(policy, (response) => ({
        invoke: async () => {
          dispatched = true;
          return response;
        },
      }));

      await expect(
        gateway.invoke({
          request: request(),
          deterministicOutput: { type: "FINAL_RESPONSE", text: "Safe reply" },
          attemptNumber,
        }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST", retryable: false });
      expect(dispatched).toBe(false);
    },
  );
});
