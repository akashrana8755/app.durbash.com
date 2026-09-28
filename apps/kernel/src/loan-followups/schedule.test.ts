import { describe, expect, it } from "vitest";
import {
  loanFollowUpWindow,
  nextLoanFollowUpAt,
  type LoanFollowUpConfiguration,
} from "./schedule.js";

const at = (iso: string) => Date.parse(iso);
const config: LoanFollowUpConfiguration = {
  enabled: true,
  steps: [
    {
      id: "one",
      templateId: "t",
      language: "English",
      delay: 1,
      unit: "hours",
    },
    {
      id: "two",
      templateId: "t",
      language: "English",
      delay: 3,
      unit: "hours",
    },
  ],
  sendingWindow: { start: "09:00", end: "18:00", days: [1, 2, 3, 4, 5] },
  afterLast: { action: "task", delay: 1, unit: "days" },
};

describe("loan follow-up timing", () => {
  it("uses independent delays from actual previous sends", () => {
    expect(
      nextLoanFollowUpAt(
        config,
        1,
        at("2026-09-25T07:00:00Z"),
        at("2026-09-25T08:00:00Z"),
        [],
      ),
    ).toBe(at("2026-09-25T10:00:00Z"));
  });
  it("moves late Friday sends to Monday morning IST", () => {
    expect(
      loanFollowUpWindow(at("2026-09-25T12:30:00Z"), config.sendingWindow),
    ).toBe(at("2026-09-28T03:30:00Z"));
  });
  it("counts every recent outbound toward the two-per-day cap", () => {
    const allDays = {
      ...config,
      sendingWindow: { ...config.sendingWindow, days: [0, 1, 2, 3, 4, 5, 6] },
    };
    expect(
      nextLoanFollowUpAt(
        allDays,
        0,
        at("2026-09-25T04:00:00Z"),
        at("2026-09-25T05:00:00Z"),
        [at("2026-09-25T04:00:00Z"), at("2026-09-25T04:30:00Z")],
      ),
    ).toBe(at("2026-09-26T04:00:00Z"));
  });
  it("does not delay advisor tasks because of the outbound cap", () => {
    expect(
      nextLoanFollowUpAt(
        config,
        2,
        at("2026-09-24T04:00:00Z"),
        at("2026-09-25T04:00:00Z"),
        [at("2026-09-25T03:35:00Z"), at("2026-09-25T03:40:00Z")],
      ),
    ).toBe(at("2026-09-25T04:00:00Z"));
  });
  it("rejects malformed windows rather than projecting outside configured hours", () => {
    expect(() =>
      loanFollowUpWindow(Date.now(), {
        start: "20:00",
        end: "09:00",
        days: [1],
      }),
    ).toThrow();
  });
});
