import { sha256 } from "@durbash/shared";

import { containsServerDerivedKey } from "./registry.js";
import type { ToolRegistry } from "./registry.js";
import type {
  ResolvedToolDefinition,
  StoredToolExecution,
  ToolAuthorizationDecision,
  ToolAuthorizationPolicy,
  ToolCallProposal,
  ToolExecutionOutcome,
  ToolExecutionScope,
  ToolExecutionStore,
  ToolExecutionTraceEvent,
  ToolExecutorOptions,
  ToolHandlerFailure,
  ToolHandlerResult,
  ToolJsonObject,
  ToolJsonValue,
  ToolValidationIssue,
} from "./types.js";

function isJsonValueInner(value: unknown, active: WeakSet<object>): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object") {
    return false;
  }
  if (active.has(value)) {
    return false;
  }
  active.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (
          !Object.hasOwn(value, index) ||
          !isJsonValueInner(value[index], active)
        ) {
          return false;
        }
      }
      return true;
    }
    const prototype = Reflect.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    return Object.values(value).every((entry) =>
      isJsonValueInner(entry, active),
    );
  } catch {
    return false;
  } finally {
    active.delete(value);
  }
}

function isJsonValue(value: unknown): value is ToolJsonValue {
  return isJsonValueInner(value, new WeakSet<object>());
}

function isJsonObject(value: unknown): value is ToolJsonObject {
  return isJsonValue(value) && !Array.isArray(value) && value !== null;
}

function replayOutcome(execution: StoredToolExecution): ToolExecutionOutcome {
  if (execution.status === "SUCCEEDED" && execution.result !== undefined) {
    return {
      status: "SUCCEEDED",
      executionId: execution.executionId,
      toolName: execution.toolName,
      result: structuredClone(execution.result),
      replayed: true,
      contextInvalidations: [],
    };
  }
  return {
    status: "FAILED",
    executionId: execution.executionId,
    toolName: execution.toolName,
    error: execution.error ?? {
      code:
        execution.status === "RECONCILIATION_REQUIRED"
          ? "RECONCILIATION_REQUIRED"
          : "PREVIOUS_EXECUTION_FAILED",
      safeMessage:
        execution.status === "RECONCILIATION_REQUIRED"
          ? "The previous tool outcome requires reconciliation"
          : "The previous tool execution failed",
      retryable: execution.status === "FAILED_RETRYABLE",
      outcome:
        execution.status === "RECONCILIATION_REQUIRED" ? "AMBIGUOUS" : "FAILED",
    },
    replayed: true,
  };
}

function thrownFailure(definition: ResolvedToolDefinition): ToolHandlerFailure {
  const readOnly = definition.sideEffect === "NONE";
  return {
    code: "TOOL_HANDLER_EXCEPTION",
    safeMessage: "The tool could not be completed safely",
    retryable: readOnly,
    outcome: readOnly ? "NOT_EXECUTED" : "AMBIGUOUS",
  };
}

function timeoutFailure(
  definition: ResolvedToolDefinition,
): ToolHandlerFailure {
  const readOnly = definition.sideEffect === "NONE";
  return {
    code: "TOOL_TIMEOUT",
    safeMessage: "The tool exceeded its execution time limit",
    retryable: readOnly,
    outcome: readOnly ? "NOT_EXECUTED" : "AMBIGUOUS",
  };
}

function invalidOutputFailure(
  definition: ResolvedToolDefinition,
  code: "INVALID_TOOL_OUTPUT" | "TOOL_RESULT_TOO_LARGE",
): ToolHandlerFailure {
  return {
    code,
    safeMessage:
      code === "TOOL_RESULT_TOO_LARGE"
        ? "The tool result exceeded its safe size limit"
        : "The tool returned an invalid result",
    retryable: false,
    outcome: definition.sideEffect === "NONE" ? "FAILED" : "AMBIGUOUS",
  };
}

function fenceFailure(
  definition: ResolvedToolDefinition,
  safeMessage: string,
): ToolHandlerFailure {
  return {
    code: "TOOL_COMPLETION_FENCE_LOST",
    safeMessage,
    retryable: false,
    outcome: definition.sideEffect === "NONE" ? "FAILED" : "AMBIGUOUS",
  };
}

function validationIssue(
  keyword: string,
  message: string,
): readonly ToolValidationIssue[] {
  return [{ path: "/", keyword, message }];
}

function resultBytes(value: ToolJsonValue): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

type AttemptResult =
  | { readonly kind: "RESULT"; readonly result: ToolHandlerResult }
  | { readonly kind: "THREW" }
  | { readonly kind: "TIMED_OUT" };

const defaultSleep = async (milliseconds: number): Promise<void> => {
  if (milliseconds <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

export class ToolExecutor {
  readonly #now: () => Date;
  readonly #sleep: (milliseconds: number) => Promise<void>;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly authorizationPolicy: ToolAuthorizationPolicy,
    private readonly store: ToolExecutionStore,
    private readonly options: ToolExecutorOptions = {},
  ) {
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? defaultSleep;
  }

  async execute(
    scope: ToolExecutionScope,
    proposal: ToolCallProposal,
  ): Promise<ToolExecutionOutcome> {
    const definition = this.registry.getDefinition(proposal.name);
    if (
      definition === undefined ||
      !this.registry.isVisible(scope, proposal.name)
    ) {
      await this.#decision(scope, proposal, "UNAVAILABLE", {
        reasonCode: "TOOL_UNAVAILABLE",
      });
      return {
        status: "DENIED",
        toolName: proposal.name,
        reasonCode: "TOOL_UNAVAILABLE",
      };
    }

    const trustedScopeIssues = this.#trustedScopeIssues(proposal);
    if (trustedScopeIssues.length > 0) {
      await this.#decision(scope, proposal, "INVALID_ARGUMENTS", {
        issueCount: trustedScopeIssues.length,
        issues: trustedScopeIssues,
      });
      return {
        status: "INVALID_ARGUMENTS",
        toolName: proposal.name,
        issues: trustedScopeIssues,
      };
    }

    let schemaIssues: readonly ToolValidationIssue[];
    try {
      schemaIssues = this.registry.validateInput(
        proposal.name,
        proposal.arguments,
      );
    } catch {
      schemaIssues = validationIssue(
        "json",
        "Tool arguments must be a JSON object",
      );
    }
    if (schemaIssues.length > 0) {
      await this.#decision(scope, proposal, "INVALID_ARGUMENTS", {
        issueCount: schemaIssues.length,
        issues: schemaIssues,
      });
      return {
        status: "INVALID_ARGUMENTS",
        toolName: proposal.name,
        issues: schemaIssues,
      };
    }

    let authorization: ToolAuthorizationDecision;
    try {
      authorization = this.authorizationPolicy.decide(scope, definition);
    } catch {
      authorization = {
        decision: "DENY",
        reasonCode: "AUTHORIZATION_POLICY_FAILURE",
      };
    }
    if (authorization.decision === "DENY") {
      await this.#decision(scope, proposal, "DENIED", {
        reasonCode: authorization.reasonCode,
      });
      return {
        status: "DENIED",
        toolName: proposal.name,
        reasonCode: authorization.reasonCode,
      };
    }
    if (authorization.decision !== "EXECUTE") {
      await this.#decision(scope, proposal, "APPROVAL_REQUIRED", {
        reasonCode: authorization.reasonCode,
        approvalType:
          authorization.decision === "REQUIRE_USER_CONFIRMATION"
            ? "USER_CONFIRMATION"
            : "HUMAN_APPROVAL",
      });
      return {
        status: "APPROVAL_REQUIRED",
        toolName: proposal.name,
        approvalType:
          authorization.decision === "REQUIRE_USER_CONFIRMATION"
            ? "USER_CONFIRMATION"
            : "HUMAN_APPROVAL",
        reasonCode: authorization.reasonCode,
      };
    }

    // #trustedScopeIssues proves this before authorization. Keeping this guard
    // local makes the trusted-to-handler boundary explicit to TypeScript.
    if (!isJsonObject(proposal.arguments)) {
      return {
        status: "INVALID_ARGUMENTS",
        toolName: proposal.name,
        issues: validationIssue("type", "Tool arguments must be an object"),
      };
    }

    const inputHash = sha256({
      toolName: proposal.name,
      arguments: proposal.arguments,
    });
    await this.#decision(scope, proposal, "AUTHORIZED", { inputHash });

    let reservation: Awaited<ReturnType<ToolExecutionStore["reserve"]>>;
    try {
      reservation = await this.store.reserve({
        workspaceId: scope.workspaceId,
        agentRunId: scope.agentRunId,
        toolCallId: proposal.id,
        toolName: proposal.name,
        inputHash,
        risk: definition.risk,
        sideEffect: definition.sideEffect,
        executionPolicy: definition.executionPolicy,
      });
    } catch {
      return {
        status: "FAILED",
        toolName: proposal.name,
        error: {
          code: "TOOL_EXECUTION_STORE_UNAVAILABLE",
          safeMessage: "The tool could not be reserved safely",
          retryable: true,
          outcome: "NOT_EXECUTED",
        },
        replayed: false,
      };
    }
    const reservedExecutionId =
      reservation.kind === "ACQUIRED"
        ? reservation.executionId
        : reservation.execution.executionId;
    await this.#trace({
      type: "RESERVATION",
      ...this.#traceBase(scope, proposal),
      reservation: reservation.kind,
      executionId: reservedExecutionId,
      inputHash,
    });

    if (reservation.kind === "CONFLICT") {
      return {
        status: "CONFLICT",
        toolName: proposal.name,
        executionId: reservation.execution.executionId,
      };
    }
    if (reservation.kind === "IN_PROGRESS") {
      return {
        status: "IN_PROGRESS",
        toolName: proposal.name,
        executionId: reservation.execution.executionId,
      };
    }
    if (reservation.kind === "REPLAY") {
      const replay = replayOutcome(reservation.execution);
      if (replay.status === "SUCCEEDED") {
        return {
          ...replay,
          contextInvalidations: definition.contextInvalidations,
        };
      }
      return replay;
    }

    const executionId = reservation.executionId;
    const maxAttempts = definition.executionPolicy.retry.maxAttempts;
    let finalFailure: ToolHandlerFailure | undefined;
    let attemptCount = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attemptCount = attempt;
      await this.#trace({
        type: "ATTEMPT",
        ...this.#traceBase(scope, proposal),
        executionId,
        attempt,
        phase: "STARTED",
      });

      const attempted = await this.#executeAttempt(
        definition,
        scope,
        { ...proposal, arguments: proposal.arguments },
        executionId,
        attempt,
      );
      let result: ToolHandlerResult;
      if (attempted.kind === "THREW") {
        result = { ok: false, error: thrownFailure(definition) };
      } else if (attempted.kind === "TIMED_OUT") {
        result = { ok: false, error: timeoutFailure(definition) };
      } else {
        result = attempted.result;
      }

      if (result.ok) {
        const outputFailure = this.#validateOutput(
          definition,
          proposal.name,
          result.value,
        );
        if (outputFailure !== undefined) {
          finalFailure = outputFailure;
          await this.#failedAttempt(
            scope,
            proposal,
            executionId,
            attempt,
            outputFailure,
          );
          break;
        }

        const bytes = resultBytes(result.value);
        const hash = sha256(result.value);
        await this.#trace({
          type: "ATTEMPT",
          ...this.#traceBase(scope, proposal),
          executionId,
          attempt,
          phase: "SUCCEEDED",
        });
        let stored = false;
        try {
          stored = await this.store.completeSuccess({
            workspaceId: scope.workspaceId,
            executionId,
            inputHash,
            result: result.value,
            resultBytes: bytes,
            resultHash: hash,
            attemptCount,
          });
        } catch {
          // A completion error after the handler returns is fence loss. The
          // write may already have happened, so it must never be retried here.
        }
        if (!stored) {
          return this.#fenceLost(
            scope,
            proposal,
            definition,
            executionId,
            attemptCount,
            "The tool result could not be committed safely",
          );
        }
        await this.#trace({
          type: "COMPLETION",
          ...this.#traceBase(scope, proposal),
          executionId,
          completion: "SUCCEEDED",
          attemptCount,
          resultBytes: bytes,
        });
        return {
          status: "SUCCEEDED",
          executionId,
          toolName: proposal.name,
          result: structuredClone(result.value),
          replayed: false,
          contextInvalidations: definition.contextInvalidations,
        };
      }

      finalFailure = result.error;
      await this.#failedAttempt(
        scope,
        proposal,
        executionId,
        attempt,
        result.error,
      );
      if (!this.#canRetry(definition, result.error, attempt)) {
        break;
      }
      await this.#sleep(definition.executionPolicy.retry.backoffMs);
    }

    const failure =
      finalFailure ??
      ({
        code: "TOOL_EXECUTION_FAILED",
        safeMessage: "The tool could not be completed",
        retryable: false,
        outcome: definition.sideEffect === "NONE" ? "FAILED" : "AMBIGUOUS",
      } satisfies ToolHandlerFailure);
    let stored = false;
    try {
      stored = await this.store.completeFailure({
        workspaceId: scope.workspaceId,
        executionId,
        inputHash,
        error: failure,
        attemptCount,
      });
    } catch {
      // Preserve a structured fence-loss result below.
    }
    if (!stored) {
      return this.#fenceLost(
        scope,
        proposal,
        definition,
        executionId,
        attemptCount,
        "The tool failure could not be committed safely",
      );
    }
    await this.#trace({
      type: "COMPLETION",
      ...this.#traceBase(scope, proposal),
      executionId,
      completion: "FAILED",
      attemptCount,
      failureCode: failure.code,
    });
    return {
      status: "FAILED",
      executionId,
      toolName: proposal.name,
      error: failure,
      replayed: false,
    };
  }

  #trustedScopeIssues(
    proposal: ToolCallProposal,
  ): readonly ToolValidationIssue[] {
    if (typeof proposal.id !== "string" || proposal.id.trim().length === 0) {
      return validationIssue("tool-call-id", "Tool call id must not be empty");
    }
    if (!isJsonObject(proposal.arguments)) {
      return validationIssue("type", "Tool arguments must be a JSON object");
    }
    if (containsServerDerivedKey(proposal.arguments)) {
      return validationIssue(
        "trusted-scope",
        "Tool arguments contain invalid or server-derived data",
      );
    }
    return [];
  }

  #validateOutput(
    definition: ResolvedToolDefinition,
    toolName: string,
    value: unknown,
  ): ToolHandlerFailure | undefined {
    if (!isJsonValue(value)) {
      return invalidOutputFailure(definition, "INVALID_TOOL_OUTPUT");
    }
    try {
      if (this.registry.validateOutput(toolName, value).length > 0) {
        return invalidOutputFailure(definition, "INVALID_TOOL_OUTPUT");
      }
      if (resultBytes(value) > definition.executionPolicy.maxResultBytes) {
        return invalidOutputFailure(definition, "TOOL_RESULT_TOO_LARGE");
      }
    } catch {
      return invalidOutputFailure(definition, "INVALID_TOOL_OUTPUT");
    }
    return undefined;
  }

  async #executeAttempt(
    definition: ResolvedToolDefinition,
    scope: ToolExecutionScope,
    proposal: ToolCallProposal & { readonly arguments: ToolJsonObject },
    executionId: Parameters<
      ToolExecutionStore["completeSuccess"]
    >[0]["executionId"],
    attempt: number,
  ): Promise<AttemptResult> {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const handler = this.registry
      .executeHandler(
        proposal.name,
        {
          executionId,
          toolCallId: proposal.id,
          scope,
          attempt,
          signal: controller.signal,
        },
        proposal.arguments,
      )
      .then<AttemptResult, AttemptResult>(
        (result) => ({ kind: "RESULT", result }),
        () => ({ kind: "THREW" }),
      );
    const timedOut = new Promise<AttemptResult>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        resolve({ kind: "TIMED_OUT" });
      }, definition.executionPolicy.timeoutMs);
    });
    try {
      return await Promise.race([handler, timedOut]);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
  }

  #canRetry(
    definition: ResolvedToolDefinition,
    failure: ToolHandlerFailure,
    attempt: number,
  ): boolean {
    return (
      definition.sideEffect === "NONE" &&
      attempt < definition.executionPolicy.retry.maxAttempts &&
      failure.retryable &&
      failure.outcome === "NOT_EXECUTED" &&
      definition.executionPolicy.retry.retryableErrorCodes.includes(
        failure.code,
      )
    );
  }

  async #failedAttempt(
    scope: ToolExecutionScope,
    proposal: ToolCallProposal,
    executionId: Parameters<
      ToolExecutionStore["completeFailure"]
    >[0]["executionId"],
    attempt: number,
    failure: ToolHandlerFailure,
  ): Promise<void> {
    await this.#trace({
      type: "ATTEMPT",
      ...this.#traceBase(scope, proposal),
      executionId,
      attempt,
      phase: "FAILED",
      failureCode: failure.code,
      failureOutcome: failure.outcome,
    });
  }

  async #fenceLost(
    scope: ToolExecutionScope,
    proposal: ToolCallProposal,
    definition: ResolvedToolDefinition,
    executionId: Parameters<
      ToolExecutionStore["completeFailure"]
    >[0]["executionId"],
    attemptCount: number,
    message: string,
  ): Promise<ToolExecutionOutcome> {
    await this.#trace({
      type: "COMPLETION",
      ...this.#traceBase(scope, proposal),
      executionId,
      completion: "FENCE_LOST",
      attemptCount,
      failureCode: "TOOL_COMPLETION_FENCE_LOST",
    });
    return {
      status: "FAILED",
      executionId,
      toolName: proposal.name,
      error: fenceFailure(definition, message),
      replayed: false,
    };
  }

  #traceBase(scope: ToolExecutionScope, proposal: ToolCallProposal) {
    return {
      occurredAt: this.#now().toISOString(),
      workspaceId: scope.workspaceId,
      agentRunId: scope.agentRunId,
      toolCallId: proposal.id,
      toolName: proposal.name,
    } as const;
  }

  async #decision(
    scope: ToolExecutionScope,
    proposal: ToolCallProposal,
    decision: Extract<
      ToolExecutionTraceEvent,
      { type: "DECISION" }
    >["decision"],
    detail: {
      readonly reasonCode?: string;
      readonly issueCount?: number;
      readonly issues?: readonly ToolValidationIssue[];
      readonly approvalType?: "USER_CONFIRMATION" | "HUMAN_APPROVAL";
      readonly inputHash?: string;
    },
  ): Promise<void> {
    const event: ToolExecutionTraceEvent = {
      type: "DECISION",
      ...this.#traceBase(scope, proposal),
      decision,
      ...(detail.reasonCode === undefined
        ? {}
        : { reasonCode: detail.reasonCode }),
      ...(detail.issueCount === undefined
        ? {}
        : { issueCount: detail.issueCount }),
      ...(detail.issues === undefined ? {} : { issues: detail.issues }),
      ...(detail.approvalType === undefined
        ? {}
        : { approvalType: detail.approvalType }),
      ...(detail.inputHash === undefined
        ? {}
        : { inputHash: detail.inputHash }),
    };
    await this.#trace(event);
  }

  async #trace(event: ToolExecutionTraceEvent): Promise<void> {
    const writes: Array<Promise<void>> = [];
    if (this.store.recordTrace !== undefined) {
      try {
        writes.push(Promise.resolve(this.store.recordTrace(event)));
      } catch {
        // A trace sink is observational; it cannot change the known outcome.
      }
    }
    if (this.options.traceRecorder !== undefined) {
      try {
        writes.push(Promise.resolve(this.options.traceRecorder.record(event)));
      } catch {
        // A trace sink is observational; it cannot change the known outcome.
      }
    }
    if (writes.length > 0) {
      // Trace sinks must not turn a known tool outcome into an ambiguous one.
      await Promise.allSettled(writes);
    }
  }
}
