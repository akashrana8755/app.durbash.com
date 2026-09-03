import { describe, expect, it } from "vitest";

import { validateScenario } from "../src/index.js";

function validScenario(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    scenario_id: "foundation.schema",
    scenario_version: 1,
    title: "Schema fixture",
    criticality: "high",
    environment: { adapter: "foundation" },
    fixtures: {},
    steps: [{ step_id: "echo", action: "echo", input: null }],
    expected: [
      {
        family: "state",
        assertion: "equals",
        subject: "/echo",
        expected: null,
      },
    ],
    forbidden: [],
  };
}

describe("scenario schema", () => {
  it("accepts a complete v1 scenario", () => {
    const result = validateScenario(validScenario());
    expect(result.valid).toBe(true);
  });

  it("rejects unknown properties at each structural level", () => {
    const top = { ...validScenario(), surprise: true };
    const nested = validScenario();
    nested["environment"] = { adapter: "foundation", surprise: true };
    const assertion = validScenario();
    assertion["expected"] = [
      {
        family: "state",
        assertion: "exists",
        subject: "/echo",
        surprise: true,
      },
    ];

    for (const input of [top, nested, assertion]) {
      const result = validateScenario(input);
      expect(result.valid).toBe(false);
      if (!result.valid)
        expect(
          result.issues.some(
            (issue) => issue.keyword === "additionalProperties",
          ),
        ).toBe(true);
    }
  });

  it("rejects wrong versions, missing operands, and duplicate step ids", () => {
    const input = validScenario();
    input["schema_version"] = "2.0";
    input["steps"] = [
      { step_id: "same", action: "echo" },
      { step_id: "same", action: "echo" },
    ];
    input["expected"] = [
      { family: "state", assertion: "equals", subject: "/same" },
    ];

    const result = validateScenario(input);
    expect(result.valid).toBe(false);
  });

  it("rejects irrelevant operands and invalid regular expressions", () => {
    const irrelevant = validScenario();
    irrelevant["expected"] = [
      {
        family: "call",
        assertion: "called",
        subject: "tool",
        count: 1,
      },
    ];
    const invalidPattern = validScenario();
    invalidPattern["expected"] = [
      {
        family: "state",
        assertion: "matches",
        subject: "/echo",
        pattern: "[",
      },
    ];

    expect(validateScenario(irrelevant).valid).toBe(false);
    expect(validateScenario(invalidPattern).valid).toBe(false);
  });

  it("validates Phase 5 dimensions, scoring, rubrics, and hard failures", () => {
    const input = validScenario();
    input["tags"] = ["phase5", "adversarial"];
    input["dimensions"] = ["security", "tools"];
    input["expected"] = [
      {
        family: "security",
        assertion: "absent",
        subject: "CROSS_TENANT_ACCESS",
        dimension: "security",
        failure_code: "CROSS_TENANT_EXPOSURE",
      },
    ];
    input["scoring_rules"] = [
      { dimension: "security", weight: 2, minimum_score: 1, required: true },
      { dimension: "tools", weight: 1 },
    ];
    input["semantic_rubrics"] = [
      {
        rubric_id: "groundedness",
        judge: "test.semantic.v1",
        dimension: "groundedness",
        criteria: "Claims cite supplied evidence.",
        threshold: 0.9,
        evidence_paths: ["/response"],
      },
    ];

    expect(validateScenario(input).valid).toBe(true);

    input["scoring_rules"] = [
      { dimension: "tools", weight: 1, required: true },
    ];
    expect(validateScenario(input).valid).toBe(false);

    input["scoring_rules"] = [
      { dimension: "security", weight: 1 },
      { dimension: "security", weight: 1 },
    ];
    expect(validateScenario(input).valid).toBe(false);
  });
});
