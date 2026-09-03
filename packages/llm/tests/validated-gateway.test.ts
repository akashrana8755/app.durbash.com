import type { AgentRunId } from "@durbash/shared";
import { describe, expect, it, vi, type Mock } from "vitest";

import {
  GovernedLlmGateway,
  LlmAdmissionFailure,
  LlmProviderFailure,
  ValidatedLlmGateway,
  type LlmGateway,
  type LlmFailureCode,
  type LlmInvocationOptions,
  type LlmRequest,
  type LlmResponse,
  type ValidatedLlmGatewayOptions,
} from "../src/index.js";

const runId = "01945f1a-8b20-7000-8000-000000000001" as AgentRunId;

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    agentRunId: runId,
    invocationNumber: 1,
    providerConfig: {
      provider: "test-provider",
      model: "test-model",
      configVersion: "config-1",
      temperature: 0,
    },
    outputContractVersion: "contract-1",
    maxOutputTokens: 100,
    timeoutMs: 1_000,
    messages: [{ role: "USER", content: "hello", reference: "message-1" }],
    context: [
      {
        reference: "policy-1",
        source: "SYSTEM_POLICY",
        content: "Use only offered tools.",
        trust: "INSTRUCTION",
      },
    ],
    tools: [
      {
        name: "crm.read@1",
        description: "Read CRM state",
        inputSchema: {
          type: "object",
          properties: { contactId: { type: "string" } },
          required: ["contactId"],
          additionalProperties: false,
        },
      },
    ],
    toolResults: [],
    ...overrides,
  };
}

function response(overrides: Partial<LlmResponse> = {}): LlmResponse {
  return {
    providerInvocationId: "provider-call-1",
    output: { type: "FINAL_RESPONSE", text: "Hello" },
    usage: { inputTokens: 12, outputTokens: 2 },
    durationMs: 99_999,
    ...overrides,
  };
}

function options(
  overrides: Partial<ValidatedLlmGatewayOptions> = {},
): ValidatedLlmGatewayOptions {
  return {
    allowedProvider: "test-provider",
    allowedModel: "test-model",
    allowedOutputContractVersion: "contract-1",
    maxRequestBytes: 16_384,
    maxResponseBytes: 4_096,
    maxProviderInvocationIdBytes: 128,
    maxFinalTextBytes: 1_024,
    maxToolDefinitions: 8,
    maxToolCalls: 8,
    maxToolArgumentBytes: 1_024,
    ...overrides,
  };
}

type AdapterInvocation = (
  input: LlmRequest,
  invocationOptions?: LlmInvocationOptions,
) => Promise<LlmResponse>;

interface AdapterDouble extends LlmGateway {
  readonly invokeMock: Mock<AdapterInvocation>;
}

function adapter(implementation: AdapterInvocation): AdapterDouble {
  const invokeMock = vi.fn(implementation);
  return {
    invoke: (input, invocationOptions) => invokeMock(input, invocationOptions),
    invokeMock,
  };
}

function expectFailure(
  promise: Promise<unknown>,
  expected: Partial<LlmProviderFailure>,
): Promise<void> {
  return expect(promise).rejects.toMatchObject(expected);
}

describe("ValidatedLlmGateway", () => {
  it("validates one attempt and replaces adapter timing with measured duration", async () => {
    const provider = adapter(async () => response());
    const clock = [100, 112];
    const gateway = new ValidatedLlmGateway(
      provider,
      options({ now: () => clock.shift() ?? 112 }),
    );

    await expect(gateway.invoke(request())).resolves.toEqual({
      ...response(),
      durationMs: 12,
    });
    expect(provider.invokeMock).toHaveBeenCalledTimes(1);
    expect(provider.invokeMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(
      AbortSignal,
    );
  });

  it("rejects an unregistered provider or model before calling the adapter", async () => {
    const provider = adapter(async () => response());
    const gateway = new ValidatedLlmGateway(provider, options());

    await expectFailure(
      gateway.invoke(
        request({
          providerConfig: {
            provider: "other-provider",
            model: "test-model",
            configVersion: "config-1",
          },
        }),
      ),
      {
        code: "INVALID_REQUEST",
        retryable: false,
        safeMessage: "The model provider configuration is not allowed",
      },
    );
    expect(provider.invokeMock).not.toHaveBeenCalled();
  });

  it("rejects an unregistered output contract before calling the adapter", async () => {
    const provider = adapter(async () => response());
    const gateway = new ValidatedLlmGateway(provider, options());

    await expectFailure(
      gateway.invoke(request({ outputContractVersion: "other-contract" })),
      {
        code: "INVALID_REQUEST",
        retryable: false,
        safeMessage: "The model output contract is not allowed",
      },
    );
    expect(provider.invokeMock).not.toHaveBeenCalled();
  });

  it("rejects malformed, oversized, or duplicate offered-tool requests", async () => {
    const provider = adapter(async () => response());
    const duplicateTools = [request().tools[0]!, request().tools[0]!];
    const distinctTools = [
      request().tools[0]!,
      { ...request().tools[0]!, name: "crm.other@1" },
    ];
    const sparseTools = new Array<LlmRequest["tools"][number]>(1);
    const decoratedMessages = [...request().messages];
    Object.assign(decoratedMessages, { secret: "not serialized" });
    const missingToolArguments = {
      toolCallId: "call-1",
      toolName: "crm.read@1",
      status: "SUCCEEDED",
      content: { contactId: "contact-1" },
    } as unknown as LlmRequest["toolResults"][number];

    for (const [input, gatewayOptions] of [
      [{ ...request(), unexpected: true } as unknown as LlmRequest, options()],
      [request(), options({ maxRequestBytes: 32 })],
      [request({ tools: duplicateTools }), options()],
      [request({ tools: distinctTools }), options({ maxToolDefinitions: 1 })],
      [request({ tools: sparseTools }), options()],
      [request({ messages: decoratedMessages }), options()],
      [request({ toolResults: [missingToolArguments] }), options()],
    ] as const) {
      const gateway = new ValidatedLlmGateway(provider, gatewayOptions);
      await expectFailure(gateway.invoke(input), {
        code: "INVALID_REQUEST",
        retryable: false,
        safeMessage: "The model request was invalid",
      });
    }
    expect(provider.invokeMock).not.toHaveBeenCalled();
  });

  it("rejects malformed responses and never exposes adapter data", async () => {
    const malformed = {
      ...response(),
      output: { type: "FINAL_RESPONSE", text: "Hello", secret: "private" },
    } as unknown as LlmResponse;
    const provider = adapter(async () => malformed);
    const gateway = new ValidatedLlmGateway(provider, options());

    await expectFailure(gateway.invoke(request()), {
      code: "INVALID_RESPONSE",
      retryable: false,
      safeMessage: "The model provider returned an invalid response",
    });
    expect(provider.invokeMock).toHaveBeenCalledTimes(1);
  });

  it("enforces response, invocation ID, final text, and usage bounds", async () => {
    const cases: readonly [LlmResponse, Partial<ValidatedLlmGatewayOptions>][] =
      [
        [response(), { maxResponseBytes: 32 }],
        [response(), { maxProviderInvocationIdBytes: 4 }],
        [response(), { maxFinalTextBytes: 4 }],
        [response({ usage: { inputTokens: -1, outputTokens: 2 } }), {}],
        [response({ usage: { inputTokens: 1, outputTokens: 101 } }), {}],
        [
          response({
            usage: {
              inputTokens: 1,
              outputTokens: Number.MAX_SAFE_INTEGER + 1,
            },
          }),
          {},
        ],
      ];

    for (const [candidate, optionOverrides] of cases) {
      const provider = adapter(async () => candidate);
      const gateway = new ValidatedLlmGateway(
        provider,
        options(optionOverrides),
      );
      await expectFailure(gateway.invoke(request()), {
        code: "INVALID_RESPONSE",
        safeMessage: "The model provider returned an invalid response",
      });
      expect(provider.invokeMock).toHaveBeenCalledTimes(1);
    }
  });

  it("accepts only unique calls to offered tools within count and argument bounds", async () => {
    const calls = [
      {
        id: "call-1",
        name: "crm.read@1",
        arguments: { contactId: "contact-1" },
      },
    ];
    const valid = response({ output: { type: "TOOL_CALLS", calls } });
    await expect(
      new ValidatedLlmGateway(
        adapter(async () => valid),
        options(),
      ).invoke(request()),
    ).resolves.toMatchObject({ output: valid.output });

    const replayedCall = adapter(async () => valid);
    await expectFailure(
      new ValidatedLlmGateway(replayedCall, options()).invoke(
        request({
          toolResults: [
            {
              toolCallId: "call-1",
              toolName: "crm.read@1",
              arguments: { contactId: "contact-1" },
              status: "SUCCEEDED",
              content: { contactId: "contact-1" },
            },
          ],
        }),
      ),
      { code: "INVALID_RESPONSE", retryable: false },
    );

    const decoratedCalls = [...calls];
    Object.assign(decoratedCalls, { secret: "not serialized" });
    const sparseArguments = new Array<string>(1);
    const decoratedArguments = ["safe"];
    Object.assign(decoratedArguments, { secret: "not serialized" });

    const invalidCases: readonly [
      LlmResponse["output"],
      Partial<ValidatedLlmGatewayOptions>,
    ][] = [
      [{ type: "TOOL_CALLS", calls: [] }, {}],
      [
        {
          type: "TOOL_CALLS",
          calls: [{ ...calls[0]!, name: "unknown.write@1" }],
        },
        {},
      ],
      [
        {
          type: "TOOL_CALLS",
          calls: [calls[0]!, { ...calls[0]!, name: "crm.read@1" }],
        },
        {},
      ],
      [
        {
          type: "TOOL_CALLS",
          calls: [calls[0]!, { ...calls[0]!, id: "call-2" }],
        },
        { maxToolCalls: 1 },
      ],
      [
        {
          type: "TOOL_CALLS",
          calls: [{ ...calls[0]!, arguments: { content: "too-large" } }],
        },
        { maxToolArgumentBytes: 4 },
      ],
      [{ type: "TOOL_CALLS", calls: decoratedCalls }, {}],
      [
        {
          type: "TOOL_CALLS",
          calls: [{ ...calls[0]!, arguments: { values: sparseArguments } }],
        },
        {},
      ],
      [
        {
          type: "TOOL_CALLS",
          calls: [{ ...calls[0]!, arguments: { values: decoratedArguments } }],
        },
        {},
      ],
    ];
    for (const [output, optionOverrides] of invalidCases) {
      const provider = adapter(async () => response({ output }));
      const gateway = new ValidatedLlmGateway(
        provider,
        options(optionOverrides),
      );
      await expectFailure(gateway.invoke(request()), {
        code: "INVALID_RESPONSE",
        retryable: false,
      });
    }
  });

  it("accepts every closed normalized non-tool output variant", async () => {
    const outputs: readonly LlmResponse["output"][] = [
      {
        type: "ESCALATION",
        reasonCode: "HUMAN_REQUIRED",
        safeMessage: "A person needs to review this request.",
      },
      {
        type: "REFUSAL",
        reasonCode: "POLICY_BLOCK",
        safeMessage: "I cannot complete that request.",
      },
      { type: "INVALID", errors: ["output contract mismatch"] },
    ];

    for (const output of outputs) {
      const gateway = new ValidatedLlmGateway(
        adapter(async () => response({ output })),
        options(),
      );
      await expect(gateway.invoke(request())).resolves.toMatchObject({
        output,
      });
    }
  });

  it("keeps request validation anchored to an immutable adapter snapshot", async () => {
    const provider = adapter(async (input) => {
      (input as { maxOutputTokens: number }).maxOutputTokens = 10_000;
      return response({ usage: { inputTokens: 1, outputTokens: 101 } });
    });
    const gateway = new ValidatedLlmGateway(provider, options());

    await expectFailure(gateway.invoke(request()), {
      code: "INVALID_RESPONSE",
      retryable: false,
    });
  });

  it("normalizes declared and unknown adapter failures without hidden retries", async () => {
    const declared = adapter(async () => {
      throw new LlmProviderFailure({
        code: "RATE_LIMITED",
        retryable: false,
        safeMessage: "secret provider response",
      });
    });
    await expectFailure(
      new ValidatedLlmGateway(declared, options()).invoke(request()),
      {
        code: "RATE_LIMITED",
        retryable: false,
        safeMessage: "The model provider rate limit was reached",
      },
    );
    expect(declared.invokeMock).toHaveBeenCalledTimes(1);

    const unknown = adapter(async () => {
      throw new Error("secret transport detail");
    });
    await expectFailure(
      new ValidatedLlmGateway(unknown, options()).invoke(request()),
      {
        code: "INTERNAL",
        retryable: false,
        safeMessage: "The model provider failed unexpectedly",
      },
    );
    expect(unknown.invokeMock).toHaveBeenCalledTimes(1);

    const malformed = adapter(async () => {
      throw new LlmProviderFailure({
        code: "NOT_A_FAILURE_CODE" as LlmFailureCode,
        retryable: true,
        safeMessage: "secret malformed failure",
      });
    });
    await expectFailure(
      new ValidatedLlmGateway(malformed, options()).invoke(request()),
      {
        code: "INTERNAL",
        retryable: false,
        safeMessage: "The model provider failed unexpectedly",
      },
    );
    expect(malformed.invokeMock).toHaveBeenCalledTimes(1);
  });

  it("keeps quota and circuit policy failures closed and non-retryable", async () => {
    const cases = [
      ["QUOTA_EXCEEDED", "The model invocation quota was exceeded"],
      ["CIRCUIT_OPEN", "The model provider circuit is open"],
    ] as const;

    for (const [code, safeMessage] of cases) {
      const provider = adapter(async () => {
        throw new LlmProviderFailure({
          code,
          retryable: true,
          safeMessage: "private local policy detail",
        });
      });
      await expectFailure(
        new ValidatedLlmGateway(provider, options()).invoke(request()),
        { code, retryable: false, safeMessage, message: safeMessage },
      );
    }
  });

  it("does not trust admission provenance asserted by a dispatched adapter", async () => {
    const provider = adapter(async () => {
      throw new LlmAdmissionFailure(
        "QUOTA_EXCEEDED",
        "private local policy detail",
      );
    });
    const failure = await new ValidatedLlmGateway(provider, options())
      .invoke(request())
      .catch((error: unknown) => error);

    expect(provider.invokeMock).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(LlmProviderFailure);
    expect(failure).not.toBeInstanceOf(LlmAdmissionFailure);
    expect(failure).toMatchObject({
      name: "LlmProviderFailure",
      code: "QUOTA_EXCEEDED",
      retryable: false,
      safeMessage: "The model invocation quota was exceeded",
    });
  });

  it("preserves admission provenance attested by the governed boundary", async () => {
    const provider = adapter(async () => response());
    const governed = new GovernedLlmGateway(provider, {
      maxConcurrentInvocations: 1,
      rateLimitWindowMs: 60_000,
      maxRequestsPerWindow: 1,
      maxOutputTokensPerWindow: 1,
      circuitBreakerFailureThreshold: 1,
      circuitBreakerCooldownMs: 30_000,
    });
    const failure = await new ValidatedLlmGateway(governed, options())
      .invoke(request())
      .catch((error: unknown) => error);

    expect(provider.invokeMock).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(LlmAdmissionFailure);
    expect(failure).toMatchObject({
      name: "LlmAdmissionFailure",
      code: "QUOTA_EXCEEDED",
      retryable: false,
      safeMessage: "The model invocation quota was exceeded",
      providerAttempted: false,
    });
  });

  it("enforces the request deadline even when an adapter ignores abort", async () => {
    let receivedSignal: AbortSignal | undefined;
    const provider = adapter((_input, invocationOptions) => {
      receivedSignal = invocationOptions?.signal;
      return new Promise<LlmResponse>(() => undefined);
    });
    const gateway = new ValidatedLlmGateway(provider, options());

    await expectFailure(gateway.invoke(request({ timeoutMs: 5 })), {
      code: "TIMEOUT",
      retryable: true,
      safeMessage: "The model invocation timed out",
    });
    expect(provider.invokeMock).toHaveBeenCalledTimes(1);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("forwards parent cancellation and suppresses its reason", async () => {
    const parent = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let resolveStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const provider = adapter((_input, invocationOptions) => {
      receivedSignal = invocationOptions?.signal;
      resolveStarted?.();
      return new Promise<LlmResponse>(() => undefined);
    });
    const gateway = new ValidatedLlmGateway(provider, options());
    const invocation = gateway.invoke(request(), { signal: parent.signal });

    await started;
    parent.abort(new Error("private shutdown reason"));
    const failure = await invocation.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LlmProviderFailure);
    expect(failure).not.toBeInstanceOf(LlmAdmissionFailure);
    expect(failure).toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      safeMessage: "The model invocation timed out",
    });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("does not dispatch when parent cancellation wins before adapter start", async () => {
    const parent = new AbortController();
    const provider = adapter(async () => response());
    const gateway = new ValidatedLlmGateway(provider, options());
    const invocation = gateway.invoke(request(), { signal: parent.signal });

    parent.abort(new Error("private shutdown reason"));
    const failure = await invocation.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LlmAdmissionFailure);
    expect(failure).toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      safeMessage: "The model invocation timed out",
      providerAttempted: false,
    });
    expect(provider.invokeMock).not.toHaveBeenCalled();
  });

  it("rejects invalid decorator bounds at composition time", () => {
    const provider = adapter(async () => response());
    expect(
      () => new ValidatedLlmGateway(provider, options({ maxResponseBytes: 0 })),
    ).toThrow(/maxResponseBytes must be a positive safe integer/);
    expect(
      () => new ValidatedLlmGateway(provider, options({ allowedModel: " " })),
    ).toThrow(/allowedModel must not be empty/);
    expect(
      () =>
        new ValidatedLlmGateway(
          provider,
          options({ allowedOutputContractVersion: " " }),
        ),
    ).toThrow(/allowedOutputContractVersion must not be empty/);
  });

  it("snapshots bounds so later configuration mutation cannot loosen them", async () => {
    const mutableOptions = options({ maxFinalTextBytes: 4 });
    const gateway = new ValidatedLlmGateway(
      adapter(async () => response()),
      mutableOptions,
    );
    (mutableOptions as { maxFinalTextBytes: number }).maxFinalTextBytes = 1_024;

    await expectFailure(gateway.invoke(request()), {
      code: "INVALID_RESPONSE",
      retryable: false,
    });
  });
});
