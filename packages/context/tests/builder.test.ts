import type {
  AgentId,
  AgentRunId,
  ContextBuildId,
  ConversationId,
  WorkspaceId,
} from "@durbash/shared";
import { describe, expect, it, vi } from "vitest";

import {
  DeterministicContextBuilder,
  createContextSourceBudgets,
  type ContextBuildFailure,
  type ContextCandidate,
  type ContextRequest,
  type ContextSourceProvider,
  type ContextSourceType,
  type TokenEstimator,
} from "../src/index.js";

const workspaceId = "01945f1a-8b20-7000-8000-000000000001" as WorkspaceId;
const otherWorkspaceId = "01945f1a-8b20-7000-8000-000000000002" as WorkspaceId;

const request: ContextRequest = {
  buildId: "01945f1a-8b20-7000-8000-000000000003" as ContextBuildId,
  scope: {
    workspaceId,
    agentId: "01945f1a-8b20-7000-8000-000000000004" as AgentId,
    agentRunId: "01945f1a-8b20-7000-8000-000000000005" as AgentRunId,
    conversationId: "01945f1a-8b20-7000-8000-000000000006" as ConversationId,
  },
  query: "Can we see that property Sunday?",
  contextPolicyVersion: "phase1-v1",
  enabledSources: ["CRM", "MEMORY"],
  totalTokenBudget: 20,
  sourceBudgets: createContextSourceBudgets({ CRM: 10, MEMORY: 10 }),
  requestedAt: "2026-08-31T12:00:00.000Z",
};

const oneToken: TokenEstimator = { estimate: () => 1 };

function candidate(
  sourceType: ContextSourceType,
  reference: string,
  overrides: Partial<ContextCandidate> = {},
): ContextCandidate {
  return {
    reference,
    workspaceId,
    sourceType,
    sourceId: reference,
    content: reference,
    authority: sourceType === "CRM" ? "AUTHORITATIVE" : "CURATED",
    sensitivity: "INTERNAL",
    provenance: {
      module: sourceType.toLowerCase(),
      entityType: "fixture",
      entityId: reference,
    },
    permission: "ALLOWED",
    required: false,
    priority: 1,
    ...overrides,
  };
}

function provider(
  sourceType: ContextSourceType,
  candidates: readonly ContextCandidate[],
): ContextSourceProvider & { load: ReturnType<typeof vi.fn> } {
  return { sourceType, load: vi.fn(async () => candidates) };
}

describe("DeterministicContextBuilder", () => {
  it("selects in stable source/priority order independent of provider order", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("MEMORY", [candidate("MEMORY", "memory-low")]),
        provider("CRM", [
          candidate("CRM", "crm-low", { priority: 1 }),
          candidate("CRM", "crm-high", { priority: 5 }),
        ]),
      ],
      oneToken,
    );

    const result = await builder.build(request);

    expect(result.items.map((item) => item.reference)).toEqual([
      "crm-high",
      "crm-low",
      "memory-low",
    ]);
    expect(result.trace.usedTokens).toBe(3);
  });

  it("filters denied and wrong-workspace candidates before packaging content", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", [
          candidate("CRM", "allowed"),
          candidate("CRM", "denied", {
            permission: "DENIED",
            content: "forbidden-secret",
          }),
          candidate("CRM", "foreign", {
            workspaceId: otherWorkspaceId,
            content: "foreign-secret",
          }),
        ]),
        provider("MEMORY", []),
      ],
      oneToken,
    );

    const result = await builder.build(request);

    expect(result.items.map((item) => item.reference)).toEqual(["allowed"]);
    expect(result.trace.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: "denied",
          reason: "PERMISSION_DENIED",
        }),
        expect.objectContaining({
          reference: "foreign",
          reason: "WRONG_WORKSPACE",
        }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain("forbidden-secret");
    expect(JSON.stringify(result)).not.toContain("foreign-secret");
  });

  it("fails rather than silently dropping a required over-budget item", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", [candidate("CRM", "required", { required: true })]),
        provider("MEMORY", []),
      ],
      { estimate: () => 11 },
    );

    await expect(builder.build(request)).rejects.toMatchObject({
      code: "REQUIRED_ITEM_EXCEEDS_BUDGET",
    } satisfies Partial<ContextBuildFailure>);
  });

  it("rejects a provider that attempts to relabel data as another source", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", [candidate("MEMORY", "mislabelled")]),
        provider("MEMORY", []),
      ],
      oneToken,
    );

    await expect(builder.build(request)).rejects.toMatchObject({
      code: "INVALID_PROVIDER_OUTPUT",
    } satisfies Partial<ContextBuildFailure>);
  });

  it("refreshes only invalidated sources and reuses the rest", async () => {
    const crm = provider("CRM", [candidate("CRM", "crm-v1")]);
    const memory = provider("MEMORY", [candidate("MEMORY", "memory-v1")]);
    const builder = new DeterministicContextBuilder([crm, memory], oneToken);
    const initial = await builder.build(request);
    crm.load.mockResolvedValue([candidate("CRM", "crm-v2")]);

    const refreshed = await builder.refresh(initial, request, ["CRM"]);

    expect(refreshed.items.map((item) => item.reference)).toEqual([
      "crm-v2",
      "memory-v1",
    ]);
    expect(crm.load.mock.calls).toHaveLength(2);
    expect(memory.load.mock.calls).toHaveLength(1);
    expect(refreshed.trace.refreshedSources).toEqual(["CRM"]);
    expect(
      refreshed.trace.decisions.find(
        (decision) => decision.reference === "memory-v1",
      )?.reason,
    ).toBe("REUSED");
  });
});
