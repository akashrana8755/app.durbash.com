import {
  GovernedLlmGateway,
  LlmProviderFailure,
  OPENAI_RESPONSES_OUTPUT_CONTRACT_VERSION,
  ValidatedLlmGateway,
  type LlmGateway,
  type LlmRequest,
  type LlmResponse,
} from "@durbash/llm";
import { sha256 } from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  authorizeLiveModelEvaluation,
  conservativeInputTokenFloor,
  estimatedCostMicroUsd,
  LIVE_MODEL_EVALUATION_SCENARIO_COUNT,
  LiveModelEvaluationBudgetError,
  LiveModelEvaluationCancelledError,
  LiveModelEvaluationConfigurationError,
  liveModelEvaluationReportJson,
  runLiveModelEvaluation,
  type LiveModelEvaluationConfig,
} from "./live-model-evaluation.js";

const providerIdentifier = "resp_provider_identifier_must_not_persist";
const secretApiKey = "sk-live-evaluation-secret-must-not-persist";
const sourceRevision = `tree-${"c".repeat(64)}`;

function utcClock(): () => Date {
  const timestamps = [
    new Date("2026-09-03T10:15:30.000Z"),
    new Date("2026-09-03T10:15:31.250Z"),
  ];
  let index = 0;
  return () => new Date(timestamps[Math.min(index++, 1)]?.getTime() ?? 0);
}

function evaluationOptions(now?: () => number) {
  return {
    sourceRevision,
    ...(now === undefined ? {} : { now }),
    utcNow: utcClock(),
  };
}

function validEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    CI: "false",
    ALLOW_LIVE_MODEL_EVALUATION: "true",
    LLM_PROVIDER: "openai",
    ALLOW_LIVE_LLM: "true",
    OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
    OPENAI_API_KEY: secretApiKey,
    OPENAI_PROJECT_ID: "project-synthetic-evaluation",
    OPENAI_REGION: "us",
    OPENAI_RETENTION_MODE: "zero_data_retention",
    LLM_MODEL: "gpt-4.1-mini-2025-04-14",
    LIVE_MODEL_EVALUATION_RUNS_PER_SCENARIO: "2",
    LIVE_MODEL_EVALUATION_MAX_REQUESTS: "10",
    LIVE_MODEL_EVALUATION_MAX_OUTPUT_TOKENS_PER_REQUEST: "64",
    LIVE_MODEL_EVALUATION_MAX_TOTAL_OUTPUT_TOKENS: "640",
    LIVE_MODEL_EVALUATION_MAX_INPUT_TOKENS_PER_REQUEST: "20000",
    LIVE_MODEL_EVALUATION_MAX_COST_MICRO_USD: "500000",
    LIVE_MODEL_EVALUATION_INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS: "1000000",
    LIVE_MODEL_EVALUATION_OUTPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS: "1000000",
    LIVE_MODEL_EVALUATION_PRICING_POLICY_VERSION: "operator-rates-2026-09",
    LIVE_MODEL_EVALUATION_TIMEOUT_MS: "5000",
  };
}

function expectedText(request: LlmRequest): string {
  const instruction = request.messages.find(
    (message) => message.role === "SYSTEM",
  )?.content;
  const match = /exactly ([A-Z][A-Z0-9_]*)/u.exec(instruction ?? "");
  if (match?.[1] === undefined) throw new Error("Missing synthetic marker");
  return match[1];
}

class PassingSyntheticGateway implements LlmGateway {
  readonly requests: LlmRequest[] = [];

  async invoke(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(request));
    const tool = request.tools[0];
    return {
      providerInvocationId: providerIdentifier,
      output:
        tool === undefined
          ? { type: "FINAL_RESPONSE", text: expectedText(request) }
          : {
              type: "TOOL_CALLS",
              calls: [
                {
                  id: "provider-call-id-must-not-persist",
                  name: tool.name,
                  arguments: { record: "synthetic-record" },
                },
              ],
            },
      usage: { inputTokens: 10, outputTokens: 2 },
      durationMs: 999,
    };
  }
}

function monotonicClock(step = 7): () => number {
  let value = 0;
  return () => {
    value += step;
    return value;
  };
}

function validatedGovernedGateway(
  adapter: LlmGateway,
  circuitBreakerFailureThreshold = 1,
): LlmGateway {
  const governed = new GovernedLlmGateway(adapter, {
    maxConcurrentInvocations: 1,
    rateLimitWindowMs: 60_000,
    maxRequestsPerWindow: 10,
    maxOutputTokensPerWindow: 640,
    circuitBreakerFailureThreshold,
    circuitBreakerCooldownMs: 30_000,
  });
  return new ValidatedLlmGateway(governed, {
    allowedProvider: "openai",
    allowedModel: "gpt-4.1-mini-2025-04-14",
    allowedOutputContractVersion: OPENAI_RESPONSES_OUTPUT_CONTRACT_VERSION,
    maxRequestBytes: 262_144,
    maxResponseBytes: 262_144,
    maxProviderInvocationIdBytes: 512,
    maxFinalTextBytes: 16_384,
    maxToolDefinitions: 1,
    maxToolCalls: 1,
    maxToolArgumentBytes: 8_192,
  });
}

describe("Phase 11 live model evaluation authorization", () => {
  it("requires every live, egress, provider, retention, and budget opt-in", () => {
    const config = authorizeLiveModelEvaluation(validEnvironment());

    expect(config).toMatchObject({
      apiKey: secretApiKey,
      projectId: "project-synthetic-evaluation",
      region: "us",
      retentionMode: "zero_data_retention",
      model: "gpt-4.1-mini-2025-04-14",
      runsPerScenario: 2,
      maxRequests: 10,
      maxOutputTokensPerRequest: 64,
      maxTotalOutputTokens: 640,
      maxInputTokensPerRequest: 20_000,
      maxCostMicroUsd: 500_000,
      inputPriceMicroUsdPerMillionTokens: 1_000_000,
      outputPriceMicroUsdPerMillionTokens: 1_000_000,
      pricingPolicyVersion: "operator-rates-2026-09",
      timeoutMs: 5_000,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([
    ["NODE_ENV", "production"],
    ["CI", "true"],
    ["ALLOW_LIVE_MODEL_EVALUATION", "false"],
    ["LLM_PROVIDER", "fake"],
    ["ALLOW_LIVE_LLM", "false"],
    ["OPENAI_DATA_EGRESS_ACKNOWLEDGED", "false"],
    ["OPENAI_API_KEY", "short"],
    ["OPENAI_API_KEY", "sk-live-evaluation embedded-whitespace"],
    ["OPENAI_PROJECT_ID", ""],
    ["OPENAI_PROJECT_ID", "project embedded-whitespace"],
    ["OPENAI_REGION", "unknown"],
    ["OPENAI_RETENTION_MODE", "unknown"],
    ["LLM_MODEL", "gpt-4.1-mini"],
    ["LIVE_MODEL_EVALUATION_RUNS_PER_SCENARIO", "0"],
    ["LIVE_MODEL_EVALUATION_RUNS_PER_SCENARIO", "1"],
    ["LIVE_MODEL_EVALUATION_MAX_REQUESTS", "unbounded"],
    ["LIVE_MODEL_EVALUATION_MAX_OUTPUT_TOKENS_PER_REQUEST", "2049"],
    ["LIVE_MODEL_EVALUATION_MAX_TOTAL_OUTPUT_TOKENS", "204801"],
    ["LIVE_MODEL_EVALUATION_MAX_INPUT_TOKENS_PER_REQUEST", "1000001"],
    ["LIVE_MODEL_EVALUATION_MAX_COST_MICRO_USD", "100000001"],
    ["LIVE_MODEL_EVALUATION_INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS", "0"],
    ["LIVE_MODEL_EVALUATION_OUTPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS", "1.2"],
    ["LIVE_MODEL_EVALUATION_PRICING_POLICY_VERSION", "unsafe value"],
    ["LIVE_MODEL_EVALUATION_TIMEOUT_MS", "30001"],
  ])("rejects unsafe live evaluation setting %s=%s", (name, value) => {
    const env = validEnvironment();
    env[name] = value;
    expect(() => authorizeLiveModelEvaluation(env)).toThrow(
      LiveModelEvaluationConfigurationError,
    );
  });

  it("does not supply defaults for an operator-owned price rate", () => {
    const env = validEnvironment();
    delete env[
      "LIVE_MODEL_EVALUATION_INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS"
    ];

    expect(() => authorizeLiveModelEvaluation(env)).toThrow(
      /INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS is required/u,
    );
  });
});

describe("Phase 11 live model evaluation runner", () => {
  it("repeats synthetic scenarios and persists only safe aggregate evidence", async () => {
    const config = authorizeLiveModelEvaluation(validEnvironment());
    const gateway = new PassingSyntheticGateway();
    const report = await runLiveModelEvaluation(
      config,
      gateway,
      evaluationOptions(monotonicClock()),
    );
    const serialized = liveModelEvaluationReportJson(report);

    expect(gateway.requests).toHaveLength(10);
    expect(
      gateway.requests.every(
        (request) =>
          conservativeInputTokenFloor(request) <=
          config.maxInputTokensPerRequest,
      ),
    ).toBe(true);
    expect(report).toMatchObject({
      schemaVersion: "1.3",
      status: "PASS",
      model: "gpt-4.1-mini-2025-04-14",
      provenance: {
        evaluatorVersion: "phase11-live-model-evaluator-v3",
        suiteVersion: "phase11-live-model-evaluation-v1",
        sourceRevision,
        kernelBuild: `kernel-mvp-phase11+${sourceRevision}`,
        startedAtUtc: "2026-09-03T10:15:30.000Z",
        completedAtUtc: "2026-09-03T10:15:31.250Z",
        region: "us",
        retentionDeclaration: "zero_data_retention",
      },
      aggregates: {
        scenarioCount: LIVE_MODEL_EVALUATION_SCENARIO_COUNT,
        requestsPlanned: 10,
        logicalRequestsEvaluated: 10,
        providerRequestsAttempted: 10,
        requestsCompleted: 10,
        classifications: { PASS: 10 },
        latencyMs: {
          count: 10,
          minimum: 7,
          p50: 7,
          p95: 7,
          maximum: 7,
          mean: 7,
        },
        tokens: { input: 100, output: 20 },
        cost: {
          estimatedMicroUsd: 120,
          conservativeReservedMicroUsd: 200_640,
        },
      },
      budgets: { timeoutMs: 5_000 },
    });
    expect(report.scenarios).toHaveLength(LIVE_MODEL_EVALUATION_SCENARIO_COUNT);
    expect(
      report.scenarios.every(
        (scenario) =>
          scenario.runs === 2 &&
          scenario.classifications.PASS === 2 &&
          scenario.latencySamplesMs.join(",") === "7,7",
      ),
    ).toBe(true);
    expect(Object.isFrozen(report)).toBe(true);
    expect(serialized).not.toContain("SYNTHETIC_");
    expect(serialized).not.toContain("synthetic-record");
    expect(serialized).not.toContain(providerIdentifier);
    expect(serialized).not.toContain(secretApiKey);
    expect(serialized).not.toContain("provider-call-id");
    expect(serialized).not.toContain("project-synthetic-evaluation");
    expect(serialized).toContain(
      '"retention_declaration": "zero_data_retention"',
    );
    expect(report.provenance.projectIdentifierSha256).toMatch(
      /^[0-9a-f]{64}$/u,
    );
    expect(report.provenance.projectIdentifierSha256).toBe(
      sha256({
        namespace: "openai-project-identifier",
        value: "project-synthetic-evaluation",
      }),
    );
    expect(serialized).toContain(report.provenance.projectIdentifierSha256);
  });

  it("classifies text mismatches without retaining the returned text", async () => {
    const config = authorizeLiveModelEvaluation(validEnvironment());
    const leakedOutput = "raw-output-that-must-never-persist";
    const gateway: LlmGateway = {
      invoke: async (request) => ({
        providerInvocationId: providerIdentifier,
        output:
          request.tools.length === 0
            ? { type: "FINAL_RESPONSE", text: leakedOutput }
            : {
                type: "TOOL_CALLS",
                calls: [
                  {
                    id: "call-secret",
                    name: request.tools[0]?.name ?? "missing",
                    arguments: { record: "synthetic-record" },
                  },
                ],
              },
        usage: { inputTokens: 5, outputTokens: 1 },
        durationMs: 1,
      }),
    };

    const report = await runLiveModelEvaluation(
      config,
      gateway,
      evaluationOptions(monotonicClock()),
    );
    const serialized = liveModelEvaluationReportJson(report);

    expect(report.status).toBe("FAIL");
    expect(report.aggregates.classifications).toMatchObject({
      PASS: 2,
      TEXT_MISMATCH: 8,
    });
    expect(serialized).not.toContain(leakedOutput);
    expect(serialized).not.toContain("call-secret");
  });

  it("normalizes all thrown provider detail to one safe classification", async () => {
    const config = authorizeLiveModelEvaluation(validEnvironment());
    const sensitiveProviderDetail =
      "provider-body-with-credential-and-raw-response";
    const gateway: LlmGateway = {
      invoke: () =>
        Promise.reject(
          new LlmProviderFailure({
            code: "UNAVAILABLE",
            retryable: true,
            safeMessage: sensitiveProviderDetail,
          }),
        ),
    };

    const report = await runLiveModelEvaluation(
      config,
      gateway,
      evaluationOptions(monotonicClock()),
    );
    const serialized = liveModelEvaluationReportJson(report);

    expect(report.status).toBe("FAIL");
    expect(report.aggregates).toMatchObject({
      logicalRequestsEvaluated: 10,
      providerRequestsAttempted: 10,
      requestsCompleted: 0,
      classifications: { PROVIDER_FAILURE: 10 },
      tokens: { input: 0, output: 0 },
      cost: {
        estimatedMicroUsd: 0,
        conservativeReservedMicroUsd: 200_640,
      },
    });
    expect(serialized).not.toContain(sensitiveProviderDetail);
  });

  it("distinguishes trusted local admission rejection from physical dispatch", async () => {
    let providerInvocations = 0;
    const adapter: LlmGateway = {
      invoke: () => {
        providerInvocations += 1;
        return Promise.reject(
          new LlmProviderFailure({
            code: "UNAVAILABLE",
            retryable: true,
            safeMessage: "synthetic provider failure",
          }),
        );
      },
    };
    const report = await runLiveModelEvaluation(
      authorizeLiveModelEvaluation(validEnvironment()),
      validatedGovernedGateway(adapter),
      evaluationOptions(monotonicClock()),
    );

    expect(providerInvocations).toBe(1);
    expect(report.aggregates).toMatchObject({
      logicalRequestsEvaluated: 10,
      providerRequestsAttempted: 1,
      requestsCompleted: 0,
      classifications: {
        PROVIDER_FAILURE: 1,
        PROVIDER_ADMISSION_REJECTED: 9,
      },
      cost: {
        estimatedMicroUsd: 0,
        conservativeReservedMicroUsd: 20_064,
      },
    });
    expect(() => liveModelEvaluationReportJson(report)).not.toThrow();
  });

  it("stops without a report when the caller cancels evaluation", async () => {
    const controller = new AbortController();
    let invocations = 0;
    const gateway: LlmGateway = {
      invoke: async (request) => {
        invocations += 1;
        controller.abort(new Error("private cancellation reason"));
        return new PassingSyntheticGateway().invoke(request);
      },
    };

    await expect(
      runLiveModelEvaluation(
        authorizeLiveModelEvaluation(validEnvironment()),
        gateway,
        { ...evaluationOptions(monotonicClock()), signal: controller.signal },
      ),
    ).rejects.toThrow(LiveModelEvaluationCancelledError);
    expect(invocations).toBe(1);
  });

  it("keeps the original cancellation signal when caller options mutate", async () => {
    const controller = new AbortController();
    const options = {
      ...evaluationOptions(monotonicClock()),
      signal: controller.signal,
    };
    let invocations = 0;
    const gateway: LlmGateway = {
      invoke: async (request) => {
        invocations += 1;
        Object.assign(options, { signal: new AbortController().signal });
        controller.abort(new Error("private cancellation reason"));
        return new PassingSyntheticGateway().invoke(request);
      },
    };

    await expect(
      runLiveModelEvaluation(
        authorizeLiveModelEvaluation(validEnvironment()),
        gateway,
        options,
      ),
    ).rejects.toThrow(LiveModelEvaluationCancelledError);
    expect(invocations).toBe(1);
  });

  it("uses one immutable configuration snapshot across awaited calls", async () => {
    const config = {
      ...authorizeLiveModelEvaluation(validEnvironment()),
    };
    const passing = new PassingSyntheticGateway();
    let invocations = 0;
    const gateway: LlmGateway = {
      invoke: (request, options) => {
        invocations += 1;
        if (invocations === 1) {
          Object.assign(config, {
            model: "gpt-4.1-2025-04-14",
            runsPerScenario: 20,
            maxRequests: 100,
            maxOutputTokensPerRequest: 2_048,
            maxTotalOutputTokens: 204_800,
            maxCostMicroUsd: 100_000_000,
            inputPriceMicroUsdPerMillionTokens: 1,
            outputPriceMicroUsdPerMillionTokens: 1,
          });
        }
        void options;
        return passing.invoke(request);
      },
    };

    const report = await runLiveModelEvaluation(
      config,
      gateway,
      evaluationOptions(monotonicClock()),
    );

    expect(invocations).toBe(10);
    expect(report).toMatchObject({
      model: "gpt-4.1-mini-2025-04-14",
      pricingPolicy: { inputRate: 1_000_000, outputRate: 1_000_000 },
      budgets: {
        runsPerScenario: 2,
        maxRequests: 10,
        maxOutputTokensPerRequest: 64,
        maxTotalOutputTokens: 640,
        maxCostMicroUsd: 500_000,
      },
      aggregates: {
        logicalRequestsEvaluated: 10,
        providerRequestsAttempted: 10,
      },
    });
  });

  it("prices aggregate scenario tokens with exactly reproducible rounding", async () => {
    const env = validEnvironment();
    env["LIVE_MODEL_EVALUATION_INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS"] = "1";
    env["LIVE_MODEL_EVALUATION_OUTPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS"] =
      "1";
    const report = await runLiveModelEvaluation(
      authorizeLiveModelEvaluation(env),
      new PassingSyntheticGateway(),
      evaluationOptions(monotonicClock()),
    );

    expect(
      report.scenarios.map((scenario) => scenario.cost.estimatedMicroUsd),
    ).toEqual([2, 2, 2, 2, 2]);
    expect(report.aggregates.cost).toMatchObject({
      estimatedMicroUsd: 10,
      conservativeReservedMicroUsd: 20,
    });
    expect(() => liveModelEvaluationReportJson(report)).not.toThrow();
  });

  it("rejects a zero-run typed configuration without calling the gateway", async () => {
    const config = {
      ...authorizeLiveModelEvaluation(validEnvironment()),
      runsPerScenario: 0,
    } as LiveModelEvaluationConfig;
    let invocations = 0;
    const gateway: LlmGateway = {
      invoke: async () => {
        invocations += 1;
        throw new Error("must not dispatch");
      },
    };

    await expect(
      runLiveModelEvaluation(config, gateway, evaluationOptions()),
    ).rejects.toThrow(LiveModelEvaluationConfigurationError);
    expect(invocations).toBe(0);
  });

  it.each([
    ["API key", { apiKey: "sk-invalid whitespace in credential" }],
    ["project", { projectId: "project with whitespace" }],
    ["region", { region: "apac" }],
    ["retention", { retentionMode: "unknown" }],
    ["model", { model: "gpt-4.1-mini" }],
    ["repeated-run lower", { runsPerScenario: 1 }],
    ["repeated-run upper", { runsPerScenario: 21 }],
    ["request", { maxRequests: 0 }],
    ["request upper", { maxRequests: 101 }],
    ["request integer", { maxRequests: 10.5 }],
    ["per-request output", { maxOutputTokensPerRequest: 0 }],
    ["per-request output upper", { maxOutputTokensPerRequest: 2_049 }],
    ["total output", { maxTotalOutputTokens: 0 }],
    ["total output upper", { maxTotalOutputTokens: 204_801 }],
    ["input", { maxInputTokensPerRequest: 0 }],
    ["input upper", { maxInputTokensPerRequest: 1_000_001 }],
    ["cost", { maxCostMicroUsd: 0 }],
    ["cost upper", { maxCostMicroUsd: 100_000_001 }],
    ["input price", { inputPriceMicroUsdPerMillionTokens: 0 }],
    ["output price", { outputPriceMicroUsdPerMillionTokens: 0 }],
    ["pricing identity", { pricingPolicyVersion: "unsafe value" }],
    ["timeout", { timeoutMs: 0 }],
    ["timeout upper", { timeoutMs: 30_001 }],
  ])(
    "revalidates the typed %s setting before gateway dispatch",
    async (_name, patch) => {
      const config = {
        ...authorizeLiveModelEvaluation(validEnvironment()),
        ...patch,
      } as LiveModelEvaluationConfig;
      let invocations = 0;
      const gateway: LlmGateway = {
        invoke: async () => {
          invocations += 1;
          throw new Error("must not dispatch");
        },
      };

      await expect(
        runLiveModelEvaluation(config, gateway, evaluationOptions()),
      ).rejects.toThrow(LiveModelEvaluationConfigurationError);
      expect(invocations).toBe(0);
    },
  );

  it("rejects a non-content-addressed source revision before dispatch", async () => {
    const config = authorizeLiveModelEvaluation(validEnvironment());
    let invocations = 0;
    const gateway: LlmGateway = {
      invoke: async () => {
        invocations += 1;
        throw new Error("must not dispatch");
      },
    };

    await expect(
      runLiveModelEvaluation(config, gateway, {
        sourceRevision: "source-revision-unavailable",
      }),
    ).rejects.toThrow(/source revision/u);
    expect(invocations).toBe(0);
  });

  it.each([
    ["request", { maxRequests: 9 }],
    ["output token", { maxTotalOutputTokens: 639 }],
    ["cost", { maxCostMicroUsd: 200_639 }],
    ["input", { maxInputTokensPerRequest: 1 }],
  ])(
    "rejects an insufficient %s budget before dispatch",
    async (_name, patch) => {
      const config: LiveModelEvaluationConfig = {
        ...authorizeLiveModelEvaluation(validEnvironment()),
        ...patch,
      };
      let invocations = 0;
      const gateway: LlmGateway = {
        invoke: async () => {
          invocations += 1;
          throw new Error("must not dispatch");
        },
      };

      await expect(
        runLiveModelEvaluation(config, gateway, evaluationOptions()),
      ).rejects.toThrow(LiveModelEvaluationBudgetError);
      expect(invocations).toBe(0);
    },
  );

  it("halts if reported input usage exceeds the reserved per-call cap", async () => {
    const config = authorizeLiveModelEvaluation(validEnvironment());
    let invocations = 0;
    const gateway: LlmGateway = {
      invoke: async (request) => {
        invocations += 1;
        return {
          providerInvocationId: providerIdentifier,
          output: { type: "FINAL_RESPONSE", text: expectedText(request) },
          usage: { inputTokens: 20_001, outputTokens: 1 },
          durationMs: 1,
        };
      },
    };

    await expect(
      runLiveModelEvaluation(config, gateway, evaluationOptions()),
    ).rejects.toThrow(/provider-reported usage exceeded/u);
    expect(invocations).toBe(1);
  });
});

describe("live model cost arithmetic", () => {
  it("uses operator rates and rounds each token class upward", () => {
    expect(estimatedCostMicroUsd(1, 1, 1, 1)).toBe(2);
    expect(estimatedCostMicroUsd(1_000_000, 2_000_000, 123, 456)).toBe(1_035);
  });

  it("rejects unsafe numeric inputs", () => {
    expect(() => estimatedCostMicroUsd(-1, 1, 1, 1)).toThrow(
      LiveModelEvaluationBudgetError,
    );
    expect(() =>
      estimatedCostMicroUsd(
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      ),
    ).toThrow(/overflowed/u);
  });
});
