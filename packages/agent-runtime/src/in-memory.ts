import type { AgentRunId } from "@durbash/shared";

import type {
  AgentContextTraceSnapshot,
  AgentModelInvocationTrace,
  AgentToolExecutionTrace,
  AgentTracePort,
} from "./ports.js";
import {
  assertAgentRunTransition,
  isTerminalAgentRunStatus,
} from "./state-machine.js";
import type {
  AgentRunRecord,
  AgentRunStore,
  AgentRunTransitionCommand,
  AgentRunTransitionResult,
} from "./types.js";

function recordKey(workspaceId: string, runId: string): string {
  return `${workspaceId}:${runId}`;
}

/** Local/test adapter only. Production composition must use fenced persistence. */
export class InMemoryAgentRunStore implements AgentRunStore {
  readonly #records = new Map<string, AgentRunRecord>();
  readonly #transitions: AgentRunTransitionCommand[] = [];

  constructor(records: readonly AgentRunRecord[]) {
    for (const record of records) {
      this.#records.set(
        recordKey(record.workspaceId, record.id),
        structuredClone(record),
      );
    }
  }

  async get(
    workspaceId: AgentRunRecord["workspaceId"],
    runId: AgentRunId,
  ): Promise<AgentRunRecord | null> {
    const record = this.#records.get(recordKey(workspaceId, runId));
    return record === undefined ? null : structuredClone(record);
  }

  async transition(
    command: AgentRunTransitionCommand,
  ): Promise<AgentRunTransitionResult> {
    const key = recordKey(command.workspaceId, command.runId);
    const current = this.#records.get(key);
    if (current === undefined) {
      return { kind: "NOT_FOUND" };
    }
    if (
      current.leaseOwner !== command.lease.owner ||
      current.leaseVersion !== command.lease.version
    ) {
      return { kind: "LEASE_LOST", current: structuredClone(current) };
    }
    if (
      current.status !== command.expectedStatus ||
      current.version !== command.expectedVersion
    ) {
      return { kind: "CONFLICT", current: structuredClone(current) };
    }
    assertAgentRunTransition(current.status, command.toStatus);
    const patch = command.patch;
    const terminal = isTerminalAgentRunStatus(command.toStatus);
    const updated: AgentRunRecord = {
      ...current,
      status: command.toStatus,
      version: current.version + 1,
      modelCallCount: current.modelCallCount + (patch?.modelCallsDelta ?? 0),
      toolCallCount: current.toolCallCount + (patch?.toolCallsDelta ?? 0),
      totalStepCount: current.totalStepCount + (patch?.totalStepsDelta ?? 0),
      invalidOutputRepairCount:
        current.invalidOutputRepairCount +
        (patch?.invalidOutputRepairsDelta ?? 0),
      providerRetryCount:
        current.providerRetryCount + (patch?.providerRetriesDelta ?? 0),
      contextBuildId: patch?.contextBuildId ?? current.contextBuildId,
      outputMessageId: patch?.outputMessageId ?? current.outputMessageId,
      failure: patch?.failure ?? current.failure,
      terminalReasonCode:
        patch?.terminalReasonCode ?? current.terminalReasonCode,
      startedAt:
        command.toStatus === "PREPARING" && current.startedAt === null
          ? command.occurredAt
          : current.startedAt,
      completedAt: terminal ? command.occurredAt : current.completedAt,
    };
    this.#records.set(key, structuredClone(updated));
    this.#transitions.push(structuredClone(command));
    return { kind: "UPDATED", run: structuredClone(updated) };
  }

  transitions(): readonly AgentRunTransitionCommand[] {
    return structuredClone(this.#transitions);
  }
}

export type InMemoryAgentTraceEvent =
  | { readonly type: "CONTEXT"; readonly context: AgentContextTraceSnapshot }
  | {
      readonly type: "MODEL";
      readonly invocation: AgentModelInvocationTrace;
    }
  | {
      readonly type: "TOOL";
      readonly execution: AgentToolExecutionTrace;
    };

export class InMemoryAgentTrace implements AgentTracePort {
  readonly #events: InMemoryAgentTraceEvent[] = [];

  async recordContext(input: Parameters<AgentTracePort["recordContext"]>[0]) {
    this.#events.push({
      type: "CONTEXT",
      context: structuredClone(input.context),
    });
  }

  async recordModelInvocation(
    input: Parameters<AgentTracePort["recordModelInvocation"]>[0],
  ) {
    this.#events.push({
      type: "MODEL",
      invocation: structuredClone(input.invocation),
    });
  }

  async recordToolExecution(
    input: Parameters<AgentTracePort["recordToolExecution"]>[0],
  ) {
    this.#events.push({
      type: "TOOL",
      execution: structuredClone(input.execution),
    });
  }

  events(): readonly InMemoryAgentTraceEvent[] {
    return structuredClone(this.#events);
  }
}
