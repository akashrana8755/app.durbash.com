import type {
  AgentId,
  AgentRunId,
  ConversationId,
  PrincipalId,
  ToolExecutionId,
  WorkspaceId,
} from "@durbash/shared";
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryToolExecutionStore,
  RiskBasedToolAuthorizationPolicy,
  ToolExecutor,
  ToolRegistry,
  ToolRegistryFailure,
  type ToolDefinition,
  type ToolExecutionScope,
  type ToolHandler,
  type ToolJsonObject,
} from "../src/index.js";

const definition: ToolDefinition = {
  name: "crm.update_contact_fields@1",
  description: "Updates the Phase 1 CRM field allowlist",
  risk: "LOW_RISK_WRITE",
  sideEffect: "INTERNAL_WRITE",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { budgetMax: { type: "integer", minimum: 1 } },
    required: ["budgetMax"],
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      version: { type: "integer" },
      budgetMax: { type: "integer" },
    },
    required: ["version", "budgetMax"],
  },
  requiredCapabilities: ["crm.tools"],
  requiredPermissions: ["crm:write"],
  allowedEnvironments: ["DEVELOPMENT", "TEST"],
  contextInvalidations: ["CRM_CHANGED"],
};

const scope: ToolExecutionScope = {
  workspaceId: "01945f1a-8b20-7000-8000-000000000001" as WorkspaceId,
  agentId: "01945f1a-8b20-7000-8000-000000000002" as AgentId,
  agentRunId: "01945f1a-8b20-7000-8000-000000000003" as AgentRunId,
  conversationId: "01945f1a-8b20-7000-8000-000000000004" as ConversationId,
  authenticatedPrincipalId:
    "01945f1a-8b20-7000-8000-000000000005" as PrincipalId,
  allowedTools: [definition.name],
  workspaceCapabilities: ["crm.tools"],
  actorPermissions: ["crm:write"],
  environment: "TEST",
};

let next = 10;
const nextId = (): ToolExecutionId =>
  `01945f1a-8b20-7000-8000-${String(next++).padStart(12, "0")}` as ToolExecutionId;

describe("Tool Runtime", () => {
  it("rejects unversioned definitions and model-facing tenant identifiers", () => {
    const handler: ToolHandler = {
      execute: vi.fn(async () => ({ ok: true as const, value: {} })),
    };
    expect(
      () =>
        new ToolRegistry([
          {
            definition: { ...definition, name: "update_contact" },
            handler,
          },
        ]),
    ).toThrow(ToolRegistryFailure);
    expect(
      () =>
        new ToolRegistry([
          {
            definition: {
              ...definition,
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: { workspaceId: { type: "string" } },
              },
            },
            handler,
          },
        ]),
    ).toThrow(/server-derived identity/);
  });

  it("exposes tools only through the full visibility intersection", () => {
    const registry = new ToolRegistry([
      {
        definition,
        handler: {
          execute: vi.fn(async () => ({ ok: true as const, value: {} })),
        },
      },
    ]);

    expect(registry.listVisible(scope)).toHaveLength(1);
    expect(
      registry.listVisible({ ...scope, actorPermissions: [] }),
    ).toHaveLength(0);
    expect(
      registry.listVisible({ ...scope, workspaceCapabilities: [] }),
    ).toHaveLength(0);
    expect(registry.listVisible({ ...scope, allowedTools: [] })).toHaveLength(
      0,
    );
  });

  it("validates arguments before the handler and rejects scope smuggling", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      value: { version: 2, budgetMax: 70 },
    }));
    const registry = new ToolRegistry([
      { definition, handler: { execute: handler } },
    ]);
    const executor = new ToolExecutor(
      registry,
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await expect(
      executor.execute(scope, {
        id: "call-1",
        name: definition.name,
        arguments: { budgetMax: "70" },
      }),
    ).resolves.toMatchObject({ status: "INVALID_ARGUMENTS" });
    await expect(
      executor.execute(scope, {
        id: "call-2",
        name: definition.name,
        arguments: { budgetMax: 70, nested: { workspaceId: "foreign" } },
      }),
    ).resolves.toMatchObject({ status: "INVALID_ARGUMENTS" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("executes once, replays the stored result, and conflicts on changed input", async () => {
    const handler = vi.fn(async (_context, args: ToolJsonObject) => {
      const budgetMax = args["budgetMax"];
      if (typeof budgetMax !== "number") {
        throw new TypeError("budgetMax must be numeric after validation");
      }
      return {
        ok: true as const,
        value: { version: 2, budgetMax },
      };
    });
    const store = new InMemoryToolExecutionStore(nextId);
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler: { execute: handler } }]),
      new RiskBasedToolAuthorizationPolicy(),
      store,
    );
    const proposal = {
      id: "call-1",
      name: definition.name,
      arguments: { budgetMax: 70 },
    };

    const first = await executor.execute(scope, proposal);
    const replay = await executor.execute(scope, proposal);
    const conflict = await executor.execute(scope, {
      ...proposal,
      arguments: { budgetMax: 65 },
    });

    expect(first).toMatchObject({ status: "SUCCEEDED", replayed: false });
    expect(replay).toMatchObject({ status: "SUCCEEDED", replayed: true });
    expect(conflict).toMatchObject({ status: "CONFLICT" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(store.records()).toHaveLength(1);
  });

  it("fails closed when a risk requires an unavailable approval workflow", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, value: {} }));
    const mediumRisk = {
      ...definition,
      risk: "MEDIUM_RISK_WRITE" as const,
    };
    const executor = new ToolExecutor(
      new ToolRegistry([
        { definition: mediumRisk, handler: { execute: handler } },
      ]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await expect(
      executor.execute(scope, {
        id: "call-approval",
        name: definition.name,
        arguments: { budgetMax: 70 },
      }),
    ).resolves.toMatchObject({
      status: "APPROVAL_REQUIRED",
      approvalType: "HUMAN_APPROVAL",
    });
    expect(handler).not.toHaveBeenCalled();
  });
});
