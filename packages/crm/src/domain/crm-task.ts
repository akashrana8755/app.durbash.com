import type {
  AgentId,
  AgentRunId,
  Brand,
  ContactId,
  OpportunityId,
  PrincipalId,
  ToolExecutionId,
  WorkspaceId,
} from "@durbash/shared";

export type CrmTaskId = Brand<string, "CrmTaskId">;

export type CrmTaskStatus = "OPEN" | "COMPLETED" | "CANCELLED";

export type CrmTaskAssignee =
  | { readonly type: "UNASSIGNED"; readonly id: null }
  | { readonly type: "HUMAN"; readonly id: PrincipalId }
  | { readonly type: "AGENT"; readonly id: AgentId };

/**
 * CRM owns task state. A task is actionable business state rather than a
 * scheduled job: `dueAt` is stored as an explicit timestamp and is never
 * interpreted as a relative scheduling instruction.
 */
export interface CrmTask {
  readonly workspaceId: WorkspaceId;
  readonly taskId: CrmTaskId;
  readonly contactId: ContactId;
  readonly opportunityId: OpportunityId | null;
  readonly title: string;
  readonly status: CrmTaskStatus;
  readonly dueAt: Date | null;
  readonly assignee: CrmTaskAssignee;
  readonly createdByPrincipalId: PrincipalId;
  readonly sourceAgentRunId: AgentRunId;
  readonly toolExecutionId: ToolExecutionId;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
