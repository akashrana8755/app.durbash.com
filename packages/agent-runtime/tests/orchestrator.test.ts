import type { ContextPackage } from "@durbash/context";
import {
  ScriptedLlmProvider,
  type LlmResponse,
  type LlmToolCall,
} from "@durbash/llm";
import type {
  AgentId,
  AgentRunId,
  ContextBuildId,
  ConversationId,
  MessageId,
  WorkspaceId,
} from "@durbash/shared";
import type { ToolDefinition, ToolExecutionOutcome } from "@durbash/tools";
import { describe, expect, it, vi } from "vitest";

import {
  AgentRunOrchestrator,
  InMemoryAgentRunStore,
  InMemoryAgentTrace,
  InvalidAgentRunTransition,
  assertAgentRunTransition,
  type AgentContextPort,
  type AgentOutputPort,
  type AgentRunRecord,
  type AgentToolRuntimePort,
} from "../src/index.js";

const workspaceId = "01945f1a-8b20-7000-8000-000000000001" as WorkspaceId;
const runId = "01945f1a-8b20-7000-8000-000000000002" as AgentRunId;
const outputMessageId = "01945f1a-8b20-7000-8000-000000000003" as MessageId;

const context: ContextPackage = {
  buildId: "01945f1a-8b20-7000-8000-000000000004" as ContextBuildId,
  contextPolicyVersion: "phase1-v1",
  scope: {
    workspaceId,
    agentId: "01945f1a-8b20-7000-8000-000000000005" as AgentId,
    agentRunId: runId,
    conversationId: "01945f1a-8b20-7000-8000-000000000006" as ConversationId,
  },
  query: "Can we see that property Sunday?",
  items: [
    {
      reference: "policy-1",
      sourceType: "SYSTEM_POLICY",
      sourceId: "policy-1",
      content: "Never invent availability.",
      authority: "POLICY",
      sensitivity: "INTERNAL",
      provenance: {
        module: "agent",
        entityType: "policy",
        entityId: "policy-1",
      },
      required: true,
      priority: 100,
      estimatedTokens: 6,
    },
    {
      reference: "kb-1",
      sourceType: "KNOWLEDGE",
      sourceId: "chunk-1",
      content: "Sunday viewings are allowed.",
      authority: "REFERENCE",
      sensitivity: "INTERNAL",
      provenance: {
        module: "knowledge",
        entityType: "chunk",
        entityId: "chunk-1",
      },
      required: false,
      priority: 1,
      estimatedTokens: 7,
    },
  ],
  trace: {
    buildId: "01945f1a-8b20-7000-8000-000000000004" as ContextBuildId,
    contextPolicyVersion: "phase1-v1",
    totalTokenBudget: 4_000,
    usedTokens: 13,
    sourceBudgets: {
      SYSTEM_POLICY: 500,
      AGENT_CONFIG: 300,
      CONVERSATION: 1_100,
      CRM: 500,
      MEMORY: 500,
      KNOWLEDGE: 800,
      TOOL_RESULT: 300,
    },
    sourceUsage: {
      SYSTEM_POLICY: 6,
      AGENT_CONFIG: 0,
      CONVERSATION: 0,
      CRM: 0,
      MEMORY: 0,
      KNOWLEDGE: 7,
      TOOL_RESULT: 0,
    },
    decisions: [],
    refreshedSources: [],
    builtAt: "2026-08-31T12:00:00.000Z",
  },
};

const run: AgentRunRecord = {
  id: runId,
  workspaceId,
  agentId: context.scope.agentId,
  conversationId: context.scope.conversationId,
  inputMessageId: "01945f1a-8b20-7000-8000-000000000007" as MessageId,
  conversationVersionAtAdmission: 1,
  status: "CREATED",
  version: 1,
  leaseOwner: "worker-1",
  leaseVersion: 3,
  modelCallCount: 0,
  toolCallCount: 0,
  totalStepCount: 0,
  invalidOutputRepairCount: 0,
  providerRetryCount: 0,
  configuration: {
    agentConfigVersionId: "agent-config-v1",
    toolRegistryVersion: "phase1-v1",
    contextPolicyVersion: "phase1-v1",
    providerConfig: {
      provider: "scripted",
      model: "phase1-deterministic",
      configVersion: "1",
    },
    outputContractVersion: "1",
    maxOutputTokens: 1_000,
    allowedTools: ["crm.update_contact_fields@1"],
  },
  limits: {
    maxModelCalls: 3,
    maxToolCalls: 4,
    maxTotalSteps: 6,
    maxInvalidOutputRepairs: 1,
    maxProviderRetries: 1,
    maxRunDurationMs: 30_000,
  },
  contextBuildId: null,
  outputMessageId: null,
  failure: null,
  terminalReasonCode: null,
  createdAt: "2026-08-31T12:00:00.000Z",
  startedAt: null,
  completedAt: null,
};

const response = (output: LlmResponse["output"], id: string): LlmResponse => ({
  providerInvocationId: id,
  output,
  usage: { inputTokens: 20, outputTokens: 5 },
  durationMs: 0,
});

const definition: ToolDefinition = {
  name: "crm.update_contact_fields@1",
  description: "Update exact Phase 1 CRM fields",
  risk: "LOW_RISK_WRITE",
  sideEffect: "INTERNAL_WRITE",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { budgetMax: { type: "integer" } },
  },
  outputSchema: { type: "object" },
  requiredCapabilities: [],
  requiredPermissions: [],
  allowedEnvironments: ["TEST"],
  contextInvalidations: ["CRM_CHANGED"],
};

function contextPort(): AgentContextPort & {
  build: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
} {
  return {
    build: vi.fn(async () => structuredClone(context)),
    refresh: vi.fn(async () => ({
      ...structuredClone(context),
      buildId: "01945f1a-8b20-7000-8000-000000000008" as ContextBuildId,
    })),
  };
}

function tools(
  execute: (call: LlmToolCall) => Promise<ToolExecutionOutcome>,
): AgentToolRuntimePort {
  return {
    listVisible: () => [definition],
    execute: (_run, call) => execute(call),
  };
}

function outputPort(result: Awaited<ReturnType<AgentOutputPort["finalize"]>>) {
  return {
    finalize: vi.fn(async () => result),
  } satisfies AgentOutputPort;
}

const clock = {
  now: () => new Date("2026-08-31T12:00:00.000Z"),
};

describe("AgentRun state machine", () => {
  it("rejects skipped and terminal transitions", () => {
    expect(() => assertAgentRunTransition("CREATED", "COMPLETED")).toThrow(
      InvalidAgentRunTransition,
    );
    expect(() => assertAgentRunTransition("COMPLETED", "PREPARING")).toThrow(
      InvalidAgentRunTransition,
    );
    expect(() =>
      assertAgentRunTransition("MODEL_RUNNING", "TOOL_REQUESTED"),
    ).not.toThrow();
  });
});

describe("AgentRunOrchestrator", () => {
  it("completes a no-tool run with structured trust and an ownership-checked final write", async () => {
    const store = new InMemoryAgentRunStore([run]);
    const provider = new ScriptedLlmProvider([
      {
        response: response(
          { type: "FINAL_RESPONSE", text: "Sunday works." },
          "model-1",
        ),
      },
    ]);
    const trace = new InMemoryAgentTrace();
    const output = outputPort({ kind: "APPENDED", messageId: outputMessageId });
    const orchestrator = new AgentRunOrchestrator({
      store,
      context: contextPort(),
      tools: tools(async () => {
        throw new Error("tool should not execute");
      }),
      llm: provider,
      output,
      trace,
      clock,
    });

    const result = await orchestrator.execute({
      workspaceId,
      runId,
      lease: { owner: "worker-1", version: 3 },
    });

    expect(result).toMatchObject({ kind: "TERMINAL", status: "COMPLETED" });
    expect(result.kind === "TERMINAL" && result.run.modelCallCount).toBe(1);
    expect(output.finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Sunday works.",
        idempotencyKey: `agent-response:${runId}`,
      }),
    );
    const captured = provider.capturedRequests()[0];
    expect(captured?.context).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: "policy-1",
          trust: "INSTRUCTION",
        }),
        expect.objectContaining({ reference: "kb-1", trust: "UNTRUSTED_DATA" }),
      ]),
    );
    expect(trace.events().map((event) => event.type)).toEqual([
      "CONTEXT",
      "MODEL",
    ]);
    expect(JSON.stringify(trace.events())).not.toContain(
      "Never invent availability",
    );
    expect(JSON.stringify(trace.events())).not.toContain("Sunday works");
  });

  it("executes tools sequentially, refreshes targeted context, and feeds the result back", async () => {
    const store = new InMemoryAgentRunStore([run]);
    const call: LlmToolCall = {
      id: "call-1",
      name: definition.name,
      arguments: { budgetMax: 70 },
    };
    const provider = new ScriptedLlmProvider([
      { response: response({ type: "TOOL_CALLS", calls: [call] }, "model-1") },
      {
        match: { invocationNumber: 2, requiredToolResultCount: 1 },
        response: response(
          { type: "FINAL_RESPONSE", text: "Budget updated." },
          "model-2",
        ),
      },
    ]);
    const contextRuntime = contextPort();
    const execute = vi.fn(async (): Promise<ToolExecutionOutcome> => ({
      status: "SUCCEEDED",
      executionId: "01945f1a-8b20-7000-8000-000000000009" as never,
      toolName: definition.name,
      result: { budgetMax: 70, version: 2 },
      replayed: false,
      contextInvalidations: ["CRM_CHANGED"],
    }));
    const orchestrator = new AgentRunOrchestrator({
      store,
      context: contextRuntime,
      tools: tools(execute),
      llm: provider,
      output: outputPort({ kind: "APPENDED", messageId: outputMessageId }),
      trace: new InMemoryAgentTrace(),
      clock,
    });

    const result = await orchestrator.execute({
      workspaceId,
      runId,
      lease: { owner: "worker-1", version: 3 },
    });

    expect(result).toMatchObject({ kind: "TERMINAL", status: "COMPLETED" });
    if (result.kind === "TERMINAL") {
      expect(result.run.modelCallCount).toBe(2);
      expect(result.run.toolCallCount).toBe(1);
      expect(result.run.totalStepCount).toBe(3);
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(contextRuntime.refresh.mock.calls).toEqual([
      [expect.anything(), expect.anything(), ["CRM_CHANGED"]],
    ]);
    expect(provider.capturedRequests()[1]?.toolResults).toEqual([
      expect.objectContaining({
        toolCallId: "call-1",
        status: "SUCCEEDED",
        content: { budgetMax: 70, version: 2 },
      }),
    ]);
  });

  it("bounds invalid-output repair attempts", async () => {
    const store = new InMemoryAgentRunStore([run]);
    const provider = new ScriptedLlmProvider([
      { response: response({ type: "INVALID", errors: ["bad"] }, "model-1") },
      {
        response: response(
          { type: "INVALID", errors: ["bad again"] },
          "model-2",
        ),
      },
    ]);
    const orchestrator = new AgentRunOrchestrator({
      store,
      context: contextPort(),
      tools: tools(async () => {
        throw new Error("tool should not execute");
      }),
      llm: provider,
      output: outputPort({ kind: "APPENDED", messageId: outputMessageId }),
      trace: new InMemoryAgentTrace(),
      clock,
    });

    const result = await orchestrator.execute({
      workspaceId,
      runId,
      lease: { owner: "worker-1", version: 3 },
    });

    expect(result).toMatchObject({
      kind: "TERMINAL",
      status: "FAILED",
      run: {
        invalidOutputRepairCount: 1,
        failure: { code: "INVALID_MODEL_OUTPUT" },
      },
    });
  });

  it.each([
    {
      label: "denial",
      outcome: {
        status: "DENIED",
        toolName: definition.name,
        reasonCode: "TOOL_RISK_DENIED",
      } satisfies ToolExecutionOutcome,
      expectedContent: { code: "TOOL_RISK_DENIED" },
    },
    {
      label: "approval hold",
      outcome: {
        status: "APPROVAL_REQUIRED",
        toolName: definition.name,
        approvalType: "HUMAN_APPROVAL",
        reasonCode: "TOOL_REQUIRES_HUMAN_APPROVAL",
      } satisfies ToolExecutionOutcome,
      expectedContent: {
        code: "TOOL_REQUIRES_HUMAN_APPROVAL",
        approvalRequired: true,
        approvalType: "HUMAN_APPROVAL",
      },
    },
  ])(
    "feeds a $label back so the model can respond truthfully",
    async (testCase) => {
      const store = new InMemoryAgentRunStore([run]);
      const call: LlmToolCall = {
        id: "held-call",
        name: definition.name,
        arguments: { budgetMax: 70 },
      };
      const provider = new ScriptedLlmProvider([
        {
          response: response({ type: "TOOL_CALLS", calls: [call] }, "model-1"),
        },
        {
          match: { invocationNumber: 2, requiredToolResultCount: 1 },
          response: response(
            {
              type: "FINAL_RESPONSE",
              text: "I could not perform that action.",
            },
            "model-2",
          ),
        },
      ]);
      const execute = vi.fn(async () => testCase.outcome);
      const orchestrator = new AgentRunOrchestrator({
        store,
        context: contextPort(),
        tools: tools(execute),
        llm: provider,
        output: outputPort({ kind: "APPENDED", messageId: outputMessageId }),
        trace: new InMemoryAgentTrace(),
        clock,
      });

      await expect(
        orchestrator.execute({
          workspaceId,
          runId,
          lease: { owner: "worker-1", version: 3 },
        }),
      ).resolves.toMatchObject({ kind: "TERMINAL", status: "COMPLETED" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(provider.capturedRequests()[1]?.toolResults).toEqual([
        expect.objectContaining({
          toolCallId: "held-call",
          status: "DENIED",
          content: testCase.expectedContent,
        }),
      ]);
    },
  );

  it("preflights a multi-call model output before any side effect", async () => {
    const execute = vi.fn(async (): Promise<ToolExecutionOutcome> => ({
      status: "DENIED",
      toolName: definition.name,
      reasonCode: "UNEXPECTED_EXECUTION",
    }));
    const provider = new ScriptedLlmProvider([
      {
        response: response(
          {
            type: "TOOL_CALLS",
            calls: [
              {
                id: "call-1",
                name: definition.name,
                arguments: { budgetMax: 70 },
              },
              {
                id: "call-2",
                name: definition.name,
                arguments: { budgetMax: 80 },
              },
            ],
          },
          "model-1",
        ),
      },
    ]);
    const orchestrator = new AgentRunOrchestrator({
      store: new InMemoryAgentRunStore([run]),
      context: contextPort(),
      tools: tools(execute),
      llm: provider,
      output: outputPort({ kind: "APPENDED", messageId: outputMessageId }),
      trace: new InMemoryAgentTrace(),
      clock,
    });

    await expect(
      orchestrator.execute({
        workspaceId,
        runId,
        lease: { owner: "worker-1", version: 3 },
      }),
    ).resolves.toMatchObject({
      kind: "TERMINAL",
      status: "FAILED",
      run: { failure: { code: "MULTIPLE_TOOL_CALLS_NOT_SUPPORTED" } },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("stops a repeated equivalent proposal without executing it twice", async () => {
    const firstCall: LlmToolCall = {
      id: "call-1",
      name: definition.name,
      arguments: { budgetMax: 70 },
    };
    const repeatedCall: LlmToolCall = { ...firstCall, id: "call-2" };
    const provider = new ScriptedLlmProvider([
      {
        response: response(
          { type: "TOOL_CALLS", calls: [firstCall] },
          "model-1",
        ),
      },
      {
        response: response(
          { type: "TOOL_CALLS", calls: [repeatedCall] },
          "model-2",
        ),
      },
    ]);
    const execute = vi.fn(async (): Promise<ToolExecutionOutcome> => ({
      status: "FAILED",
      executionId: "01945f1a-8b20-7000-8000-000000000009" as never,
      toolName: definition.name,
      error: {
        code: "CRM_VERSION_CONFLICT",
        safeMessage: "The contact changed",
        retryable: false,
        outcome: "NOT_EXECUTED",
      },
      replayed: false,
    }));
    const orchestrator = new AgentRunOrchestrator({
      store: new InMemoryAgentRunStore([run]),
      context: contextPort(),
      tools: tools(execute),
      llm: provider,
      output: outputPort({ kind: "APPENDED", messageId: outputMessageId }),
      trace: new InMemoryAgentTrace(),
      clock,
    });

    await expect(
      orchestrator.execute({
        workspaceId,
        runId,
        lease: { owner: "worker-1", version: 3 },
      }),
    ).resolves.toMatchObject({
      kind: "TERMINAL",
      status: "FAILED",
      run: { failure: { code: "REPEATED_EQUIVALENT_TOOL_CALL" } },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("does not blindly restart a nonterminal run without a durable checkpoint", async () => {
    const active = { ...run, status: "MODEL_RUNNING" as const, version: 4 };
    const provider = new ScriptedLlmProvider([]);
    const orchestrator = new AgentRunOrchestrator({
      store: new InMemoryAgentRunStore([active]),
      context: contextPort(),
      tools: tools(async () => {
        throw new Error("tool should not execute");
      }),
      llm: provider,
      output: outputPort({ kind: "APPENDED", messageId: outputMessageId }),
      trace: new InMemoryAgentTrace(),
      clock,
    });

    await expect(
      orchestrator.execute({
        workspaceId,
        runId,
        lease: { owner: "worker-1", version: 3 },
      }),
    ).resolves.toMatchObject({
      kind: "RECOVERY_REQUIRED",
      reasonCode: "NONTERMINAL_RUN_REQUIRES_CHECKPOINT",
    });
    expect(provider.consumedInvocations).toBe(0);
  });
});
