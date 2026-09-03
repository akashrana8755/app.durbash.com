import type {
  AgentId,
  AgentRunId,
  ContactId,
  ConversationId,
  PrincipalId,
  ToolExecutionId,
  WorkspaceId,
} from "@durbash/shared";

export type ToolJsonPrimitive = string | number | boolean | null;
export type ToolJsonValue =
  | ToolJsonPrimitive
  | { readonly [key: string]: ToolJsonValue }
  | readonly ToolJsonValue[];
export type ToolJsonObject = Readonly<Record<string, ToolJsonValue>>;

export type ToolRisk =
  | "READ"
  | "LOW_RISK_WRITE"
  | "MEDIUM_RISK_WRITE"
  | "HIGH_RISK_WRITE"
  | "DESTRUCTIVE";

export type ToolSideEffect = "NONE" | "INTERNAL_WRITE" | "EXTERNAL_WRITE";
export type ToolEnvironment = "DEVELOPMENT" | "TEST" | "PRODUCTION";

export interface ToolRetryPolicy {
  /** Includes the first attempt. The kernel currently caps this at five. */
  readonly maxAttempts: number;
  /** Stable handler error codes which may be retried when outcome is NOT_EXECUTED. */
  readonly retryableErrorCodes: readonly string[];
  /** Fixed delay between attempts. Keep this small; the agent loop is bounded too. */
  readonly backoffMs: number;
}

export interface ToolIdempotencyPolicy {
  /** The durable identity is workspace + agent run + model tool-call id. */
  readonly identity: "AGENT_RUN_TOOL_CALL";
  /** A replay is allowed only when exact tool name/version and arguments match. */
  readonly replay: "EXACT_INPUT";
}

export interface ToolExecutionPolicy {
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  readonly retry: ToolRetryPolicy;
  readonly idempotency: ToolIdempotencyPolicy;
}

export interface ToolDefinition {
  /** Exact name including major version, for example knowledge.search@1. */
  readonly name: string;
  readonly description: string;
  readonly risk: ToolRisk;
  readonly sideEffect: ToolSideEffect;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly requiredCapabilities: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly allowedEnvironments: readonly ToolEnvironment[];
  readonly contextInvalidations: readonly string[];
  /**
   * Omitted only for compatibility with pre-Phase-4 definitions. The closed
   * registry resolves an omitted policy to conservative, single-attempt
   * defaults before exposing or executing a tool.
   */
  readonly executionPolicy?: ToolExecutionPolicy;
}

export interface ResolvedToolDefinition extends ToolDefinition {
  readonly executionPolicy: ToolExecutionPolicy;
}

/** All identity and authorization attributes are supplied by trusted code. */
export interface ToolExecutionScope {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly agentRunId: AgentRunId;
  readonly conversationId: ConversationId;
  readonly contactId?: ContactId;
  readonly authenticatedPrincipalId: PrincipalId;
  readonly allowedTools: readonly string[];
  readonly workspaceCapabilities: readonly string[];
  readonly actorPermissions: readonly string[];
  readonly environment: ToolEnvironment;
}

export interface ToolHandlerContext {
  readonly executionId: ToolExecutionId;
  readonly toolCallId: string;
  readonly scope: ToolExecutionScope;
  /** One-based attempt number. */
  readonly attempt: number;
  /** Aborted when the declared timeout elapses. */
  readonly signal: AbortSignal;
}

export interface ToolHandlerFailure {
  readonly code: string;
  readonly safeMessage: string;
  readonly retryable: boolean;
  readonly outcome: "NOT_EXECUTED" | "FAILED" | "AMBIGUOUS";
}

export type ToolHandlerResult =
  | { readonly ok: true; readonly value: ToolJsonValue }
  | { readonly ok: false; readonly error: ToolHandlerFailure };

export interface ToolHandler {
  execute(
    context: ToolHandlerContext,
    argumentsValue: ToolJsonObject,
  ): Promise<ToolHandlerResult>;
}

export interface ToolRegistration {
  readonly definition: ToolDefinition;
  readonly handler: ToolHandler;
}

export interface ToolCallProposal {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export type ToolAuthorizationDecision =
  | { readonly decision: "EXECUTE" }
  | { readonly decision: "DENY"; readonly reasonCode: string }
  | {
      readonly decision: "REQUIRE_USER_CONFIRMATION";
      readonly reasonCode: string;
    }
  | {
      readonly decision: "REQUIRE_HUMAN_APPROVAL";
      readonly reasonCode: string;
    };

export interface ToolAuthorizationPolicy {
  decide(
    scope: ToolExecutionScope,
    definition: ToolDefinition,
  ): ToolAuthorizationDecision;
}

export interface ToolValidationIssue {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

/** Canonical persisted state names for a tool execution. */
export type ToolExecutionStatus =
  | "IN_PROGRESS"
  | "SUCCEEDED"
  | "FAILED_FINAL"
  | "FAILED_RETRYABLE"
  | "RECONCILIATION_REQUIRED";

export interface StoredToolExecution {
  readonly executionId: ToolExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly agentRunId: AgentRunId;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly inputHash: string;
  readonly risk?: ToolRisk;
  readonly sideEffect?: ToolSideEffect;
  readonly executionPolicy?: ToolExecutionPolicy;
  readonly attemptCount?: number;
  readonly status: ToolExecutionStatus;
  readonly result?: ToolJsonValue;
  readonly resultBytes?: number;
  readonly resultHash?: string;
  readonly error?: ToolHandlerFailure;
}

export type ToolExecutionReservation =
  | { readonly kind: "ACQUIRED"; readonly executionId: ToolExecutionId }
  | { readonly kind: "REPLAY"; readonly execution: StoredToolExecution }
  | { readonly kind: "CONFLICT"; readonly execution: StoredToolExecution }
  | { readonly kind: "IN_PROGRESS"; readonly execution: StoredToolExecution };

export interface ToolExecutionStore {
  reserve(input: {
    readonly workspaceId: WorkspaceId;
    readonly agentRunId: AgentRunId;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly inputHash: string;
    readonly risk: ToolRisk;
    readonly sideEffect: ToolSideEffect;
    readonly executionPolicy: ToolExecutionPolicy;
  }): Promise<ToolExecutionReservation>;

  completeSuccess(input: {
    readonly workspaceId: WorkspaceId;
    readonly executionId: ToolExecutionId;
    readonly inputHash: string;
    readonly result: ToolJsonValue;
    readonly resultBytes: number;
    readonly resultHash: string;
    readonly attemptCount: number;
  }): Promise<boolean>;

  completeFailure(input: {
    readonly workspaceId: WorkspaceId;
    readonly executionId: ToolExecutionId;
    readonly inputHash: string;
    readonly error: ToolHandlerFailure;
    readonly attemptCount: number;
  }): Promise<boolean>;

  /** Optional persistence hook for decisions and attempt-level trace events. */
  recordTrace?(event: ToolExecutionTraceEvent): Promise<void>;
}

interface ToolExecutionTraceBase {
  readonly occurredAt: string;
  readonly workspaceId: WorkspaceId;
  readonly agentRunId: AgentRunId;
  readonly toolCallId: string;
  readonly toolName: string;
}

export type ToolExecutionTraceEvent =
  | (ToolExecutionTraceBase & {
      readonly type: "DECISION";
      readonly decision:
        | "UNAVAILABLE"
        | "INVALID_ARGUMENTS"
        | "DENIED"
        | "APPROVAL_REQUIRED"
        | "AUTHORIZED";
      readonly reasonCode?: string;
      readonly issueCount?: number;
      readonly issues?: readonly ToolValidationIssue[];
      readonly approvalType?: "USER_CONFIRMATION" | "HUMAN_APPROVAL";
      readonly inputHash?: string;
    })
  | (ToolExecutionTraceBase & {
      readonly type: "RESERVATION";
      readonly reservation: ToolExecutionReservation["kind"];
      readonly executionId?: ToolExecutionId;
      readonly inputHash: string;
    })
  | (ToolExecutionTraceBase & {
      readonly type: "ATTEMPT";
      readonly executionId: ToolExecutionId;
      readonly attempt: number;
      readonly phase: "STARTED" | "SUCCEEDED" | "FAILED";
      readonly failureCode?: string;
      readonly failureOutcome?: ToolHandlerFailure["outcome"];
    })
  | (ToolExecutionTraceBase & {
      readonly type: "COMPLETION";
      readonly executionId: ToolExecutionId;
      readonly completion: "SUCCEEDED" | "FAILED" | "FENCE_LOST";
      readonly attemptCount: number;
      readonly resultBytes?: number;
      readonly failureCode?: string;
    });

export interface ToolExecutionTraceRecorder {
  record(event: ToolExecutionTraceEvent): void | Promise<void>;
}

export interface ToolExecutorOptions {
  readonly traceRecorder?: ToolExecutionTraceRecorder;
  /** Test seam; production code should use the default clock. */
  readonly now?: () => Date;
  /** Test seam; production code should use the default bounded delay. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export type ToolExecutionOutcome =
  | {
      readonly status: "SUCCEEDED";
      readonly executionId: ToolExecutionId;
      readonly toolName: string;
      readonly result: ToolJsonValue;
      readonly replayed: boolean;
      readonly contextInvalidations: readonly string[];
    }
  | {
      readonly status: "FAILED";
      readonly executionId?: ToolExecutionId;
      readonly toolName: string;
      readonly error: ToolHandlerFailure;
      readonly replayed: boolean;
    }
  | {
      readonly status: "INVALID_ARGUMENTS";
      readonly toolName: string;
      readonly issues: readonly ToolValidationIssue[];
    }
  | {
      readonly status: "DENIED";
      readonly toolName: string;
      readonly reasonCode: string;
    }
  | {
      readonly status: "APPROVAL_REQUIRED";
      readonly toolName: string;
      readonly approvalType: "USER_CONFIRMATION" | "HUMAN_APPROVAL";
      readonly reasonCode: string;
    }
  | {
      readonly status: "IN_PROGRESS" | "CONFLICT";
      readonly toolName: string;
      readonly executionId: ToolExecutionId;
    };
