import { describe, expect, it } from "vitest";

import {
  CONTEXT_CRM_FIELDS,
  DeterministicContextPlanner,
  MAX_CONTEXT_REFERENCE_RESOLUTIONS,
  MAX_REWRITTEN_CONTEXT_QUERY_CHARACTERS,
  rewriteContextQuery,
} from "../src/index.js";

describe("DeterministicContextPlanner", () => {
  const planner = new DeterministicContextPlanner();

  it("uses a bounded FAST path for acknowledgements", () => {
    const plan = planner.plan({ query: "  Thanks!  " });

    expect(plan).toMatchObject({
      version: "phase2-context-plan-v1",
      planner: "DETERMINISTIC",
      path: "FAST",
      originalQuery: "Thanks!",
      rewrittenQuery: "Thanks!",
      enabledSources: ["SYSTEM_POLICY", "AGENT_CONFIG", "CONVERSATION", "CRM"],
      totalTokenBudget: 1_600,
    });
    expect(plan.rationaleCodes).toEqual(
      expect.arrayContaining([
        "TRIVIAL_ACKNOWLEDGEMENT",
        "CRM_IDENTITY_REQUIRED",
      ]),
    );
    expect(
      plan.routes.find((route) => route.sourceType === "CRM"),
    ).toMatchObject({
      status: "ENABLED",
      reason: "FAST_PATH_IDENTITY",
      crmFields: ["display_name"],
    });
    expect(plan.sourceBudgets.MEMORY).toBe(0);
    expect(plan.sourceBudgets.KNOWLEDGE).toBe(0);
  });

  it("routes a referenced action through DEEP context with exact CRM fields", () => {
    const plan = planner.plan({
      query:
        "Update this lead's budget, preferred metro location, preferred channel, 3BHK property type, purchase timeline and opportunity stage, then check that property.",
      recentConversation: [
        { sequence: 7, content: "We shortlisted WT-102 yesterday." },
      ],
    });

    expect(plan.path).toBe("DEEP");
    expect(plan.rewrittenQuery).toContain("WT-102");
    expect(plan.enabledSources).toEqual([
      "SYSTEM_POLICY",
      "AGENT_CONFIG",
      "CONVERSATION",
      "CRM",
      "MEMORY",
      "KNOWLEDGE",
    ]);
    expect(
      plan.routes.find((route) => route.sourceType === "CRM")?.crmFields,
    ).toEqual(CONTEXT_CRM_FIELDS);
    expect(plan.rationaleCodes).toEqual(
      expect.arrayContaining([
        "ACTION_REQUESTED",
        "BUSINESS_FACT_REQUIRED",
        "AMBIGUOUS_REFERENCE",
        "REFERENCE_RESOLVED",
        "MEMORY_RETRIEVAL_REQUIRED",
        "KNOWLEDGE_RETRIEVAL_REQUIRED",
      ]),
    );
  });

  it("routes explicit property references through Memory for authorization", () => {
    const plan = planner.plan({
      query: "Can we view WT-102 this Sunday?",
    });

    expect(plan.path).toBe("DEEP");
    expect(plan.enabledSources).toContain("MEMORY");
    expect(plan.rationaleCodes).toContain("MEMORY_RETRIEVAL_REQUIRED");
  });

  it("records denied and unavailable planned sources without enabling them", () => {
    const plan = planner.plan({
      query: "What did we decide about that property's viewing policy?",
      knownReferences: [{ kind: "PROPERTY", value: "WT-102" }],
      sourceAccess: { MEMORY: "DENIED", KNOWLEDGE: "UNAVAILABLE" },
    });

    expect(plan.enabledSources).not.toContain("MEMORY");
    expect(plan.enabledSources).not.toContain("KNOWLEDGE");
    expect(
      plan.routes.find((route) => route.sourceType === "MEMORY"),
    ).toMatchObject({
      status: "PERMISSION_DENIED",
      reason: "SOURCE_PERMISSION_DENIED",
    });
    expect(
      plan.routes.find((route) => route.sourceType === "KNOWLEDGE"),
    ).toMatchObject({ status: "UNAVAILABLE", reason: "SOURCE_UNAVAILABLE" });
    expect(plan.degradations).toEqual(
      expect.arrayContaining([
        { code: "SOURCE_PERMISSION_DENIED", sourceType: "MEMORY" },
        { code: "SOURCE_UNAVAILABLE", sourceType: "KNOWLEDGE" },
      ]),
    );
  });

  it("scales plan-derived budgets deterministically to the run ceiling", () => {
    const first = planner.plan({
      query: "What is the viewing policy for WT-102?",
      maximumTokenBudget: 1_000,
    });
    const second = planner.plan({
      query: "What is the viewing policy for WT-102?",
      maximumTokenBudget: 1_000,
    });

    expect(first.sourceBudgets).toEqual(second.sourceBudgets);
    expect(first.totalTokenBudget).toBe(1_000);
    expect(
      Object.values(first.sourceBudgets).reduce((sum, value) => sum + value, 0),
    ).toBe(1_000);
    expect(first.sourceBudgets.TOOL_RESULT).toBe(0);
  });
});

describe("rewriteContextQuery", () => {
  it("resolves from one unique reference in the most recent matching message", () => {
    const result = rewriteContextQuery({
      query: "Can we view that property Sunday?",
      recentConversation: [
        { sequence: 3, content: "Old option WT-100." },
        { sequence: 9, content: "The selected option is WT-102." },
      ],
    });

    expect(result.rewrittenQuery).toBe("Can we view WT-102 Sunday?");
    expect(result.resolutions).toContainEqual({
      mention: "that property",
      status: "RESOLVED",
      reference: "WT-102",
      source: "RECENT_CONVERSATION",
    });
  });

  it("canonicalizes lowercase explicit property references", () => {
    const result = rewriteContextQuery({
      query: "Can we view wt-102 this Sunday?",
    });

    expect(result.resolutions).toContainEqual({
      mention: "WT-102",
      status: "EXPLICIT",
      reference: "WT-102",
      source: "QUERY",
    });
  });

  it.each([
    {
      title: "query tier",
      input: {
        query: "Compare WT-101 and WT-102; is that property available?",
      },
      source: "QUERY",
    },
    {
      title: "known-reference tier",
      input: {
        query: "Is that property available?",
        knownReferences: [
          { kind: "PROPERTY" as const, value: "WT-101" },
          { kind: "PROPERTY" as const, value: "WT-102" },
        ],
        recentConversation: [{ content: "Use WT-103." }],
      },
      source: "KNOWN_REFERENCE",
    },
    {
      title: "most-recent-message tier",
      input: {
        query: "Is that property available?",
        recentConversation: [
          { sequence: 4, content: "Use WT-103." },
          { sequence: 5, content: "Compare WT-101 with WT-102." },
        ],
      },
      source: "RECENT_CONVERSATION",
    },
  ])(
    "does not guess when the $title has multiple references",
    ({ input, source }) => {
      const result = rewriteContextQuery(input);

      expect(result.rewrittenQuery).toContain("that property");
      expect(result.resolutions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            mention: "that property",
            status: "AMBIGUOUS",
            source,
            candidateReferences: ["WT-101", "WT-102"],
          }),
        ]),
      );
    },
  );

  it("bounds the rewritten query and reports truncation", () => {
    const result = rewriteContextQuery({ query: `Explain ${"x".repeat(700)}` });

    expect(result.rewrittenQuery).toHaveLength(
      MAX_REWRITTEN_CONTEXT_QUERY_CHARACTERS,
    );
    expect(result.truncated).toBe(true);
  });

  it("bounds explicit-reference trace cardinality and records truncation", () => {
    const references = Array.from(
      { length: MAX_CONTEXT_REFERENCE_RESOLUTIONS + 20 },
      (_, index) => `WT-${String(index + 100)}`,
    );
    const query = `Compare ${references.join(" and ")}`;
    const result = rewriteContextQuery({ query });
    const plan = new DeterministicContextPlanner().plan({ query });

    expect(result.resolutions).toHaveLength(MAX_CONTEXT_REFERENCE_RESOLUTIONS);
    expect(result.resolutionsTruncated).toBe(true);
    expect(plan.referenceResolutions).toHaveLength(
      MAX_CONTEXT_REFERENCE_RESOLUTIONS,
    );
    expect(plan.degradations).toContainEqual({
      code: "QUERY_TRUNCATED",
      detailCode: "REFERENCE_RESOLUTION_LIMIT",
    });
  });

  it("rejects blank and unbounded original queries", () => {
    expect(() => rewriteContextQuery({ query: "  " })).toThrowError(
      expect.objectContaining({ code: "INVALID_QUERY" }),
    );
    expect(() =>
      rewriteContextQuery({ query: "x".repeat(8_193) }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_QUERY" }));
  });
});
