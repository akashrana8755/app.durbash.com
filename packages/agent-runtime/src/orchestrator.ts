import type { ContextItem, ContextPackage } from "@durbash/context";
import {
  LlmProviderFailure,
  type JsonValue,
  type LlmContextTrust,
  type LlmGateway,
  type LlmMessage,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
  type LlmToolResult,
} from "@durbash/llm";
import { sha256, type Clock } from "@durbash/shared";
import type { ToolExecutionOutcome, ToolJsonValue } from "@durbash/tools";

import type {
  AgentContextTraceSnapshot,
  AgentContextPort,
  AgentModelInvocationTrace,
  AgentOutputPort,
  AgentToolExecutionTrace,
  AgentToolRuntimePort,
  AgentTracePort,
} from "./ports.js";
import {
  isTerminalAgentRunStatus,
  type AgentRunStatus,
} from "./state-machine.js";
import type {
  AgentRunFailure,
  AgentRunRecord,
  AgentRunStore,
  AgentRunTransitionPatch,
  ExecuteAgentRunInput,
  ExecuteAgentRunOutcome,
} from "./types.js";
import { assertAgentRunLimits } from "./types.js";

class TransitionAborted extends Error {
  constructor(
    readonly kind: "LEASE_LOST" | "CONFLICT" | "NOT_FOUND",
    readonly run: AgentRunRecord | null,
  ) {
    super(kind);
    this.name = "TransitionAborted";
  }
}

function trustFor(item: ContextItem): LlmContextTrust {
  if (
    item.sourceType === "SYSTEM_POLICY" ||
    item.sourceType === "AGENT_CONFIG"
  ) {
    return "INSTRUCTION";
  }
  if (item.sourceType === "CRM" || item.sourceType === "TOOL_RESULT") {
    return "TRUSTED_DATA";
  }
  return "UNTRUSTED_DATA";
}

function asLlmValue(value: ToolJsonValue): JsonValue {
  return value;
}

function failureResult(
  call: LlmToolCall,
  code: string,
  safeMessage: string,
): LlmToolResult {
  return {
    toolCallId: call.id,
    toolName: call.name,
    arguments: structuredClone(call.arguments),
    status: "FAILED",
    content: { code, message: safeMessage },
  };
}

function toolResult(
  call: LlmToolCall,
  outcome: ToolExecutionOutcome,
): LlmToolResult | null {
  switch (outcome.status) {
    case "SUCCEEDED":
      return {
        toolCallId: call.id,
        toolName: call.name,
        arguments: structuredClone(call.arguments),
        status: "SUCCEEDED",
        content: asLlmValue(outcome.result),
      };
    case "FAILED":
      return failureResult(call, outcome.error.code, outcome.error.safeMessage);
    case "INVALID_ARGUMENTS":
      return failureResult(
        call,
        "INVALID_TOOL_ARGUMENTS",
        "The proposed tool arguments did not match the tool contract",
      );
    case "DENIED":
      return {
        toolCallId: call.id,
        toolName: call.name,
        arguments: structuredClone(call.arguments),
        status: "DENIED",
        content: { code: outcome.reasonCode },
      };
    case "APPROVAL_REQUIRED":
      return {
        toolCallId: call.id,
        toolName: call.name,
        arguments: structuredClone(call.arguments),
        status: "DENIED",
        content: {
          code: outcome.reasonCode,
          approvalRequired: true,
          approvalType: outcome.approvalType,
        },
      };
    case "IN_PROGRESS":
    case "CONFLICT":
      return null;
  }
}

function normalizedProviderFailure(error: unknown): AgentRunFailure {
  if (error instanceof LlmProviderFailure) {
    return {
      code: `LLM_${error.code}`,
      safeMessage: error.safeMessage,
      retryable: error.retryable,
      reconciliationRequired: false,
    };
  }
  return {
    code: "AGENT_RUNTIME_FAILURE",
    safeMessage: "The agent run could not be completed safely",
    retryable: false,
    reconciliationRequired: false,
  };
}

function contextTraceSnapshot(
  context: ContextPackage,
): AgentContextTraceSnapshot {
  return {
    buildId: context.buildId,
    contextPolicyVersion: context.contextPolicyVersion,
    items: context.items.map(({ content, ...item }) => {
      void content;
      return structuredClone(item);
    }),
    trace: structuredClone(context.trace),
  };
}

function modelResponseTrace(
  request: LlmRequest,
  response: LlmResponse,
): AgentModelInvocationTrace {
  return {
    outcome: "RESPONSE",
    invocationNumber: request.invocationNumber,
    provider: request.providerConfig.provider,
    model: request.providerConfig.model,
    providerInvocationId: response.providerInvocationId,
    outputType: response.output.type,
    contextReferences: request.context.map((entry) => entry.reference),
    visibleToolNames: request.tools.map((tool) => tool.name),
    toolResultCallIds: request.toolResults.map((result) => result.toolCallId),
    requestedToolCalls:
      response.output.type === "TOOL_CALLS"
        ? response.output.calls.map((call) => ({
            id: call.id,
            name: call.name,
            argumentsHash: sha256(call.arguments),
          }))
        : [],
    usage: structuredClone(response.usage),
    durationMs: response.durationMs,
  };
}

function modelFailureTrace(
  request: LlmRequest,
  failure: AgentRunFailure,
): AgentModelInvocationTrace {
  return {
    outcome: "FAILURE",
    invocationNumber: request.invocationNumber,
    provider: request.providerConfig.provider,
    model: request.providerConfig.model,
    failureCode: failure.code,
    retryable: failure.retryable,
    contextReferences: request.context.map((entry) => entry.reference),
    visibleToolNames: request.tools.map((tool) => tool.name),
    toolResultCallIds: request.toolResults.map((result) => result.toolCallId),
  };
}

function toolExecutionTrace(
  call: {
    readonly id: string;
    readonly name: string;
    readonly arguments: unknown;
  },
  outcome: ToolExecutionOutcome,
): AgentToolExecutionTrace {
  const base = {
    toolCallId: call.id,
    toolName: call.name,
    argumentsHash: sha256(call.arguments),
    outcomeStatus: outcome.status,
  } as const;
  switch (outcome.status) {
    case "SUCCEEDED":
      return {
        ...base,
        executionId: outcome.executionId,
        replayed: outcome.replayed,
      };
    case "FAILED":
      return {
        ...base,
        ...(outcome.executionId === undefined
          ? {}
          : { executionId: outcome.executionId }),
        errorCode: outcome.error.code,
        replayed: outcome.replayed,
      };
    case "IN_PROGRESS":
    case "CONFLICT":
      return { ...base, executionId: outcome.executionId };
    case "DENIED":
    case "APPROVAL_REQUIRED":
      return { ...base, errorCode: outcome.reasonCode };
    case "INVALID_ARGUMENTS":
      return { ...base, errorCode: "INVALID_TOOL_ARGUMENTS" };
  }
}

function assertContextScope(
  run: AgentRunRecord,
  context: ContextPackage,
): void {
  if (
    context.scope.workspaceId !== run.workspaceId ||
    context.scope.agentId !== run.agentId ||
    context.scope.agentRunId !== run.id ||
    context.scope.conversationId !== run.conversationId ||
    context.contextPolicyVersion !== run.configuration.contextPolicyVersion
  ) {
    throw new Error("Context package does not match the AgentRun scope");
  }
}

function terminalOutcome(run: AgentRunRecord): ExecuteAgentRunOutcome {
  if (!isTerminalAgentRunStatus(run.status)) {
    throw new Error("Expected terminal AgentRun");
  }
  return { kind: "TERMINAL", status: run.status, run };
}

export interface AgentRunOrchestratorDependencies {
  readonly store: AgentRunStore;
  readonly context: AgentContextPort;
  readonly tools: AgentToolRuntimePort;
  readonly llm: LlmGateway;
  readonly output: AgentOutputPort;
  readonly trace: AgentTracePort;
  readonly clock: Clock;
}

/**
 * Executes the Phase 1 bounded, sequential intelligence loop. It never holds
 * a database transaction around model or tool I/O and never retries a write
 * tool itself; replay behavior belongs to Tool Runtime.
 */
export class AgentRunOrchestrator {
  constructor(
    private readonly dependencies: AgentRunOrchestratorDependencies,
  ) {}

  async execute(input: ExecuteAgentRunInput): Promise<ExecuteAgentRunOutcome> {
    let run = await this.dependencies.store.get(input.workspaceId, input.runId);
    if (run === null) {
      return { kind: "NOT_FOUND" };
    }
    if (isTerminalAgentRunStatus(run.status)) {
      return terminalOutcome(run);
    }
    if (run.status !== "CREATED") {
      return {
        kind: "RECOVERY_REQUIRED",
        run,
        reasonCode: "NONTERMINAL_RUN_REQUIRES_CHECKPOINT",
      };
    }
    if (
      run.leaseOwner !== input.lease.owner ||
      run.leaseVersion !== input.lease.version
    ) {
      return { kind: "LEASE_LOST", run };
    }

    assertAgentRunLimits(run.limits);
    const startedAtMs = this.dependencies.clock.now().getTime();
    let context: ContextPackage;
    const toolResults: LlmToolResult[] = [];
    const repairMessages: LlmMessage[] = [];
    const proposedToolSignatures = new Set<string>();

    try {
      run = await this.#transition(run, input, "PREPARING");
      context = await this.dependencies.context.build(run);
      assertContextScope(run, context);
      await this.dependencies.trace.recordContext({
        run,
        context: contextTraceSnapshot(context),
      });
      run = await this.#transition(run, input, "CONTEXT_READY", {
        contextBuildId: context.buildId,
      });

      while (true) {
        const modelLimit = this.#limitReason(run, startedAtMs, "MODEL");
        if (modelLimit !== null) {
          run = await this.#limit(run, input, modelLimit);
          return terminalOutcome(run);
        }

        run = await this.#transition(run, input, "MODEL_RUNNING", {
          modelCallsDelta: 1,
          totalStepsDelta: 1,
          contextBuildId: context.buildId,
        });
        const request = this.#createLlmRequest(
          run,
          context,
          toolResults,
          repairMessages,
        );

        let response: LlmResponse;
        try {
          response = await this.dependencies.llm.invoke(request);
          await this.dependencies.trace.recordModelInvocation({
            run,
            invocation: modelResponseTrace(request, response),
          });
          if (this.#durationExceeded(run, startedAtMs)) {
            run = await this.#limit(run, input, "MAX_RUN_DURATION_REACHED");
            return terminalOutcome(run);
          }
        } catch (error) {
          const failure = normalizedProviderFailure(error);
          await this.dependencies.trace.recordModelInvocation({
            run,
            invocation: modelFailureTrace(request, failure),
          });
          if (this.#durationExceeded(run, startedAtMs)) {
            run = await this.#limit(run, input, "MAX_RUN_DURATION_REACHED");
            return terminalOutcome(run);
          }
          if (
            failure.retryable &&
            run.providerRetryCount < run.limits.maxProviderRetries
          ) {
            run = await this.#transition(run, input, "CONTEXT_READY", {
              providerRetriesDelta: 1,
            });
            continue;
          }
          run = await this.#fail(run, input, failure);
          return terminalOutcome(run);
        }

        if (
          response.output.type === "INVALID" ||
          (response.output.type === "TOOL_CALLS" &&
            (response.output.calls.length === 0 ||
              response.output.calls.some(
                (call) =>
                  call.id.trim().length === 0 || call.name.trim().length === 0,
              ))) ||
          (response.output.type === "FINAL_RESPONSE" &&
            response.output.text.trim().length === 0) ||
          (response.output.type === "REFUSAL" &&
            response.output.safeMessage.trim().length === 0) ||
          (response.output.type === "ESCALATION" &&
            response.output.reasonCode.trim().length === 0)
        ) {
          if (
            run.invalidOutputRepairCount >= run.limits.maxInvalidOutputRepairs
          ) {
            run = await this.#fail(run, input, {
              code: "INVALID_MODEL_OUTPUT",
              safeMessage: "The model did not return a valid bounded response",
              retryable: false,
              reconciliationRequired: false,
            });
            return terminalOutcome(run);
          }
          repairMessages.push({
            role: "SYSTEM",
            content:
              "The previous output failed the response contract. Return exactly one valid final response, refusal, escalation, or non-empty tool-call list.",
            reference: `repair-${run.invalidOutputRepairCount + 1}`,
          });
          run = await this.#transition(run, input, "CONTEXT_READY", {
            invalidOutputRepairsDelta: 1,
          });
          continue;
        }

        if (response.output.type === "ESCALATION") {
          run = await this.#transition(run, input, "ESCALATED", {
            terminalReasonCode: response.output.reasonCode,
          });
          return terminalOutcome(run);
        }

        if (
          response.output.type === "FINAL_RESPONSE" ||
          response.output.type === "REFUSAL"
        ) {
          const text =
            response.output.type === "FINAL_RESPONSE"
              ? response.output.text.trim()
              : response.output.safeMessage.trim();
          run = await this.#transition(run, input, "FINALIZING");
          const finalized = await this.dependencies.output.finalize({
            run,
            text,
            idempotencyKey: `agent-response:${run.id}`,
          });
          if (
            finalized.kind === "APPENDED" ||
            finalized.kind === "ALREADY_APPENDED"
          ) {
            run = await this.#transition(run, input, "COMPLETED", {
              outputMessageId: finalized.messageId,
              ...(response.output.type === "REFUSAL"
                ? { terminalReasonCode: response.output.reasonCode }
                : {}),
            });
            return terminalOutcome(run);
          }
          if (finalized.kind === "SUPPRESSED") {
            run = await this.#transition(run, input, "CANCELLED", {
              terminalReasonCode: finalized.reasonCode,
            });
            return terminalOutcome(run);
          }
          run = await this.#fail(run, input, {
            code: finalized.reasonCode,
            safeMessage: "The final response could not be persisted safely",
            retryable: false,
            reconciliationRequired: false,
          });
          return terminalOutcome(run);
        }

        if (response.output.calls.length !== 1) {
          run = await this.#fail(run, input, {
            code: "MULTIPLE_TOOL_CALLS_NOT_SUPPORTED",
            safeMessage:
              "This runtime accepts exactly one sequential tool call per model step",
            retryable: false,
            reconciliationRequired: false,
          });
          return terminalOutcome(run);
        }

        const callIds = new Set(response.output.calls.map((call) => call.id));
        if (callIds.size !== response.output.calls.length) {
          run = await this.#fail(run, input, {
            code: "DUPLICATE_MODEL_TOOL_CALL_ID",
            safeMessage: "The model returned duplicate tool call identifiers",
            retryable: false,
            reconciliationRequired: false,
          });
          return terminalOutcome(run);
        }
        for (const call of response.output.calls) {
          const signature = sha256({
            name: call.name,
            arguments: call.arguments,
          });
          if (proposedToolSignatures.has(signature)) {
            run = await this.#fail(run, input, {
              code: "REPEATED_EQUIVALENT_TOOL_CALL",
              safeMessage:
                "The model repeated an equivalent tool call in the same run",
              retryable: false,
              reconciliationRequired: false,
            });
            return terminalOutcome(run);
          }
          proposedToolSignatures.add(signature);

          const toolLimit = this.#limitReason(run, startedAtMs, "TOOL");
          if (toolLimit !== null) {
            run = await this.#limit(run, input, toolLimit);
            return terminalOutcome(run);
          }
          run = await this.#transition(run, input, "TOOL_REQUESTED", {
            toolCallsDelta: 1,
            totalStepsDelta: 1,
          });
          run = await this.#transition(run, input, "TOOL_RUNNING");
          const outcome = await this.dependencies.tools.execute(run, call);
          if (outcome.toolName !== call.name) {
            throw new Error("Tool outcome does not match the requested tool");
          }
          await this.dependencies.trace.recordToolExecution({
            run,
            execution: toolExecutionTrace(call, outcome),
          });
          if (this.#durationExceeded(run, startedAtMs)) {
            run = await this.#limit(run, input, "MAX_RUN_DURATION_REACHED");
            return terminalOutcome(run);
          }

          if (
            outcome.status === "IN_PROGRESS" ||
            outcome.status === "CONFLICT"
          ) {
            run = await this.#fail(run, input, {
              code:
                outcome.status === "IN_PROGRESS"
                  ? "TOOL_EXECUTION_IN_PROGRESS"
                  : "TOOL_EXECUTION_CONFLICT",
              safeMessage: "The tool outcome requires reconciliation",
              retryable: false,
              reconciliationRequired: true,
            });
            return terminalOutcome(run);
          }
          if (
            outcome.status === "FAILED" &&
            outcome.error.outcome === "AMBIGUOUS"
          ) {
            run = await this.#fail(run, input, {
              code: outcome.error.code,
              safeMessage: outcome.error.safeMessage,
              retryable: false,
              reconciliationRequired: true,
            });
            return terminalOutcome(run);
          }

          const normalized = toolResult(call, outcome);
          if (normalized !== null) {
            toolResults.push(normalized);
          }
          if (
            outcome.status === "SUCCEEDED" &&
            outcome.contextInvalidations.length > 0
          ) {
            context = await this.dependencies.context.refresh(
              run,
              context,
              outcome.contextInvalidations,
            );
            assertContextScope(run, context);
            await this.dependencies.trace.recordContext({
              run,
              context: contextTraceSnapshot(context),
            });
          }
        }
      }
    } catch (error) {
      if (error instanceof TransitionAborted) {
        if (error.kind === "NOT_FOUND") {
          return { kind: "NOT_FOUND" };
        }
        if (error.run === null) {
          return { kind: "NOT_FOUND" };
        }
        return { kind: error.kind, run: error.run };
      }
      const failure: AgentRunFailure = {
        code: "AGENT_RUNTIME_FAILURE",
        safeMessage: "The agent run could not be completed safely",
        retryable: false,
        reconciliationRequired: false,
      };
      try {
        run = await this.#fail(run, input, failure);
        return terminalOutcome(run);
      } catch (transitionError) {
        if (
          transitionError instanceof TransitionAborted &&
          transitionError.run !== null
        ) {
          return { kind: transitionError.kind, run: transitionError.run };
        }
        throw transitionError;
      }
    }
  }

  #createLlmRequest(
    run: AgentRunRecord,
    context: ContextPackage,
    toolResults: readonly LlmToolResult[],
    repairMessages: readonly LlmMessage[],
  ): LlmRequest {
    const visibleTools = this.dependencies.tools
      .listVisible(run)
      .filter((tool) => run.configuration.allowedTools.includes(tool.name));
    return {
      agentRunId: run.id,
      invocationNumber: run.modelCallCount,
      providerConfig: structuredClone(run.configuration.providerConfig),
      outputContractVersion: run.configuration.outputContractVersion,
      maxOutputTokens: run.configuration.maxOutputTokens,
      timeoutMs: Math.max(
        1,
        run.limits.maxRunDurationMs -
          (this.dependencies.clock.now().getTime() -
            Date.parse(run.startedAt ?? run.createdAt)),
      ),
      messages: [
        { role: "USER", content: context.query, reference: "current-turn" },
        ...structuredClone(repairMessages),
      ],
      context: context.items.map((item) => ({
        reference: item.reference,
        source: item.sourceType,
        content: item.content,
        trust: trustFor(item),
      })),
      tools: visibleTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: structuredClone(tool.inputSchema),
      })),
      toolResults: structuredClone(toolResults),
    };
  }

  #limitReason(
    run: AgentRunRecord,
    startedAtMs: number,
    next: "MODEL" | "TOOL",
  ): string | null {
    if (this.#durationExceeded(run, startedAtMs)) {
      return "MAX_RUN_DURATION_REACHED";
    }
    if (run.totalStepCount >= run.limits.maxTotalSteps) {
      return "MAX_TOTAL_STEPS_REACHED";
    }
    if (next === "MODEL" && run.modelCallCount >= run.limits.maxModelCalls) {
      return "MAX_MODEL_CALLS_REACHED";
    }
    if (next === "TOOL" && run.toolCallCount >= run.limits.maxToolCalls) {
      return "MAX_TOOL_CALLS_REACHED";
    }
    return null;
  }

  #durationExceeded(run: AgentRunRecord, startedAtMs: number): boolean {
    return (
      this.dependencies.clock.now().getTime() - startedAtMs >=
      run.limits.maxRunDurationMs
    );
  }

  async #limit(
    run: AgentRunRecord,
    input: ExecuteAgentRunInput,
    reasonCode: string,
  ): Promise<AgentRunRecord> {
    return this.#transition(run, input, "LIMIT_REACHED", {
      terminalReasonCode: reasonCode,
      failure: {
        code: reasonCode,
        safeMessage: "The agent run reached a configured execution limit",
        retryable: false,
        reconciliationRequired: false,
      },
    });
  }

  async #fail(
    run: AgentRunRecord,
    input: ExecuteAgentRunInput,
    failure: AgentRunFailure,
  ): Promise<AgentRunRecord> {
    if (isTerminalAgentRunStatus(run.status)) {
      return run;
    }
    return this.#transition(run, input, "FAILED", {
      terminalReasonCode: failure.code,
      failure,
    });
  }

  async #transition(
    run: AgentRunRecord,
    input: ExecuteAgentRunInput,
    toStatus: AgentRunStatus,
    patch?: AgentRunTransitionPatch,
  ): Promise<AgentRunRecord> {
    const result = await this.dependencies.store.transition({
      workspaceId: input.workspaceId,
      runId: input.runId,
      lease: input.lease,
      expectedStatus: run.status,
      expectedVersion: run.version,
      toStatus,
      occurredAt: this.dependencies.clock.now().toISOString(),
      ...(patch === undefined ? {} : { patch }),
    });
    if (result.kind === "UPDATED") {
      return result.run;
    }
    throw new TransitionAborted(
      result.kind,
      result.kind === "NOT_FOUND" ? null : result.current,
    );
  }
}
