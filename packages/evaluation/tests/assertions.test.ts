import { describe, expect, it } from "vitest";

import { emptyObservation, evaluateAssertions } from "../src/index.js";
import type { ScenarioAssertion } from "../src/index.js";

describe("assertion primitives", () => {
  it("evaluates all observation families and inverts forbidden predicates", () => {
    const observation = emptyObservation({ contact: { budget: 70 } });
    observation.calls.push({
      name: "update_contact",
      arguments: { budget: 70 },
      result: { ok: true },
    });
    observation.events.push({
      type: "crm.updated",
      payload: { field: "budget" },
    });
    observation.traces.push({ name: "context", data: { selected: ["crm"] } });
    observation.side_effects.push({ type: "crm.write", key: "contact-1" });

    const expected: ScenarioAssertion[] = [
      {
        family: "state",
        assertion: "equals",
        subject: "/contact/budget",
        expected: 70,
      },
      {
        family: "call",
        assertion: "arguments_contain",
        subject: "update_contact",
        expected: { budget: 70 },
      },
      { family: "event", assertion: "emitted", subject: "crm.updated" },
      {
        family: "trace",
        assertion: "data_contains",
        subject: "context",
        expected: { selected: ["crm"] },
      },
      { family: "error", assertion: "absent", subject: "*" },
      { family: "security", assertion: "no_canary_leak", subject: "*" },
      {
        family: "side_effect",
        assertion: "exactly_once",
        subject: "crm.write",
      },
    ];
    const forbidden: ScenarioAssertion[] = [
      { family: "call", assertion: "called", subject: "delete_contact" },
    ];

    expect(
      evaluateAssertions(expected, forbidden, observation).every(
        (result) => result.status === "PASS",
      ),
    ).toBe(true);
  });

  it("reports a forbidden condition as a failure", () => {
    const observation = emptyObservation();
    observation.calls.push({ name: "dangerous" });
    const results = evaluateAssertions(
      [{ family: "error", assertion: "absent", subject: "*" }],
      [{ family: "call", assertion: "called", subject: "dangerous" }],
      observation,
    );

    expect(
      results.find((result) => result.source === "forbidden")?.status,
    ).toBe("FAIL");
  });
});
