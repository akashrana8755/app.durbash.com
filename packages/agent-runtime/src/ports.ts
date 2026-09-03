import type {
  ContextBuildTrace,
  ContextItem,
  ContextPackage,
} from "@durbash/context";
import type { LlmToolCall, LlmToolResult, LlmUsage } from "@durbash/llm";
import type {
  ContextBuildId,
  MessageId,
  ToolExecutionId,
} from "@durbash/shared";
import type { ToolDefinition, ToolExecutionOutcome } from "@durbash/tools";

import type { AgentRunRecord } from "./types.js";

export interface AgentContextPort {
  build(run: AgentRunRecord): Promise<ContextPackage>;
  refresh(
    run: AgentRunRecord,
    previous: ContextPackage,
    invalidations: readonly string[],
  ): Promise<ContextPackage>;
}

export interface AgentToolRuntimePort {
  listVisible(run: AgentRunRecord): readonly ToolDefinition[];
  execute(
    run: AgentRunRecord,
    call: LlmToolCall,
  ): Promise<ToolExecutionOutcome>;
}

export type FinalizeAgentOutputResult =
  | { readonly kind: "APPENDED"; readonly messageId: MessageId }
  | { readonly kind: "ALREADY_APPENDED"; readonly messageId: MessageId }
  | {
      readonly kind: "SUPPRESSED";
      readonly reasonCode:
        "HUMAN_OWNED" | "AUTOPILOT_DISABLED" | "CONVERSATION_BLOCKED";
    }
  | { readonly kind: "CONFLICT"; readonly reasonCode: string };

export interface AgentOutputPort {
  /** Must atomically re-check ownership/version and append idempotently. */
  finalize(input: {
    readonly run: AgentRunRecord;
    readonly text: string;
    readonly idempotencyKey: string;
  }): Promise<FinalizeAgentOutputResult>;
}

export type ContextTraceItem = Omit<ContextItem, "content">;

export interface AgentContextTraceSnapshot {
  readonly buildId: ContextBuildId;
  readonly contextPolicyVersion: string;
  readonly items: readonly ContextTraceItem[];
  readonly trace: ContextBuildTrace;
}

export type AgentModelInvocationTrace =
  | {
      readonly outcome: "RESPONSE";
      readonly invocationNumber: number;
      readonly provider: string;
      readonly model: string;
      readonly providerInvocationId: string;
      readonly outputType: string;
      readonly contextReferences: readonly string[];
      readonly visibleToolNames: readonly string[];
      readonly toolResultCallIds: readonly string[];
      readonly requestedToolCalls: readonly {
        readonly id: string;
        readonly name: string;
        readonly argumentsHash: string;
      }[];
      readonly usage: LlmUsage;
      readonly durationMs: number;
    }
  | {
      readonly outcome: "FAILURE";
      readonly invocationNumber: number;
      readonly provider: string;
      readonly model: string;
      readonly failureCode: string;
      readonly retryable: boolean;
      readonly contextReferences: readonly string[];
      readonly visibleToolNames: readonly string[];
      readonly toolResultCallIds: readonly string[];
    };

export interface AgentToolExecutionTrace {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argumentsHash: string;
  readonly outcomeStatus: ToolExecutionOutcome["status"];
  readonly executionId?: ToolExecutionId;
  readonly errorCode?: string;
  readonly replayed?: boolean;
}

export interface AgentTracePort {
  recordContext(input: {
    readonly run: AgentRunRecord;
    /** References and selection metadata only; selected content is omitted. */
    readonly context: AgentContextTraceSnapshot;
  }): Promise<void>;
  recordModelInvocation(input: {
    readonly run: AgentRunRecord;
    /** No prompt, response text, provider payload, secret, or chain-of-thought. */
    readonly invocation: AgentModelInvocationTrace;
  }): Promise<void>;
  recordToolExecution(input: {
    readonly run: AgentRunRecord;
    /** Arguments and results are represented by safe metadata/hashes only. */
    readonly execution: AgentToolExecutionTrace;
  }): Promise<void>;
}

/**
 * Recovery is deliberately separate from normal execution. A durable adapter
 * can reconstruct safe checkpoints from context/model/tool traces without
 * asking the generic orchestrator to repeat an ambiguous operation.
 */
export interface AgentRunRecoveryPort {
  recover(run: AgentRunRecord): Promise<
    | { readonly kind: "RESTART_SAFE" }
    | {
        readonly kind: "RESUME_WITH_CHECKPOINT";
        readonly context: ContextPackage;
        readonly toolResults: readonly LlmToolResult[];
      }
    | { readonly kind: "RECONCILIATION_REQUIRED"; readonly reasonCode: string }
  >;
}
