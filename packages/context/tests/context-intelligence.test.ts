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
  DeterministicContextPlanner,
  createContextSourceBudgets,
  rankContextCandidates,
  type ContextCandidate,
  type ContextRequest,
  type ContextSourceLoadResult,
  type ContextSourceProvider,
  type ContextSourceType,
  type TokenEstimator,
} from "../src/index.js";

const workspaceId = "01945f1a-8b20-7000-8000-000000000001" as WorkspaceId;
const otherWorkspaceId = "01945f1a-8b20-7000-8000-000000000002" as WorkspaceId;

function request(enabledSources: readonly ContextSourceType[]): ContextRequest {
  return {
    buildId: "01945f1a-8b20-7000-8000-000000000003" as ContextBuildId,
    scope: {
      workspaceId,
      agentId: "01945f1a-8b20-7000-8000-000000000004" as AgentId,
      agentRunId: "01945f1a-8b20-7000-8000-000000000005" as AgentRunId,
      conversationId: "01945f1a-8b20-7000-8000-000000000006" as ConversationId,
    },
    query: "What is the current budget?",
    contextPolicyVersion: "phase2-v1",
    enabledSources,
    totalTokenBudget: 100,
    sourceBudgets: createContextSourceBudgets({ CRM: 100, MEMORY: 100 }),
    requestedAt: "2026-08-31T12:00:00.000Z",
  };
}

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
    content: `${reference} content`,
    authority: sourceType === "CRM" ? "AUTHORITATIVE" : "CURATED",
    sensitivity: "CONFIDENTIAL",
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
  output: readonly ContextCandidate[] | ContextSourceLoadResult,
): ContextSourceProvider {
  return { sourceType, load: vi.fn(async () => output) };
}

const oneToken: TokenEstimator = { estimate: () => 1 };

describe("Phase 2 context ranking and conflicts", () => {
  it("rejects trace fields whose UTF-8 encoding exceeds database bounds", async () => {
    const invalid = candidate("KNOWLEDGE", "oversized-claim", {
      claim: { key: "€".repeat(400), value: "bounded" },
    });
    const builder = new DeterministicContextBuilder(
      [provider("KNOWLEDGE", [invalid])],
      oneToken,
    );

    const result = await builder.build(request(["KNOWLEDGE"]));

    expect(result.items).toEqual([]);
    expect(result.trace.decisions).toContainEqual(
      expect.objectContaining({
        reference: "oversized-claim",
        selected: false,
        reason: "INVALID_CANDIDATE",
      }),
    );
  });

  it("ranks with inspectable authority, freshness, confidence, relevance, and priority signals", () => {
    const ranked = rankContextCandidates(
      [
        candidate("MEMORY", "high-noisy", {
          authority: "CURATED",
          freshness: "HISTORICAL",
          confidence: 1,
          relevanceScore: 1,
          priority: 1_000,
        }),
        candidate("CRM", "current-authoritative", {
          freshness: "CURRENT",
          confidence: 0.9,
          relevanceScore: 0.8,
          priority: 1,
        }),
      ],
      "2026-08-31T12:00:00.000Z",
    );

    expect(ranked.map((value) => value.candidate.reference)).toEqual([
      "current-authoritative",
      "high-noisy",
    ]);
    expect(ranked[0]?.rankingSignals).toMatchObject({
      authority: 1,
      freshness: 1,
      confidence: 0.9,
      relevance: 0.8,
    });
    expect(ranked[0]!.utilityScore).toBe(ranked[0]!.rankingSignals.utility);
  });

  it("lets one current authoritative fact supersede stale lower-authority evidence", async () => {
    const current = candidate("CRM", "crm-budget", {
      content: "Current budget is 70 lakh",
      freshness: "CURRENT",
      claim: { key: "contact.budget_max", value: "70 lakh" },
    });
    const stale = candidate("MEMORY", "memory-budget", {
      content: "Older budget was 60 lakh",
      freshness: "HISTORICAL",
      claim: { key: "contact.budget_max", value: "60 lakh" },
    });
    const builder = new DeterministicContextBuilder(
      [provider("CRM", [current]), provider("MEMORY", [stale])],
      oneToken,
    );

    const result = await builder.build(request(["CRM", "MEMORY"]));

    expect(result.items.map((item) => item.reference)).toEqual(["crm-budget"]);
    expect(result.items[0]?.claim?.key).toBe("contact.budget_max");
    expect(result.items[0]?.claim?.valueHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.trace.decisions).toContainEqual(
      expect.objectContaining({
        reference: "memory-budget",
        selected: false,
        reason: "SUPERSEDED_BY_AUTHORITATIVE_FACT",
        supersededBy: "crm-budget",
      }),
    );
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        claimKey: "contact.budget_max",
        status: "RESOLVED",
        winnerReference: "crm-budget",
        supersededReferences: ["memory-budget"],
      }),
    ]);
    const serializedTrace = JSON.stringify(result.trace.conflicts);
    expect(serializedTrace).not.toContain("70 lakh");
    expect(serializedTrace).not.toContain("60 lakh");
    expect(result.trace.conflicts?.[0]?.evidence[0]?.claimValueHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("preserves unresolved competing evidence and records explicit degradation", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", [
          candidate("CRM", "crm-budget-a", {
            freshness: "CURRENT",
            claim: { key: "contact.budget_max", value: "70 lakh" },
          }),
          candidate("CRM", "crm-budget-b", {
            freshness: "CURRENT",
            claim: { key: "contact.budget_max", value: "80 lakh" },
          }),
        ]),
      ],
      oneToken,
    );

    const result = await builder.build(request(["CRM"]));

    expect(result.items.map((item) => item.reference).sort()).toEqual([
      "crm-budget-a",
      "crm-budget-b",
    ]);
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        status: "UNRESOLVED",
        resolutionReason: "COMPETING_EVIDENCE",
      }),
    ]);
    expect(result.degradations).toContainEqual({
      code: "UNRESOLVED_CONFLICT",
      detailCode: "COMPETING_EVIDENCE",
    });
  });

  it("merges semantically duplicate evidence as supporting provenance", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", [
          candidate("CRM", "crm-stage", {
            semanticKey: "contact.current_stage",
            claim: { key: "contact.stage", value: "qualified" },
            freshness: "CURRENT",
          }),
        ]),
        provider("MEMORY", [
          candidate("MEMORY", "memory-stage", {
            semanticKey: "contact.current_stage",
            claim: { key: "contact.stage", value: "qualified" },
            freshness: "RECENT",
          }),
        ]),
      ],
      oneToken,
    );

    const result = await builder.build(request(["CRM", "MEMORY"]));

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.reference).toBe("crm-stage");
    expect(result.items[0]?.rankingSignals?.utility).toEqual(
      expect.any(Number),
    );
    expect(result.items[0]?.supportingProvenance).toEqual([
      expect.objectContaining({ entityId: "memory-stage" }),
    ]);
    expect(result.trace.decisions).toContainEqual(
      expect.objectContaining({
        reference: "memory-stage",
        reason: "SEMANTIC_DUPLICATE",
      }),
    );
  });

  it("does not deduplicate semantically related but conflicting claim values", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("MEMORY", [
          candidate("MEMORY", "stage-a", {
            semanticKey: "contact.current_stage",
            claim: { key: "contact.stage", value: "qualified" },
            freshness: "RECENT",
          }),
          candidate("MEMORY", "stage-b", {
            semanticKey: "contact.current_stage",
            claim: { key: "contact.stage", value: "viewing" },
            freshness: "RECENT",
          }),
        ]),
      ],
      oneToken,
    );

    const result = await builder.build(request(["MEMORY"]));

    expect(result.items).toHaveLength(2);
    expect(result.conflicts?.[0]?.status).toBe("UNRESOLVED");
    expect(
      result.trace.decisions.some(
        (value) => value.reason === "SEMANTIC_DUPLICATE",
      ),
    ).toBe(false);
  });
});

describe("Phase 2 context loading and security metadata", () => {
  it("carries an attached versioned plan into package and trace metadata", async () => {
    const plan = new DeterministicContextPlanner().plan({ query: "Thanks" });
    const providers = plan.enabledSources.map((source) => provider(source, []));
    const builder = new DeterministicContextBuilder(providers, oneToken);
    const plannedRequest: ContextRequest = {
      ...request(plan.enabledSources),
      query: plan.rewrittenQuery,
      contextPolicyVersion: plan.version,
      totalTokenBudget: plan.totalTokenBudget,
      sourceBudgets: plan.sourceBudgets,
      plan,
    };

    const result = await builder.build(plannedRequest);

    expect(result.plan).toEqual(plan);
    expect(result.trace.routing).toEqual(plan.routes);
    expect(result.trace.sourceLoads?.map((value) => value.sourceType)).toEqual(
      plan.enabledSources,
    );
  });

  it("normalizes explicit degraded and unavailable provider outcomes", async () => {
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", {
          status: "DEGRADED",
          candidates: [candidate("CRM", "crm-partial")],
          degradation: {
            code: "SOURCE_PARTIAL_RESULT",
            detailCode: "FIELD_PROJECTION_PARTIAL",
          },
        }),
        provider("MEMORY", {
          status: "UNAVAILABLE",
          degradation: {
            code: "SOURCE_UNAVAILABLE",
            detailCode: "DEPENDENCY_TIMEOUT",
          },
        }),
      ],
      oneToken,
    );

    const result = await builder.build(request(["CRM", "MEMORY"]));

    expect(result.trace.sourceLoads).toEqual([
      {
        sourceType: "CRM",
        status: "DEGRADED",
        candidateCount: 1,
        degradationCode: "SOURCE_PARTIAL_RESULT",
      },
      {
        sourceType: "MEMORY",
        status: "UNAVAILABLE",
        candidateCount: 0,
        degradationCode: "SOURCE_UNAVAILABLE",
      },
    ]);
    expect(result.degradations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "SOURCE_PARTIAL_RESULT",
          sourceType: "CRM",
        }),
        expect.objectContaining({
          code: "SOURCE_UNAVAILABLE",
          sourceType: "MEMORY",
        }),
      ]),
    );
  });

  it("filters tenant and permission failures before token estimation or content packaging", async () => {
    const estimator = {
      estimate: vi.fn((content: string) => {
        if (content.includes("secret")) throw new Error("secret inspected");
        return 1;
      }),
    };
    const builder = new DeterministicContextBuilder(
      [
        provider("CRM", [
          candidate("CRM", "allowed"),
          candidate("CRM", "denied", {
            content: "denied secret",
            permission: "DENIED",
          }),
          candidate("CRM", "foreign", {
            content: "foreign secret",
            workspaceId: otherWorkspaceId,
          }),
        ]),
      ],
      estimator,
    );

    const result = await builder.build(request(["CRM"]));

    expect(estimator.estimate).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain("denied secret");
    expect(JSON.stringify(result)).not.toContain("foreign secret");
    expect(result.trace.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: "denied",
          reason: "PERMISSION_DENIED",
          estimatedTokens: 0,
        }),
        expect.objectContaining({
          reference: "foreign",
          reason: "WRONG_WORKSPACE",
          estimatedTokens: 0,
        }),
      ]),
    );
  });
});
