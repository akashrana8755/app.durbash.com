import {
  agentId,
  agentRunId,
  brand,
  contactId,
  createTenantScope,
  opportunityId,
  principalId,
  toolExecutionId,
  workspaceId,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import type { CrmTask } from "../domain/crm-task.js";
import { CreateTask, type CreateTaskCommand } from "./create-task.js";
import type {
  CrmTaskRepository,
  PersistCrmTaskInput,
  PersistCrmTaskResult,
} from "./ports/crm-task-repository.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const OPPORTUNITY_ID = opportunityId("018f3d5e-7b8a-7000-8000-000000000003");
const PRINCIPAL_ID = principalId("018f3d5e-7b8a-7000-8000-000000000012");
const RUN_ID = agentRunId("018f3d5e-7b8a-7000-8000-000000000021");
const TOOL_EXECUTION_ID = toolExecutionId(
  "018f3d5e-7b8a-7000-8000-000000000022",
);
const NOW = new Date("2026-08-31T12:00:00.000Z");

function scope() {
  return createTenantScope({
    workspaceId: WORKSPACE_ID,
    principalId: PRINCIPAL_ID,
  });
}

function command(
  overrides: Partial<CreateTaskCommand> = {},
): CreateTaskCommand {
  return {
    contactId: CONTACT_ID,
    opportunityId: null,
    title: "Follow up with customer",
    dueAt: null,
    assignee: { type: "UNASSIGNED", id: null },
    expectedContactVersion: 4,
    sourceAgentRunId: RUN_ID,
    toolExecutionId: TOOL_EXECUTION_ID,
    idempotencyKey: "run-1:tool-call-1:crm.create_task@1",
    ...overrides,
  };
}

function storedTask(input: PersistCrmTaskInput): CrmTask {
  return {
    workspaceId: WORKSPACE_ID,
    taskId: brand<string, "CrmTaskId">("018f3d5e-7b8a-7000-8000-000000000023"),
    contactId: input.contactId,
    opportunityId: input.opportunityId,
    title: input.title,
    status: "OPEN",
    dueAt: input.dueAt,
    assignee: input.assignee,
    createdByPrincipalId: PRINCIPAL_ID,
    sourceAgentRunId: input.sourceAgentRunId,
    toolExecutionId: input.toolExecutionId,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

class FakeTaskRepository implements CrmTaskRepository {
  readonly inputs: PersistCrmTaskInput[] = [];
  resultKind: PersistCrmTaskResult["kind"] = "CREATED";
  actualContactVersion = 9;

  async createTask(
    _scope: ReturnType<typeof scope>,
    input: PersistCrmTaskInput,
  ): Promise<PersistCrmTaskResult> {
    this.inputs.push(input);
    switch (this.resultKind) {
      case "CREATED":
      case "REPLAYED":
        return { kind: this.resultKind, task: storedTask(input) };
      case "VERSION_CONFLICT":
        return {
          kind: "VERSION_CONFLICT",
          actualContactVersion: this.actualContactVersion,
        };
      default:
        return { kind: this.resultKind };
    }
  }
}

describe("CreateTask", () => {
  it("normalizes a closed task command and returns durable task state", async () => {
    const repository = new FakeTaskRepository();
    const service = new CreateTask(repository);

    const result = await service.execute(
      scope(),
      command({
        opportunityId: OPPORTUNITY_ID,
        title: "  Follow   up with customer  ",
        dueAt: new Date("2026-09-15T14:30:00.000Z"),
        assignee: {
          type: "AGENT",
          id: agentId("018f3d5e-7b8a-7000-8000-000000000024"),
        },
      }),
    );

    expect(result.outcome).toBe("CREATED");
    expect(result.task).toMatchObject({
      contactId: CONTACT_ID,
      opportunityId: OPPORTUNITY_ID,
      title: "Follow up with customer",
      status: "OPEN",
      version: 1,
    });
    expect(repository.inputs[0]).toMatchObject({
      title: "Follow up with customer",
      expectedContactVersion: 4,
    });
    expect(repository.inputs[0]?.commandHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("generates the same command hash for an exact retry", async () => {
    const repository = new FakeTaskRepository();
    const service = new CreateTask(repository);
    const requested = command();

    await service.execute(scope(), requested);
    repository.resultKind = "REPLAYED";
    const replay = await service.execute(scope(), requested);

    expect(replay.outcome).toBe("REPLAYED");
    expect(repository.inputs[0]?.commandHash).toBe(
      repository.inputs[1]?.commandHash,
    );
  });

  it("changes the fingerprint when normalized business input changes", async () => {
    const repository = new FakeTaskRepository();
    const service = new CreateTask(repository);

    await service.execute(scope(), command());
    await service.execute(
      scope(),
      command({ title: "Send the customer a property shortlist" }),
    );

    expect(repository.inputs[0]?.commandHash).not.toBe(
      repository.inputs[1]?.commandHash,
    );
  });

  it.each([
    ["IDEMPOTENCY_CONFLICT", "CRM_TASK_IDEMPOTENCY_CONFLICT"],
    ["CONTACT_NOT_FOUND", "CRM_CONTACT_NOT_FOUND"],
    ["CONTACT_INACTIVE", "CRM_CONTACT_INACTIVE"],
    ["VERSION_CONFLICT", "CRM_VERSION_CONFLICT"],
    ["OPPORTUNITY_NOT_FOUND", "CRM_TASK_OPPORTUNITY_NOT_FOUND"],
    ["ASSIGNEE_NOT_FOUND", "CRM_TASK_ASSIGNEE_NOT_FOUND"],
    ["EXECUTION_SCOPE_MISMATCH", "CRM_TASK_EXECUTION_SCOPE_MISMATCH"],
  ] as const)("maps %s to the safe %s failure", async (kind, code) => {
    const repository = new FakeTaskRepository();
    repository.resultKind = kind;

    await expect(
      new CreateTask(repository).execute(scope(), command()),
    ).rejects.toMatchObject({ code, retryable: false });
  });

  it.each([
    [command({ title: " \n " }), "CRM_TASK_INVALID_TITLE"],
    [command({ dueAt: new Date(Number.NaN) }), "CRM_TASK_INVALID_DUE_AT"],
    [
      command({ expectedContactVersion: 0 }),
      "CRM_TASK_INVALID_CONTACT_VERSION",
    ],
    [command({ idempotencyKey: " padded " }), "CRM_INVALID_IDEMPOTENCY_KEY"],
    [
      command({
        assignee: {
          type: "HUMAN",
          id: "not-a-uuid",
        } as CreateTaskCommand["assignee"],
      }),
      "CRM_TASK_INVALID_ASSIGNEE",
    ],
  ] as const)("rejects invalid input with %s", async (input, code) => {
    const repository = new FakeTaskRepository();

    await expect(
      new CreateTask(repository).execute(scope(), input),
    ).rejects.toMatchObject({ code, category: "VALIDATION" });
    expect(repository.inputs).toHaveLength(0);
  });
});
