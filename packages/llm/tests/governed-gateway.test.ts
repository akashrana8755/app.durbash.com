import { describe, expect, it, vi } from "vitest";

import { agentRunId } from "@durbash/shared";

import {
  GovernedLlmGateway,
  LlmAdmissionFailure,
  LlmProviderFailure,
  ValidatedLlmGateway,
  type GovernedLlmGatewayOptions,
  type GovernedLlmObservation,
  type LlmGateway,
  type LlmRequest,
  type LlmResponse,
} from "../src/index.js";

function request(maxOutputTokens = 100): LlmRequest {
  return {
    agentRunId: agentRunId("10000000-0000-7000-8000-000000000001"),
    invocationNumber: 1,
    providerConfig: {
      provider: "openai",
      model: "gpt-4.1-mini-2025-04-14",
      configVersion: "config-v1",
    },
    outputContractVersion: "phase1-v1",
    maxOutputTokens,
    timeoutMs: 1000,
    messages: [{ role: "USER", content: "Synthetic evaluation input" }],
    context: [],
    tools: [],
    toolResults: [],
  };
}

function response(): LlmResponse {
  return {
    providerInvocationId: "response-1",
    output: { type: "FINAL_RESPONSE", text: "Synthetic response" },
    usage: { inputTokens: 10, outputTokens: 4 },
    durationMs: 1,
  };
}

function options(
  overrides: Partial<GovernedLlmGatewayOptions> = {},
): GovernedLlmGatewayOptions {
  return {
    maxConcurrentInvocations: 2,
    rateLimitWindowMs: 60_000,
    maxRequestsPerWindow: 10,
    maxOutputTokensPerWindow: 10_000,
    circuitBreakerFailureThreshold: 3,
    circuitBreakerCooldownMs: 30_000,
    ...overrides,
  };
}

describe("GovernedLlmGateway", () => {
  it("rejects excess concurrency instead of waiting inside a job lease", async () => {
    let resolveFirst!: (value: LlmResponse) => void;
    const invoke = vi.fn(
      () =>
        new Promise<LlmResponse>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const adapter: LlmGateway = { invoke };
    const gateway = new GovernedLlmGateway(
      adapter,
      options({ maxConcurrentInvocations: 1 }),
    );
    const first = gateway.invoke(request());

    await expect(gateway.invoke(request())).rejects.toMatchObject({
      name: "LlmAdmissionFailure",
      code: "QUOTA_EXCEEDED",
      retryable: false,
      providerAttempted: false,
    });
    resolveFirst(response());
    await expect(first).resolves.toEqual(response());
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("conservatively enforces request and maximum-output-token windows", async () => {
    const adapter: LlmGateway = { invoke: vi.fn(async () => response()) };
    const requestLimited = new GovernedLlmGateway(
      adapter,
      options({ maxRequestsPerWindow: 1 }),
    );
    await requestLimited.invoke(request());
    await expect(requestLimited.invoke(request())).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });

    const tokenLimited = new GovernedLlmGateway(
      adapter,
      options({ maxOutputTokensPerWindow: 150 }),
    );
    await tokenLimited.invoke(request(100));
    await expect(tokenLimited.invoke(request(51))).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
  });

  it("expires fixed-window admissions using the injected clock", async () => {
    let now = 1000;
    const adapter: LlmGateway = { invoke: vi.fn(async () => response()) };
    const gateway = new GovernedLlmGateway(
      adapter,
      options({
        maxRequestsPerWindow: 1,
        rateLimitWindowMs: 1000,
        now: () => now,
      }),
    );
    await gateway.invoke(request());
    await expect(gateway.invoke(request())).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    now = 2000;
    await expect(gateway.invoke(request())).resolves.toEqual(response());
  });

  it("does not let wall-clock correction expire default containment windows", async () => {
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const invoke = vi.fn(async () => response());
      const gateway = new GovernedLlmGateway(
        { invoke },
        options({ maxRequestsPerWindow: 1 }),
      );

      await gateway.invoke(request());
      wallClock.mockReturnValue(Number.MAX_SAFE_INTEGER);
      await expect(gateway.invoke(request())).rejects.toMatchObject({
        code: "QUOTA_EXCEEDED",
        providerAttempted: false,
      });
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      wallClock.mockRestore();
    }
  });

  it("opens and cools down the circuit without dispatching rejected calls", async () => {
    let now = 1000;
    let fail = true;
    const invoke = vi.fn(async () => {
      if (fail) {
        throw new LlmProviderFailure({
          code: "UNAVAILABLE",
          retryable: true,
          safeMessage: "private upstream detail",
        });
      }
      return response();
    });
    const adapter: LlmGateway = { invoke };
    const gateway = new GovernedLlmGateway(
      adapter,
      options({
        circuitBreakerFailureThreshold: 2,
        circuitBreakerCooldownMs: 1000,
        now: () => now,
      }),
    );

    await expect(gateway.invoke(request())).rejects.toBeInstanceOf(
      LlmProviderFailure,
    );
    await expect(gateway.invoke(request())).rejects.toBeInstanceOf(
      LlmProviderFailure,
    );
    const circuitRejection = await gateway
      .invoke(request())
      .catch((error: unknown) => error);
    expect(circuitRejection).toBeInstanceOf(LlmAdmissionFailure);
    expect(circuitRejection).toMatchObject({
      name: "LlmAdmissionFailure",
      code: "CIRCUIT_OPEN",
      providerAttempted: false,
      retryable: false,
    });
    expect(invoke).toHaveBeenCalledTimes(2);

    now = 2000;
    fail = false;
    await expect(gateway.invoke(request())).resolves.toEqual(response());
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("counts only uninterrupted circuit-eligible failure sequences", async () => {
    const failureCodes: ("UNAVAILABLE" | "INVALID_REQUEST")[] = [
      "UNAVAILABLE",
      "INVALID_REQUEST",
      "UNAVAILABLE",
      "UNAVAILABLE",
    ];
    const invoke = vi.fn(async () => {
      const code = failureCodes.shift();
      if (code === undefined) return response();
      throw new LlmProviderFailure({
        code,
        retryable: false,
        safeMessage: "private adapter detail",
      });
    });
    const gateway = new GovernedLlmGateway(
      { invoke },
      options({ circuitBreakerFailureThreshold: 2 }),
    );

    for (const code of [
      "UNAVAILABLE",
      "INVALID_REQUEST",
      "UNAVAILABLE",
      "UNAVAILABLE",
    ]) {
      await expect(gateway.invoke(request())).rejects.toMatchObject({ code });
    }
    await expect(gateway.invoke(request())).rejects.toMatchObject({
      name: "LlmAdmissionFailure",
      code: "CIRCUIT_OPEN",
      providerAttempted: false,
    });
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("leaves provider-health history unchanged across trusted local preflight rejection", async () => {
    const invoke = vi.fn(async () => {
      throw new LlmProviderFailure({
        code: "UNAVAILABLE",
        retryable: true,
        safeMessage: "private adapter detail",
      });
    });
    const validated = new ValidatedLlmGateway(
      { invoke },
      {
        allowedProvider: "openai",
        allowedModel: "gpt-4.1-mini-2025-04-14",
        allowedOutputContractVersion: "phase1-v1",
        maxRequestBytes: 16_384,
        maxResponseBytes: 4_096,
        maxProviderInvocationIdBytes: 128,
        maxFinalTextBytes: 1_024,
        maxToolDefinitions: 8,
        maxToolCalls: 1,
        maxToolArgumentBytes: 1_024,
      },
    );
    const observations: GovernedLlmObservation[] = [];
    const gateway = new GovernedLlmGateway(
      validated,
      options({
        circuitBreakerFailureThreshold: 2,
        observe: (observation) => observations.push(observation),
      }),
    );

    await expect(gateway.invoke(request())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    await expect(
      gateway.invoke({
        ...request(),
        providerConfig: { ...request().providerConfig, model: "not-allowed" },
      }),
    ).rejects.toMatchObject({
      name: "LlmAdmissionFailure",
      code: "INVALID_REQUEST",
      providerAttempted: false,
    });
    await expect(gateway.invoke(request())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    await expect(gateway.invoke(request())).rejects.toMatchObject({
      code: "CIRCUIT_OPEN",
      providerAttempted: false,
    });

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(observations.map(({ decision }) => decision)).toEqual([
      "FAILED",
      "REJECTED_PREFLIGHT",
      "FAILED",
      "REJECTED_CIRCUIT",
    ]);
  });

  it("does not open the provider-health circuit from trusted local timeouts", async () => {
    const invoke = vi.fn(async () => response());
    const validated = new ValidatedLlmGateway(
      { invoke },
      {
        allowedProvider: "openai",
        allowedModel: "gpt-4.1-mini-2025-04-14",
        allowedOutputContractVersion: "phase1-v1",
        maxRequestBytes: 16_384,
        maxResponseBytes: 4_096,
        maxProviderInvocationIdBytes: 128,
        maxFinalTextBytes: 1_024,
        maxToolDefinitions: 8,
        maxToolCalls: 1,
        maxToolArgumentBytes: 1_024,
      },
    );
    const observations: GovernedLlmObservation[] = [];
    const gateway = new GovernedLlmGateway(
      validated,
      options({
        circuitBreakerFailureThreshold: 1,
        observe: (observation) => observations.push(observation),
      }),
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      controller.abort();
      await expect(
        gateway.invoke(request(), { signal: controller.signal }),
      ).rejects.toMatchObject({
        code: "TIMEOUT",
        retryable: false,
        providerAttempted: false,
      });
    }
    await expect(gateway.invoke(request())).resolves.toMatchObject({
      providerInvocationId: "response-1",
      output: { type: "FINAL_RESPONSE", text: "Synthetic response" },
      usage: { inputTokens: 10, outputTokens: 4 },
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(observations.map(({ decision }) => decision)).toEqual([
      "REJECTED_PREFLIGHT",
      "REJECTED_PREFLIGHT",
      "SUCCEEDED",
    ]);
  });

  it("sees normalized response failures inside the circuit boundary", async () => {
    const observations: GovernedLlmObservation[] = [];
    const invoke = vi.fn(async () => response());
    const validationOptions = {
      allowedProvider: "openai",
      allowedModel: "gpt-4.1-mini-2025-04-14",
      allowedOutputContractVersion: "phase1-v1",
      maxRequestBytes: 16_384,
      maxResponseBytes: 4_096,
      maxProviderInvocationIdBytes: 128,
      maxFinalTextBytes: 8,
      maxToolDefinitions: 8,
      maxToolCalls: 1,
      maxToolArgumentBytes: 1_024,
    } as const;
    const validatedProvider = new ValidatedLlmGateway(
      { invoke },
      validationOptions,
    );
    const governed = new GovernedLlmGateway(
      validatedProvider,
      options({
        circuitBreakerFailureThreshold: 1,
        observe: (observation) => observations.push(observation),
      }),
    );
    const gateway = new ValidatedLlmGateway(governed, validationOptions);

    await expect(gateway.invoke(request())).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
    await expect(gateway.invoke(request())).rejects.toMatchObject({
      name: "LlmAdmissionFailure",
      code: "CIRCUIT_OPEN",
      providerAttempted: false,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(observations).toEqual([
      expect.objectContaining({
        decision: "FAILED",
        failureCode: "INVALID_RESPONSE",
      }),
      expect.objectContaining({
        decision: "REJECTED_CIRCUIT",
        failureCode: "CIRCUIT_OPEN",
      }),
    ]);
  });

  it("emits only bounded operational observations and ignores observer failure", async () => {
    const observations: GovernedLlmObservation[] = [];
    const adapter: LlmGateway = { invoke: vi.fn(async () => response()) };
    const gateway = new GovernedLlmGateway(
      adapter,
      options({
        observe: (observation) => {
          observations.push(observation);
          throw new Error("telemetry sink unavailable");
        },
      }),
    );

    await expect(gateway.invoke(request())).resolves.toEqual(response());
    expect(observations).toEqual([
      expect.objectContaining({
        decision: "SUCCEEDED",
        inputTokens: 10,
        outputTokens: 4,
      }),
    ]);
    expect(Object.keys(observations[0]!).sort()).toEqual([
      "decision",
      "durationMs",
      "inputTokens",
      "outputTokens",
    ]);
  });

  it("rejects invalid policy bounds at composition time", () => {
    const adapter: LlmGateway = { invoke: vi.fn(async () => response()) };
    expect(
      () =>
        new GovernedLlmGateway(
          adapter,
          options({ maxConcurrentInvocations: 0 }),
        ),
    ).toThrow(/positive safe integer/);
  });
});
