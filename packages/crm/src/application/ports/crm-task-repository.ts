import type {
  AgentRunId,
  ContactId,
  OpportunityId,
  TenantScope,
  ToolExecutionId,
} from "@durbash/shared";

import type { CrmTask, CrmTaskAssignee } from "../../domain/crm-task.js";

export interface PersistCrmTaskInput {
  readonly contactId: ContactId;
  readonly opportunityId: OpportunityId | null;
  readonly title: string;
  readonly dueAt: Date | null;
  readonly assignee: CrmTaskAssignee;
  readonly expectedContactVersion: number;
  readonly sourceAgentRunId: AgentRunId;
  readonly toolExecutionId: ToolExecutionId;
  readonly idempotencyKey: string;
  readonly commandHash: string;
}

export type PersistCrmTaskResult =
  | { readonly kind: "CREATED"; readonly task: CrmTask }
  | { readonly kind: "REPLAYED"; readonly task: CrmTask }
  | { readonly kind: "IDEMPOTENCY_CONFLICT" }
  | { readonly kind: "CONTACT_NOT_FOUND" }
  | { readonly kind: "CONTACT_INACTIVE" }
  | {
      readonly kind: "VERSION_CONFLICT";
      readonly actualContactVersion: number;
    }
  | { readonly kind: "OPPORTUNITY_NOT_FOUND" }
  | { readonly kind: "ASSIGNEE_NOT_FOUND" }
  | { readonly kind: "EXECUTION_SCOPE_MISMATCH" };

export interface CrmTaskRepository {
  createTask(
    scope: TenantScope,
    input: PersistCrmTaskInput,
  ): Promise<PersistCrmTaskResult>;
}
