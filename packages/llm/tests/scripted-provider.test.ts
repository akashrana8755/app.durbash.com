import type { AgentRunId } from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  LlmProviderFailure,
  ScriptedLlmProvider,
  type LlmRequest,
  type LlmResponse,
} from "../src/index.js";

const runId = "01945f1a-8b20-7000-8000-000000000001" as AgentRunId;

function request(invocationNumber = 1): LlmRequest {
  return {
    agentRunId: runId,
    invocationNumber,
    providerConfig: {
      provider: "scripted",
      model: "phase1-deterministic",
      configVersion: "1",
    },
    outputContractVersion: "1",
    maxOutputTokens: 1_000,
    timeoutMs: 30_000,
    messages: [{ role: "USER", content: "hello" }],
    context: [],
    tools: [],
    toolResults: [],
  };
}

const response: LlmResponse = {
  providerInvocationId: "script-1",
  output: { type: "FINAL_RESPONSE", text: "Hello" },
  usage: { inputTokens: 4, outputTokens: 1 },
  durationMs: 0,
};

describe("ScriptedLlmProvider", () => {
  it("consumes matching steps and captures defensive request copies", async () => {
    const provider = new ScriptedLlmProvider([
      { match: { invocationNumber: 1 }, response },
    ]);
    const mutableRequest = request();

    await expect(provider.invoke(mutableRequest)).resolves.toEqual(response);

    expect(provider.consumedInvocations).toBe(1);
    expect(provider.remainingInvocations).toBe(0);
    expect(provider.capturedRequests()).toEqual([mutableRequest]);
  });

  it("fails closed when the invocation does not match the script", async () => {
    const provider = new ScriptedLlmProvider([
      { match: { invocationNumber: 2 }, response },
    ]);

    await expect(provider.invoke(request(1))).rejects.toMatchObject({
      code: "SCRIPT_MISMATCH",
      retryable: false,
    } satisfies Partial<LlmProviderFailure>);
    expect(provider.consumedInvocations).toBe(0);
  });

  it("models deterministic provider failures", async () => {
    const provider = new ScriptedLlmProvider([
      {
        failure: {
          code: "TIMEOUT",
          retryable: true,
          safeMessage: "Model invocation timed out",
        },
      },
    ]);

    await expect(provider.invoke(request())).rejects.toBeInstanceOf(
      LlmProviderFailure,
    );
    expect(provider.consumedInvocations).toBe(1);
  });

  it("honors an aborted invocation without consuming its script", async () => {
    const provider = new ScriptedLlmProvider([{ response }]);
    const controller = new AbortController();
    controller.abort(new Error("private shutdown reason"));

    await expect(
      provider.invoke(request(), { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      safeMessage: "The model invocation timed out",
    } satisfies Partial<LlmProviderFailure>);
    expect(provider.consumedInvocations).toBe(0);
    expect(provider.capturedRequests()).toEqual([]);
  });
});
