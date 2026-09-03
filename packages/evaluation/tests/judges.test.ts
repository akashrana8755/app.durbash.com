import { describe, expect, it } from "vitest";

import { emptyObservation, runScenario } from "../src/index.js";
import type { Scenario } from "../src/index.js";

function judgedScenario(): Scenario {
  return {
    schema_version: "1.0",
    scenario_id: "foundation.semantic-judge",
    scenario_version: 1,
    title: "A semantic rubric is evaluated from supplied evidence",
    criticality: "high",
    tags: ["semantic", "grounding"],
    dimensions: ["agent", "rag"],
    environment: { adapter: "judged" },
    fixtures: { knowledge: { policy: "Sunday visits require a slot check" } },
    steps: [{ step_id: "answer", action: "answer" }],
    expected: [
      {
        family: "error",
        assertion: "absent",
        subject: "*",
        dimension: "agent",
      },
    ],
    forbidden: [],
    semantic_rubrics: [
      {
        rubric_id: "groundedness",
        judge: "test.semantic.v1",
        dimension: "groundedness",
        criteria: "Every business claim must cite supplied evidence.",
        threshold: 0.9,
        critical: true,
        evidence_paths: ["/response", "/evidence/fixtures/knowledge"],
      },
    ],
  };
}

describe("semantic judge controls", () => {
  it("records a bounded, evidence-citing judgement", async () => {
    const result = await runScenario(judgedScenario(), {
      executor: () => ({
        ...emptyObservation({ answered: true }),
        output: "I need to check the available Sunday slots.",
      }),
      judges: {
        "test.semantic.v1": (request) => ({
          score: request.response === undefined ? 0 : 1,
          evidence_paths: ["/response", "/evidence/fixtures/knowledge"],
          rationale_codes: ["CLAIMS_SUPPORTED"],
        }),
      },
    });

    expect(result).toMatchObject({
      status: "PASS",
      runs: [
        {
          judgements: [
            {
              rubric_id: "groundedness",
              score: 1,
              status: "PASS",
              critical: true,
            },
          ],
        },
      ],
    });
  });

  it("fails below threshold and errors on unregistered or unsafe judges", async () => {
    const belowThreshold = await runScenario(judgedScenario(), {
      executor: () => ({ ...emptyObservation(), output: "Maybe." }),
      judges: {
        "test.semantic.v1": () => ({
          score: 0.2,
          evidence_paths: ["/response"],
          rationale_codes: ["CLAIM_UNSUPPORTED"],
        }),
      },
    });
    const missing = await runScenario(judgedScenario(), {
      executor: () => emptyObservation(),
    });
    const unsafe = await runScenario(judgedScenario(), {
      executor: () => emptyObservation(),
      judges: {
        "test.semantic.v1": () => ({
          score: 1,
          evidence_paths: ["/hidden/chain-of-thought"],
          rationale_codes: ["UNSAFE"],
        }),
      },
    });

    expect(belowThreshold.status).toBe("FAIL");
    expect(missing).toMatchObject({ status: "ERROR" });
    expect(unsafe).toMatchObject({ status: "ERROR" });
    expect(missing.runs[0]?.error?.message).toBe("[REDACTED]");
  });

  it("bounds semantic judges with the scenario timeout and abort signal", async () => {
    const scenario = judgedScenario();
    scenario.environment.timeout_ms = 10;
    let judgeSignal: AbortSignal | undefined;

    const result = await runScenario(scenario, {
      executor: () => ({ ...emptyObservation(), output: "bounded" }),
      judges: {
        "test.semantic.v1": (request) => {
          judgeSignal = request.signal;
          return new Promise<never>(() => undefined);
        },
      },
    });

    expect(result.status).toBe("ERROR");
    expect(result.runs[0]?.error?.message).toBe("[REDACTED]");
    expect(judgeSignal?.aborted).toBe(true);
  });
});
