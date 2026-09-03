import {
  agentRunId,
  contactId,
  createTenantScope,
  principalId,
  toolExecutionId,
  workspaceId,
} from "@durbash/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { tenantDatabase } from "@durbash/infra/postgres";

import { PostgresCrmRepository } from "./crm-repository.js";

vi.mock("@durbash/infra/postgres", () => ({
  tenantDatabase: vi.fn(),
}));

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const RUN_ID = agentRunId("018f3d5e-7b8a-7000-8000-000000000021");
const TOOL_EXECUTION_ID = toolExecutionId(
  "018f3d5e-7b8a-7000-8000-000000000022",
);
const NOW = new Date("2026-08-31T12:00:00.000Z");

const executeQuery = vi.fn();
const executor = {
  transformQuery: (node: unknown) => node,
  compileQuery: (query: unknown) => ({
    query,
    sql: "test query",
    parameters: [],
  }),
  executeQuery,
};
const database = { getExecutor: () => executor };

function scope() {
  return createTenantScope({
    workspaceId: WORKSPACE_ID,
    principalId: principalId("018f3d5e-7b8a-7000-8000-000000000012"),
  });
}

const contactRow = {
  workspace_id: WORKSPACE_ID,
  contact_id: CONTACT_ID,
  display_name: "Amit",
  status: "ACTIVE",
  version: 1,
  created_at: NOW,
  updated_at: NOW,
};

const opportunityRow = {
  workspace_id: WORKSPACE_ID,
  opportunity_id: "018f3d5e-7b8a-7000-8000-000000000003",
  contact_id: CONTACT_ID,
  stage_code: "QUALIFIED",
  status: "OPEN",
  version: 1,
  created_at: NOW,
  updated_at: NOW,
};

describe("PostgresCrmRepository selective contact state", () => {
  beforeEach(() => {
    executeQuery.mockReset();
    vi.mocked(tenantDatabase).mockReturnValue(database as never);
  });

  it("does not execute an opportunity query when it is excluded", async () => {
    executeQuery.mockResolvedValueOnce({ rows: [contactRow] });

    const state = await new PostgresCrmRepository().getContactState(
      scope(),
      CONTACT_ID,
      { fieldKeys: [], includeOpportunity: false },
    );

    expect(state?.opportunity).toBeNull();
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it("preserves the full opportunity read when selection is omitted", async () => {
    executeQuery
      .mockResolvedValueOnce({ rows: [contactRow] })
      .mockResolvedValueOnce({ rows: [opportunityRow] })
      .mockResolvedValueOnce({ rows: [] });

    const state = await new PostgresCrmRepository().getContactState(
      scope(),
      CONTACT_ID,
    );

    expect(state?.opportunity).toMatchObject({
      opportunityId: opportunityRow.opportunity_id,
      stageCode: "QUALIFIED",
    });
    expect(executeQuery).toHaveBeenCalledTimes(3);
  });
});

describe("PostgresCrmRepository task creation", () => {
  beforeEach(() => {
    executeQuery.mockReset();
    vi.mocked(tenantDatabase).mockReturnValue(database as never);
  });

  const input = {
    contactId: CONTACT_ID,
    opportunityId: null,
    title: "Follow up with customer",
    dueAt: null,
    assignee: { type: "UNASSIGNED", id: null } as const,
    expectedContactVersion: 1,
    sourceAgentRunId: RUN_ID,
    toolExecutionId: TOOL_EXECUTION_ID,
    idempotencyKey: "run-1:call-1:crm.create_task@1",
    commandHash: "a".repeat(64),
  };

  const taskRow = {
    workspace_id: WORKSPACE_ID,
    task_id: "018f3d5e-7b8a-7000-8000-000000000023",
    contact_id: CONTACT_ID,
    opportunity_id: null,
    title: input.title,
    status: "OPEN",
    due_at: null,
    assignee_type: "UNASSIGNED",
    assignee_id: null,
    created_by_principal_id: scope().principalId,
    source_agent_run_id: RUN_ID,
    tool_execution_id: TOOL_EXECUTION_ID,
    command_hash: input.commandHash,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
  };

  it("returns an exact persisted replay without touching the contact", async () => {
    executeQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [taskRow] });

    const result = await new PostgresCrmRepository().createTask(scope(), input);

    expect(result).toMatchObject({
      kind: "REPLAYED",
      task: { taskId: taskRow.task_id, status: "OPEN" },
    });
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });

  it("rejects changed input under an existing idempotency key", async () => {
    executeQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [{ ...taskRow, command_hash: "b".repeat(64) }],
    });

    const result = await new PostgresCrmRepository().createTask(scope(), input);

    expect(result).toEqual({ kind: "IDEMPOTENCY_CONFLICT" });
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });

  it("creates one task and its append-only CRM change after all gates pass", async () => {
    executeQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            contact_status: "ACTIVE",
            contact_version: 1,
            opportunity_valid: true,
            assignee_valid: true,
            execution_scope_valid: true,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ version: 2 }] })
      .mockResolvedValueOnce({ rows: [taskRow] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await new PostgresCrmRepository().createTask(scope(), input);

    expect(result).toMatchObject({
      kind: "CREATED",
      task: {
        taskId: taskRow.task_id,
        contactId: CONTACT_ID,
        title: input.title,
        status: "OPEN",
        version: 1,
      },
    });
    expect(executeQuery).toHaveBeenCalledTimes(6);
  });

  it("fails closed before mutation when tool lineage is invalid", async () => {
    executeQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            contact_status: "ACTIVE",
            contact_version: 1,
            opportunity_valid: true,
            assignee_valid: true,
            execution_scope_valid: false,
          },
        ],
      });

    const result = await new PostgresCrmRepository().createTask(scope(), input);

    expect(result).toEqual({ kind: "EXECUTION_SCOPE_MISMATCH" });
    expect(executeQuery).toHaveBeenCalledTimes(3);
  });
});
