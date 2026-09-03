import { sql } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  sha256,
  toolExecutionId,
  type AgentRunId,
  type IdGenerator,
  type TenantScope,
  type WorkspaceId,
} from "@durbash/shared";
import type {
  StoredToolExecution,
  ToolExecutionReservation,
  ToolExecutionStore,
  ToolExecutionTraceEvent,
  ToolHandlerFailure,
  ToolJsonObject,
  ToolJsonValue,
} from "@durbash/tools";

interface ToolExecutionRow {
  readonly tool_execution_id: string;
  readonly tool_call_id: string;
  readonly tool_name: string;
  readonly arguments_hash: string;
  readonly risk_level: StoredToolExecution["risk"];
  readonly side_effect_class: StoredToolExecution["sideEffect"];
  readonly timeout_ms: number;
  readonly max_result_bytes: number;
  readonly max_attempts: number;
  readonly retry_policy: {
    readonly backoffMs?: unknown;
    readonly retryableErrorCodes?: unknown;
  };
  readonly attempt_count: number;
  readonly status: string;
  readonly result: ToolJsonValue | null;
  readonly result_bytes: number | null;
  readonly result_hash: string | null;
  readonly error: ToolHandlerFailure | null;
}

export interface PostgresToolExecutionStoreContext {
  readonly scope: TenantScope;
  readonly agentRunId: AgentRunId;
  readonly modelInvocationId: string;
  readonly callSequence: number;
  readonly registryVersion: number;
  readonly authorizationPolicyVersion: number;
  readonly redactedArguments: ToolJsonObject;
  readonly contextInvalidations: readonly string[];
  readonly handlerName: string;
  readonly ids: IdGenerator;
}

/**
 * Transaction-bound production adapter. The caller composes this inside the
 * same tenant unit of work as the owning domain handler, so an internal
 * mutation and terminal execution record commit or roll back together.
 */
export class PostgresToolExecutionStore implements ToolExecutionStore {
  constructor(private readonly context: PostgresToolExecutionStoreContext) {}

  async reserve(
    input: Parameters<ToolExecutionStore["reserve"]>[0],
  ): Promise<ToolExecutionReservation> {
    this.#assertScope(input.workspaceId, input.agentRunId);
    const database = tenantDatabase(this.context.scope);
    const nextExecutionId = toolExecutionId(this.context.ids.next());
    const version = parseToolVersion(input.toolName);
    const idempotencyKey = `tool:${sha256({
      workspaceId: input.workspaceId,
      agentRunId: input.agentRunId,
      toolCallId: input.toolCallId,
    })}`;
    const inserted = await sql<{ tool_execution_id: string }>`
      INSERT INTO tool_runtime.tool_executions (
        workspace_id,
        tool_execution_id,
        agent_run_id,
        model_invocation_id,
        call_sequence,
        tool_call_id,
        tool_name,
        tool_version,
        tool_registry_version,
        authorization_policy_version,
        risk_level,
        side_effect_class,
        authorization_decision,
        validation_status,
        status,
        arguments_hash,
        arguments_redacted,
        idempotency_key,
        idempotency_policy,
        timeout_ms,
        max_result_bytes,
        max_attempts,
        retry_policy,
        handler_name,
        context_invalidations,
        started_at,
        created_at
      ) VALUES (
        ${this.context.scope.workspaceId}::uuid,
        ${nextExecutionId}::uuid,
        ${this.context.agentRunId}::uuid,
        ${this.context.modelInvocationId}::uuid,
        ${this.context.callSequence},
        ${input.toolCallId},
        ${input.toolName},
        ${version},
        ${this.context.registryVersion},
        ${this.context.authorizationPolicyVersion},
        ${input.risk},
        ${input.sideEffect},
        'EXECUTE',
        'PASSED',
        'RUNNING',
        ${input.inputHash},
        ${JSON.stringify(this.context.redactedArguments)}::jsonb,
        ${idempotencyKey},
        ${JSON.stringify(input.executionPolicy.idempotency)}::jsonb,
        ${input.executionPolicy.timeoutMs},
        ${input.executionPolicy.maxResultBytes},
        ${input.executionPolicy.retry.maxAttempts},
        ${JSON.stringify(input.executionPolicy.retry)}::jsonb,
        ${this.context.handlerName},
        ${JSON.stringify(this.context.contextInvalidations)}::jsonb,
        pg_catalog.transaction_timestamp(),
        pg_catalog.transaction_timestamp()
      )
      ON CONFLICT DO NOTHING
      RETURNING tool_execution_id
    `.execute(database);
    if (inserted.rows[0] !== undefined) {
      return { kind: "ACQUIRED", executionId: nextExecutionId };
    }

    const existing = await sql<ToolExecutionRow>`
      SELECT tool_execution_id,
             tool_call_id,
             tool_name,
             arguments_hash,
             risk_level,
             side_effect_class,
             timeout_ms,
             max_result_bytes,
             max_attempts,
             retry_policy,
             attempt_count,
             status,
             result,
             result_bytes,
             result_hash,
             error
      FROM tool_runtime.tool_executions
      WHERE workspace_id = ${this.context.scope.workspaceId}::uuid
        AND agent_run_id = ${this.context.agentRunId}::uuid
        AND tool_call_id = ${input.toolCallId}
      LIMIT 1
      FOR UPDATE
    `.execute(database);
    const row = existing.rows[0];
    if (row === undefined) {
      throw new Error(
        "Tool reservation conflicted with a different call sequence or idempotency identity",
      );
    }
    const stored = mapStoredExecution(
      this.context.scope.workspaceId,
      this.context.agentRunId,
      row,
    );
    if (
      row.tool_name !== input.toolName ||
      row.arguments_hash !== input.inputHash
    ) {
      return { kind: "CONFLICT", execution: stored };
    }
    if (["PROPOSED", "AUTHORIZED", "RUNNING"].includes(row.status)) {
      return { kind: "IN_PROGRESS", execution: stored };
    }
    await sql`
      UPDATE tool_runtime.tool_executions
      SET replay_count = replay_count + 1,
          last_replayed_at = pg_catalog.clock_timestamp(),
          lifecycle_version = lifecycle_version + 1
      WHERE workspace_id = ${this.context.scope.workspaceId}::uuid
        AND tool_execution_id = ${row.tool_execution_id}::uuid
    `.execute(database);
    return { kind: "REPLAY", execution: stored };
  }

  async completeSuccess(
    input: Parameters<ToolExecutionStore["completeSuccess"]>[0],
  ): Promise<boolean> {
    this.#assertWorkspace(input.workspaceId);
    const updated = await sql`
      UPDATE tool_runtime.tool_executions
      SET status = 'SUCCEEDED',
          result = ${JSON.stringify(input.result)}::jsonb,
          result_bytes = ${input.resultBytes},
          result_hash = ${input.resultHash},
          attempt_count = ${input.attemptCount},
          terminal_reason_code = NULL,
          context_invalidations = ${JSON.stringify(this.context.contextInvalidations)}::jsonb,
          completed_at = pg_catalog.clock_timestamp(),
          lifecycle_version = lifecycle_version + 1
      WHERE workspace_id = ${this.context.scope.workspaceId}::uuid
        AND tool_execution_id = ${input.executionId}::uuid
        AND agent_run_id = ${this.context.agentRunId}::uuid
        AND arguments_hash = ${input.inputHash}
        AND status = 'RUNNING'
    `.execute(tenantDatabase(this.context.scope));
    return updated.numAffectedRows === 1n;
  }

  async completeFailure(
    input: Parameters<ToolExecutionStore["completeFailure"]>[0],
  ): Promise<boolean> {
    this.#assertWorkspace(input.workspaceId);
    const status = failureStatus(input.error);
    const updated = await sql`
      UPDATE tool_runtime.tool_executions
      SET status = ${status},
          error = ${JSON.stringify(input.error)}::jsonb,
          attempt_count = ${input.attemptCount},
          terminal_reason_code = ${input.error.code},
          completed_at = pg_catalog.clock_timestamp(),
          lifecycle_version = lifecycle_version + 1
      WHERE workspace_id = ${this.context.scope.workspaceId}::uuid
        AND tool_execution_id = ${input.executionId}::uuid
        AND agent_run_id = ${this.context.agentRunId}::uuid
        AND arguments_hash = ${input.inputHash}
        AND status = 'RUNNING'
    `.execute(tenantDatabase(this.context.scope));
    return updated.numAffectedRows === 1n;
  }

  async recordTrace(event: ToolExecutionTraceEvent): Promise<void> {
    this.#assertScope(event.workspaceId, event.agentRunId);
    const executionId =
      "executionId" in event ? (event.executionId ?? null) : null;
    const attempt = event.type === "ATTEMPT" ? event.attempt : null;
    const reasonCode =
      "reasonCode" in event
        ? (event.reasonCode ?? null)
        : "failureCode" in event
          ? (event.failureCode ?? null)
          : null;
    await sql`
      INSERT INTO tool_runtime.tool_execution_events (
        workspace_id,
        tool_execution_event_id,
        agent_run_id,
        tool_execution_id,
        model_invocation_id,
        call_sequence,
        tool_call_id,
        tool_name,
        event_type,
        attempt_number,
        reason_code,
        detail,
        occurred_at
      ) VALUES (
        ${this.context.scope.workspaceId}::uuid,
        ${this.context.ids.next()}::uuid,
        ${this.context.agentRunId}::uuid,
        ${executionId}::uuid,
        ${this.context.modelInvocationId}::uuid,
        ${this.context.callSequence},
        ${event.toolCallId},
        ${event.toolName},
        ${event.type},
        ${attempt},
        ${reasonCode},
        ${JSON.stringify(traceDetail(event))}::jsonb,
        ${event.occurredAt}::timestamptz
      )
    `.execute(tenantDatabase(this.context.scope));
  }

  #assertWorkspace(workspaceId: string): void {
    if (workspaceId !== this.context.scope.workspaceId) {
      throw new Error("Tool store workspace does not match transaction scope");
    }
  }

  #assertScope(workspaceId: string, runId: string): void {
    this.#assertWorkspace(workspaceId);
    if (runId !== this.context.agentRunId) {
      throw new Error("Tool store AgentRun does not match transaction scope");
    }
  }
}

function parseToolVersion(name: string): number {
  const version = Number(name.split("@").at(-1));
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error("Tool name does not contain a valid major version");
  }
  return version;
}

function failureStatus(
  error: ToolHandlerFailure,
): "FAILED_FINAL" | "FAILED_RETRYABLE" | "RECONCILIATION_REQUIRED" {
  if (error.outcome === "AMBIGUOUS") return "RECONCILIATION_REQUIRED";
  return error.outcome === "NOT_EXECUTED" && error.retryable
    ? "FAILED_RETRYABLE"
    : "FAILED_FINAL";
}

function mapStoredExecution(
  workspaceId: WorkspaceId,
  agentRunId: AgentRunId,
  row: ToolExecutionRow,
): StoredToolExecution {
  const status = storedStatus(row.status);
  return {
    executionId: toolExecutionId(row.tool_execution_id),
    workspaceId,
    agentRunId,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    inputHash: row.arguments_hash,
    ...(row.risk_level === undefined ? {} : { risk: row.risk_level }),
    ...(row.side_effect_class === undefined
      ? {}
      : { sideEffect: row.side_effect_class }),
    executionPolicy: {
      timeoutMs: Number(row.timeout_ms),
      maxResultBytes: Number(row.max_result_bytes),
      retry: {
        maxAttempts: Number(row.max_attempts),
        retryableErrorCodes: Array.isArray(row.retry_policy.retryableErrorCodes)
          ? row.retry_policy.retryableErrorCodes.filter(
              (value): value is string => typeof value === "string",
            )
          : [],
        backoffMs:
          typeof row.retry_policy.backoffMs === "number"
            ? row.retry_policy.backoffMs
            : 0,
      },
      idempotency: {
        identity: "AGENT_RUN_TOOL_CALL",
        replay: "EXACT_INPUT",
      },
    },
    attemptCount: Number(row.attempt_count),
    status,
    ...(row.result === null ? {} : { result: row.result }),
    ...(row.result_bytes === null ? {} : { resultBytes: row.result_bytes }),
    ...(row.result_hash === null ? {} : { resultHash: row.result_hash }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

function storedStatus(status: string): StoredToolExecution["status"] {
  switch (status) {
    case "SUCCEEDED":
      return "SUCCEEDED";
    case "FAILED_RETRYABLE":
      return "FAILED_RETRYABLE";
    case "RECONCILIATION_REQUIRED":
      return "RECONCILIATION_REQUIRED";
    case "FAILED":
    case "FAILED_FINAL":
    case "DENIED":
    case "APPROVAL_REQUIRED":
      return "FAILED_FINAL";
    default:
      return "IN_PROGRESS";
  }
}

function traceDetail(
  event: ToolExecutionTraceEvent,
): Readonly<Record<string, unknown>> {
  switch (event.type) {
    case "DECISION":
      return {
        decision: event.decision,
        ...(event.issueCount === undefined
          ? {}
          : { issueCount: event.issueCount }),
        ...(event.inputHash === undefined
          ? {}
          : { inputHash: event.inputHash }),
      };
    case "RESERVATION":
      return {
        reservation: event.reservation,
        inputHash: event.inputHash,
      };
    case "ATTEMPT":
      return {
        phase: event.phase,
        ...(event.failureOutcome === undefined
          ? {}
          : { failureOutcome: event.failureOutcome }),
      };
    case "COMPLETION":
      return {
        completion: event.completion,
        attemptCount: event.attemptCount,
        ...(event.resultBytes === undefined
          ? {}
          : { resultBytes: event.resultBytes }),
      };
  }
}
