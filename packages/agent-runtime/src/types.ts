import type { ContextBuildId } from "@durbash/shared";
import type {
  AgentId,
  AgentRunId,
  ConversationId,
  MessageId,
  WorkspaceId,
} from "@durbash/shared";
import type { LlmProviderConfigSnapshot } from "@durbash/llm";

import type {
  AgentRunStatus,
  TerminalAgentRunStatus,
} from "./state-machine.js";

export interface AgentRunLimits {
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  readonly maxTotalSteps: number;
  readonly maxInvalidOutputRepairs: number;
  readonly maxProviderRetries: number;
  readonly maxRunDurationMs: number;
}

export const DEFAULT_AGENT_RUN_LIMITS: AgentRunLimits = {
  maxModelCalls: 3,
  maxToolCalls: 4,
  maxTotalSteps: 6,
  maxInvalidOutputRepairs: 1,
  maxProviderRetries: 1,
  maxRunDurationMs: 30_000,
};

export function assertAgentRunLimits(limits: AgentRunLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
  }
  if (
    limits.maxModelCalls === 0 ||
    limits.maxTotalSteps === 0 ||
    limits.maxRunDurationMs === 0
  ) {
    throw new RangeError(
      "Model calls, total steps, and run duration must be greater than zero",
    );
  }
}

export interface AgentConfigurationSnapshot {
  readonly agentConfigVersionId: string;
  readonly toolRegistryVersion: string;
  readonly contextPolicyVersion: string;
  readonly providerConfig: LlmProviderConfigSnapshot;
  readonly outputContractVersion: string;
  readonly maxOutputTokens: number;
  readonly allowedTools: readonly string[];
}

export interface AgentRunFailure {
  readonly code: string;
  readonly safeMessage: string;
  readonly retryable: boolean;
  readonly reconciliationRequired: boolean;
}

export interface AgentRunRecord {
  readonly id: AgentRunId;
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly conversationId: ConversationId;
  readonly inputMessageId: MessageId;
  readonly conversationVersionAtAdmission: number;
  readonly status: AgentRunStatus;
  readonly version: number;
  readonly leaseOwner: string;
  readonly leaseVersion: number;
  readonly modelCallCount: number;
  readonly toolCallCount: number;
  readonly totalStepCount: number;
  readonly invalidOutputRepairCount: number;
  readonly providerRetryCount: number;
  readonly configuration: AgentConfigurationSnapshot;
  readonly limits: AgentRunLimits;
  readonly contextBuildId: ContextBuildId | null;
  readonly outputMessageId: MessageId | null;
  readonly failure: AgentRunFailure | null;
  readonly terminalReasonCode: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface AgentRunLease {
  readonly owner: string;
  readonly version: number;
}

export interface AgentRunTransitionPatch {
  readonly modelCallsDelta?: number;
  readonly toolCallsDelta?: number;
  readonly totalStepsDelta?: number;
  readonly invalidOutputRepairsDelta?: number;
  readonly providerRetriesDelta?: number;
  readonly contextBuildId?: ContextBuildId;
  readonly outputMessageId?: MessageId;
  readonly failure?: AgentRunFailure;
  readonly terminalReasonCode?: string;
}

export interface AgentRunTransitionCommand {
  readonly workspaceId: WorkspaceId;
  readonly runId: AgentRunId;
  readonly lease: AgentRunLease;
  readonly expectedStatus: AgentRunStatus;
  readonly expectedVersion: number;
  readonly toStatus: AgentRunStatus;
  readonly occurredAt: string;
  readonly patch?: AgentRunTransitionPatch;
}

export type AgentRunTransitionResult =
  | { readonly kind: "UPDATED"; readonly run: AgentRunRecord }
  | { readonly kind: "NOT_FOUND" }
  | { readonly kind: "CONFLICT"; readonly current: AgentRunRecord }
  | { readonly kind: "LEASE_LOST"; readonly current: AgentRunRecord };

export interface AgentRunStore {
  get(
    workspaceId: WorkspaceId,
    runId: AgentRunId,
  ): Promise<AgentRunRecord | null>;
  transition(
    command: AgentRunTransitionCommand,
  ): Promise<AgentRunTransitionResult>;
}

export interface ExecuteAgentRunInput {
  readonly workspaceId: WorkspaceId;
  readonly runId: AgentRunId;
  readonly lease: AgentRunLease;
}

export type ExecuteAgentRunOutcome =
  | {
      readonly kind: "TERMINAL";
      readonly status: TerminalAgentRunStatus;
      readonly run: AgentRunRecord;
    }
  | { readonly kind: "NOT_FOUND" }
  | { readonly kind: "LEASE_LOST"; readonly run: AgentRunRecord }
  | { readonly kind: "CONFLICT"; readonly run: AgentRunRecord }
  | {
      readonly kind: "RECOVERY_REQUIRED";
      readonly run: AgentRunRecord;
      readonly reasonCode: "NONTERMINAL_RUN_REQUIRES_CHECKPOINT";
    };
