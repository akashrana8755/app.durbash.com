import { describe, expect, it } from "vitest";
import {
  applicationOutcome,
  changeApplicationStage,
  closeApplication,
  isApplicationClosed,
  reopenApplication,
} from "./application-lifecycle";
import type { ClosureOutcome, LoanApplication } from "./types";

const entered = "2026-09-01T05:00:00.000Z";
const closedAt = "2026-09-14T05:00:00.000Z";
const reopenedAt = "2026-09-16T05:00:00.000Z";
const application = (): LoanApplication => ({
  id: "application-a",
  contactId: "customer-a",
  product: "Home loan",
  stage: "Approved",
  stageEnteredAt: entered,
  amount: 3000000,
  lender: "Selected lender",
  documents: [{ name: "Income evidence", received: true }],
  details: {
    purpose: "First home",
    monthlyIncome: 80000,
    notes: "Follow up with lender",
  },
});

describe("loan application lifecycle", () => {
  it("keeps approved applications active and recognises legacy terminal records", () => {
    expect(isApplicationClosed(application())).toBe(false);
    expect(isApplicationClosed({ ...application(), stage: "Disbursed" })).toBe(
      true,
    );
    expect(applicationOutcome({ ...application(), stage: "Disbursed" })).toBe(
      "Disbursed",
    );
    expect(isApplicationClosed({ ...application(), stage: "Closed" })).toBe(
      true,
    );
    expect(applicationOutcome({ ...application(), stage: "Closed" })).toBe(
      "Unspecified",
    );
  });

  it.each<ClosureOutcome>([
    "Disbursed",
    "Declined",
    "Withdrawn",
    "Not interested",
  ])(
    "records %s closure without modifying the original application",
    (outcome) => {
      const original = application();
      const snapshot = structuredClone(original);
      const closed = closeApplication(
        original,
        outcome,
        "  Outcome confirmed with customer.  ",
        closedAt,
      );
      expect(closed).toMatchObject({
        ...original,
        stage: outcome === "Disbursed" ? "Disbursed" : "Closed",
        stageEnteredAt: closedAt,
        closure: {
          outcome,
          reason: "Outcome confirmed with customer.",
          closedAt,
          previousStage: "Approved",
        },
        lifecycleHistory: [
          {
            type: "closed",
            outcome,
            reason: "Outcome confirmed with customer.",
            at: closedAt,
          },
        ],
      });
      expect(original).toEqual(snapshot);
      expect(applicationOutcome(closed)).toBe(outcome);
    },
  );

  it("reopens with a fresh stage clock while retaining prior closure history and application details", () => {
    const closed = closeApplication(
      application(),
      "Withdrawn",
      "Customer postponed purchase",
      closedAt,
    );
    const reopened = reopenApplication(
      closed,
      "Documents pending",
      "Customer is ready to proceed",
      reopenedAt,
    );
    expect(reopened.closure).toBeUndefined();
    expect(isApplicationClosed(reopened)).toBe(false);
    expect(reopened.stageEnteredAt).toBe(reopenedAt);
    expect(reopened.details).toEqual(application().details);
    expect(reopened.documents).toEqual(application().documents);
    expect(reopened.lifecycleHistory).toEqual([
      closed.lifecycleHistory![0],
      {
        type: "reopened",
        at: reopenedAt,
        stage: "Documents pending",
        reason: "Customer is ready to proceed",
      },
    ]);
    expect(closed.closure?.reason).toBe("Customer postponed purchase");
  });

  it("does not silently close or reopen through a stage change and preserves an unchanged stage clock", () => {
    const original = application();
    expect(changeApplicationStage(original, "Approved", reopenedAt)).toBe(
      original,
    );
    expect(
      changeApplicationStage(original, "Under review", reopenedAt)
        .stageEnteredAt,
    ).toBe(reopenedAt);
    expect(() => changeApplicationStage(original, "Closed", closedAt)).toThrow(
      "active application stage",
    );
    const closed = closeApplication(
      original,
      "Declined",
      "Lender declined application",
      closedAt,
    );
    expect(() =>
      changeApplicationStage(closed, "Approved", reopenedAt),
    ).toThrow("Reopen");
    expect(() =>
      closeApplication(closed, "Declined", "Second closure", closedAt),
    ).toThrow("already closed");
    expect(() =>
      reopenApplication(original, "Approved", "Already active", reopenedAt),
    ).toThrow("already active");
  });

  it("requires closure outcomes, reasons, valid dates and an active reopening stage", () => {
    const original = application();
    expect(() =>
      closeApplication(
        original,
        "Unknown" as ClosureOutcome,
        "Reason",
        closedAt,
      ),
    ).toThrow("outcome");
    expect(() =>
      closeApplication(original, "Declined", " \n ", closedAt),
    ).toThrow("reason");
    expect(() =>
      closeApplication(original, "Declined", "Reason", "invalid"),
    ).toThrow("valid date");
    const closed = closeApplication(
      original,
      "Withdrawn",
      "Customer withdrew",
      closedAt,
    );
    expect(() =>
      reopenApplication(closed, "Approved", " ", reopenedAt),
    ).toThrow("reason");
    expect(() =>
      reopenApplication(closed, "Disbursed", "Reason", reopenedAt),
    ).toThrow("active application stage");
    expect(() =>
      reopenApplication(closed, "New enquiry", "Reason", "invalid"),
    ).toThrow("valid date");
  });
});
