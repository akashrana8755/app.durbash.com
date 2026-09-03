import { agentRunId, contactId, workspaceId } from "@durbash/shared";
import { describe, expect, it } from "vitest";

import { applyContactFieldUpdates } from "./contact-field-rules.js";
import type { ContactState, CrmEvidence } from "./crm.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const RUN_ID = agentRunId("018f3d5e-7b8a-7000-8000-000000000003");
const NOW = new Date("2026-08-31T12:00:00.000Z");

const evidence: CrmEvidence = {
  type: "MESSAGE",
  id: "message:42",
  agentRunId: RUN_ID,
  toolExecutionId: null,
};

function state(): ContactState {
  return {
    contact: {
      workspaceId: WORKSPACE_ID,
      contactId: CONTACT_ID,
      displayName: "Amit",
      status: "ACTIVE",
      version: 4,
      createdAt: new Date("2026-08-01T00:00:00.000Z"),
      updatedAt: new Date("2026-08-30T00:00:00.000Z"),
    },
    fields: {
      budget_max: {
        key: "budget_max",
        value: { type: "MONEY", amount: 6_000_000, currency: "INR" },
        classification: "CONFIRMED",
        confidence: 1,
        evidence,
        version: 1,
        updatedAt: new Date("2026-08-30T00:00:00.000Z"),
      },
    },
    opportunity: null,
  };
}

describe("applyContactFieldUpdates", () => {
  it("applies an explicit typed update with provenance", () => {
    const result = applyContactFieldUpdates(
      state(),
      4,
      [
        {
          key: "budget_max",
          value: { type: "MONEY", amount: 7_000_000, currency: "INR" },
          classification: "OBSERVED",
          confidence: 1,
          evidence,
        },
      ],
      NOW,
    );

    expect(result.changed).toBe(true);
    expect(result.state.contact.version).toBe(5);
    expect(result.state.fields.budget_max?.version).toBe(2);
    expect(result.changes).toEqual([
      expect.objectContaining({
        fieldKey: "budget_max",
        previousValue: {
          type: "MONEY",
          amount: 6_000_000,
          currency: "INR",
        },
        nextValue: {
          type: "MONEY",
          amount: 7_000_000,
          currency: "INR",
        },
      }),
    ]);
  });

  it("does not bump versions for a semantically identical value", () => {
    const current = state();
    const result = applyContactFieldUpdates(
      current,
      4,
      [
        {
          key: "budget_max",
          value: { type: "MONEY", amount: 6_000_000, currency: "INR" },
          classification: "OBSERVED",
          confidence: 1,
          evidence,
        },
      ],
      NOW,
    );

    expect(result).toEqual({ state: current, changes: [], changed: false });
  });

  it("rejects inferred values for explicit-only fields", () => {
    expect(() =>
      applyContactFieldUpdates(
        state(),
        4,
        [
          {
            key: "budget_max",
            value: {
              type: "MONEY",
              amount: 7_000_000,
              currency: "INR",
            },
            classification: "INFERRED",
            confidence: 0.6,
            evidence,
          },
        ],
        NOW,
      ),
    ).toThrowError(
      expect.objectContaining({ code: "CRM_EXPLICIT_EVIDENCE_REQUIRED" }),
    );
  });

  it("rejects optimistic version conflicts", () => {
    expect(() =>
      applyContactFieldUpdates(
        state(),
        3,
        [
          {
            key: "preferred_location",
            value: { type: "TEXT", value: "Whitefield" },
            classification: "OBSERVED",
            confidence: 1,
            evidence,
          },
        ],
        NOW,
      ),
    ).toThrowError(expect.objectContaining({ code: "CRM_VERSION_CONFLICT" }));
  });

  it("rejects duplicate field keys", () => {
    const update = {
      key: "preferred_location" as const,
      value: { type: "TEXT" as const, value: "Whitefield" },
      classification: "OBSERVED" as const,
      confidence: 1,
      evidence,
    };
    expect(() =>
      applyContactFieldUpdates(state(), 4, [update, update], NOW),
    ).toThrowError(
      expect.objectContaining({ code: "CRM_DUPLICATE_FIELD_UPDATE" }),
    );
  });
});
