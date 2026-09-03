import {
  applicationFailure,
  sha256,
  type AgentRunId,
  type ContactId,
  type OpportunityId,
  type TenantScope,
  type ToolExecutionId,
} from "@durbash/shared";

import type { CrmTask, CrmTaskAssignee } from "../domain/crm-task.js";
import type { CrmTaskRepository } from "./ports/crm-task-repository.js";

const MAXIMUM_TASK_TITLE_LENGTH = 200;
const MAXIMUM_IDEMPOTENCY_KEY_LENGTH = 200;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface CreateTaskCommand {
  readonly contactId: ContactId;
  readonly opportunityId: OpportunityId | null;
  readonly title: string;
  readonly dueAt: Date | null;
  readonly assignee: CrmTaskAssignee;
  readonly expectedContactVersion: number;
  readonly sourceAgentRunId: AgentRunId;
  readonly toolExecutionId: ToolExecutionId;
  readonly idempotencyKey: string;
}

export interface CreateTaskResult {
  readonly task: CrmTask;
  readonly outcome: "CREATED" | "REPLAYED";
}

export class CreateTask {
  constructor(private readonly repository: CrmTaskRepository) {}

  async execute(
    scope: TenantScope,
    command: CreateTaskCommand,
  ): Promise<CreateTaskResult> {
    const title = normalizeTaskTitle(command.title);
    const dueAt = normalizeDueAt(command.dueAt);
    validateExpectedContactVersion(command.expectedContactVersion);
    validateIdempotencyKey(command.idempotencyKey);
    validateAssignee(command.assignee);

    const result = await this.repository.createTask(scope, {
      contactId: command.contactId,
      opportunityId: command.opportunityId,
      title,
      dueAt,
      assignee: command.assignee,
      expectedContactVersion: command.expectedContactVersion,
      sourceAgentRunId: command.sourceAgentRunId,
      toolExecutionId: command.toolExecutionId,
      idempotencyKey: command.idempotencyKey,
      commandHash: sha256({
        workspaceId: scope.workspaceId,
        createdByPrincipalId: scope.principalId,
        contactId: command.contactId,
        opportunityId: command.opportunityId,
        title,
        dueAt: dueAt?.toISOString() ?? null,
        assigneeType: command.assignee.type,
        assigneeId: command.assignee.id,
        expectedContactVersion: command.expectedContactVersion,
        sourceAgentRunId: command.sourceAgentRunId,
        toolExecutionId: command.toolExecutionId,
      }),
    });

    switch (result.kind) {
      case "CREATED":
        return { task: result.task, outcome: "CREATED" };
      case "REPLAYED":
        return { task: result.task, outcome: "REPLAYED" };
      case "IDEMPOTENCY_CONFLICT":
        throw applicationFailure({
          code: "CRM_TASK_IDEMPOTENCY_CONFLICT",
          category: "CONFLICT",
          retryable: false,
          safeMessage:
            "The task idempotency key was already used for different input",
        });
      case "CONTACT_NOT_FOUND":
        throw applicationFailure({
          code: "CRM_CONTACT_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage: "The requested contact was not found",
        });
      case "CONTACT_INACTIVE":
        throw applicationFailure({
          code: "CRM_CONTACT_INACTIVE",
          category: "CONFLICT",
          retryable: false,
          safeMessage: "Tasks can only be created for an active contact",
        });
      case "VERSION_CONFLICT":
        throw applicationFailure({
          code: "CRM_VERSION_CONFLICT",
          category: "CONFLICT",
          retryable: false,
          safeMessage: "The contact changed before the task could be created",
          details: { actualVersion: result.actualContactVersion },
        });
      case "OPPORTUNITY_NOT_FOUND":
        throw applicationFailure({
          code: "CRM_TASK_OPPORTUNITY_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage:
            "The task opportunity is unavailable for the requested contact",
        });
      case "ASSIGNEE_NOT_FOUND":
        throw applicationFailure({
          code: "CRM_TASK_ASSIGNEE_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage: "The requested task assignee is unavailable",
        });
      case "EXECUTION_SCOPE_MISMATCH":
        throw applicationFailure({
          code: "CRM_TASK_EXECUTION_SCOPE_MISMATCH",
          category: "AUTHORIZATION",
          retryable: false,
          safeMessage:
            "The task execution does not belong to this contact and agent run",
        });
    }
  }
}

function normalizeTaskTitle(value: string): string {
  if (containsControlCharacter(value)) {
    throw invalidTaskTitle();
  }
  const normalized = value.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (
    normalized.length === 0 ||
    [...normalized].length > MAXIMUM_TASK_TITLE_LENGTH
  ) {
    throw invalidTaskTitle();
  }
  return normalized;
}

function invalidTaskTitle(): Error {
  return applicationFailure({
    code: "CRM_TASK_INVALID_TITLE",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "Task title must be plain text between 1 and 200 characters",
  });
}

function normalizeDueAt(value: Date | null): Date | null {
  if (value === null) return null;
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw applicationFailure({
      code: "CRM_TASK_INVALID_DUE_AT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Task dueAt must be an explicit valid timestamp",
    });
  }
  return new Date(value.getTime());
}

function validateExpectedContactVersion(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw applicationFailure({
      code: "CRM_TASK_INVALID_CONTACT_VERSION",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "A positive contact version is required",
    });
  }
}

function validateIdempotencyKey(value: string): void {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    value.length > MAXIMUM_IDEMPOTENCY_KEY_LENGTH ||
    containsControlCharacter(value)
  ) {
    throw applicationFailure({
      code: "CRM_INVALID_IDEMPOTENCY_KEY",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "A bounded idempotency key is required",
    });
  }
}

function validateAssignee(value: CrmTaskAssignee): void {
  const valid =
    value.type === "UNASSIGNED"
      ? value.id === null
      : (value.type === "HUMAN" || value.type === "AGENT") &&
        typeof value.id === "string" &&
        UUID.test(value.id);
  if (valid) return;
  throw applicationFailure({
    code: "CRM_TASK_INVALID_ASSIGNEE",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "Task assignee must use the closed CRM assignee contract",
  });
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      (codePoint <= 31 || (codePoint >= 127 && codePoint <= 159))
    ) {
      return true;
    }
  }
  return false;
}
