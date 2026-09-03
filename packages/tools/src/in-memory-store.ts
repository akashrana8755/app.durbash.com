import type { ToolExecutionId } from "@durbash/shared";

import type {
  StoredToolExecution,
  ToolExecutionReservation,
  ToolExecutionStore,
  ToolExecutionTraceEvent,
} from "./types.js";

function keyOf(input: {
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly toolCallId: string;
}): string {
  return `${input.workspaceId}:${input.agentRunId}:${input.toolCallId}`;
}

/** Local/test adapter only. Production composition must use a durable store. */
export class InMemoryToolExecutionStore implements ToolExecutionStore {
  readonly #records = new Map<string, StoredToolExecution>();
  readonly #keysByExecutionId = new Map<ToolExecutionId, string>();
  readonly #traceEvents: ToolExecutionTraceEvent[] = [];

  constructor(private readonly nextId: () => ToolExecutionId) {}

  async reserve(
    input: Parameters<ToolExecutionStore["reserve"]>[0],
  ): Promise<ToolExecutionReservation> {
    const key = keyOf(input);
    const current = this.#records.get(key);
    if (current !== undefined) {
      if (current.inputHash !== input.inputHash) {
        return { kind: "CONFLICT", execution: structuredClone(current) };
      }
      if (current.status === "IN_PROGRESS") {
        return { kind: "IN_PROGRESS", execution: structuredClone(current) };
      }
      return { kind: "REPLAY", execution: structuredClone(current) };
    }

    const executionId = this.nextId();
    if (this.#keysByExecutionId.has(executionId)) {
      throw new Error(`Duplicate in-memory tool execution id ${executionId}`);
    }
    const record: StoredToolExecution = {
      executionId,
      workspaceId: input.workspaceId,
      agentRunId: input.agentRunId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      inputHash: input.inputHash,
      risk: input.risk,
      sideEffect: input.sideEffect,
      executionPolicy: structuredClone(input.executionPolicy),
      attemptCount: 0,
      status: "IN_PROGRESS",
    };
    this.#records.set(key, record);
    this.#keysByExecutionId.set(executionId, key);
    return { kind: "ACQUIRED", executionId };
  }

  async completeSuccess(
    input: Parameters<ToolExecutionStore["completeSuccess"]>[0],
  ): Promise<boolean> {
    const current = this.#find(input.executionId);
    if (
      current === undefined ||
      current.workspaceId !== input.workspaceId ||
      current.inputHash !== input.inputHash ||
      current.status !== "IN_PROGRESS"
    ) {
      return false;
    }
    this.#replace({
      ...current,
      status: "SUCCEEDED",
      result: structuredClone(input.result),
      resultBytes: input.resultBytes,
      resultHash: input.resultHash,
      attemptCount: input.attemptCount,
    });
    return true;
  }

  async completeFailure(
    input: Parameters<ToolExecutionStore["completeFailure"]>[0],
  ): Promise<boolean> {
    const current = this.#find(input.executionId);
    if (
      current === undefined ||
      current.workspaceId !== input.workspaceId ||
      current.inputHash !== input.inputHash ||
      current.status !== "IN_PROGRESS"
    ) {
      return false;
    }
    this.#replace({
      ...current,
      status:
        input.error.outcome === "AMBIGUOUS"
          ? "RECONCILIATION_REQUIRED"
          : input.error.outcome === "NOT_EXECUTED" && input.error.retryable
            ? "FAILED_RETRYABLE"
            : "FAILED_FINAL",
      error: structuredClone(input.error),
      attemptCount: input.attemptCount,
    });
    return true;
  }

  records(): readonly StoredToolExecution[] {
    return [...this.#records.values()].map((record) => structuredClone(record));
  }

  async recordTrace(event: ToolExecutionTraceEvent): Promise<void> {
    this.#traceEvents.push(structuredClone(event));
  }

  traceEvents(): readonly ToolExecutionTraceEvent[] {
    return this.#traceEvents.map((event) => structuredClone(event));
  }

  #find(executionId: ToolExecutionId): StoredToolExecution | undefined {
    const key = this.#keysByExecutionId.get(executionId);
    return key === undefined ? undefined : this.#records.get(key);
  }

  #replace(record: StoredToolExecution): void {
    const key = this.#keysByExecutionId.get(record.executionId);
    if (key !== undefined) {
      this.#records.set(key, record);
    }
  }
}
