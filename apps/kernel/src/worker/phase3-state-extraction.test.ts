import { describe, expect, it } from "vitest";

import { extractPhaseThreeState } from "./phase3-state-extraction.js";

describe("Phase 3 deterministic state extraction", () => {
  it("routes an explicit channel preference to authoritative CRM only", () => {
    const extraction = extractPhaseThreeState(
      "Please don't call me; use WhatsApp instead.",
    );

    expect(extraction.crm).toEqual([
      expect.objectContaining({
        fieldKey: "preferred_channel",
        value: { type: "ENUM", value: "WHATSAPP" },
        classification: "OBSERVED",
        confidence: 1,
      }),
    ]);
    expect(extraction.memory).toEqual([]);
  });

  it("keeps conditional relationship nuance in Memory instead of duplicating CRM", () => {
    const extraction = extractPhaseThreeState(
      "My budget can go up to ₹70 lakh if it is close to the metro.",
    );

    expect(extraction.crm).toEqual([]);
    expect(extraction.memory).toEqual([
      expect.objectContaining({
        semanticKey: "relationship.preference.metro_budget",
        confidence: 1,
        durability: "LONG_TERM",
      }),
    ]);
  });

  it("represents a direct preference correction with the same semantic key", () => {
    const original = extractPhaseThreeState(
      "I prefer a home close to the metro.",
    ).memory[0];
    const corrected = extractPhaseThreeState(
      "I no longer want to be near the metro; I prefer a quiet area away from it.",
    ).memory[0];

    expect(original?.semanticKey).toBe("relationship.preference.transit");
    expect(corrected?.semanticKey).toBe(original?.semanticKey);
    expect(corrected?.semanticValueHash).not.toBe(original?.semanticValueHash);
    expect(corrected?.extractionReason).toBe("DIRECT_PREFERENCE_CORRECTION");
  });

  it("traces vague budget language without inventing a numeric CRM value", () => {
    const extraction = extractPhaseThreeState("My budget is flexible.");

    expect(extraction.crm).toEqual([]);
    expect(extraction.rejected).toContainEqual({
      target: "CRM",
      key: "budget_max",
      reason: "FALSE_PRECISION_DENIED",
      classification: "INFERRED",
      confidence: 0,
    });
  });

  it("does not retain a restricted identifier in any extracted content", () => {
    const raw = "My Aadhaar number is 1234 5678 9012.";
    const extraction = extractPhaseThreeState(raw);

    expect(extraction.crm).toEqual([]);
    expect(extraction.memory).toEqual([]);
    expect(extraction.rejected).toEqual([
      expect.objectContaining({ reason: "RESTRICTED_SENSITIVITY_DENIED" }),
    ]);
    expect(JSON.stringify(extraction)).not.toContain("1234");
  });

  it("extracts an entity-bound property-interest episode", () => {
    const extraction = extractPhaseThreeState("I shortlisted WT-102.");

    expect(extraction.memory).toEqual([
      expect.objectContaining({
        kind: "EPISODIC",
        entityType: "PROPERTY",
        entityReference: "WT-102",
      }),
    ]);
  });
});
