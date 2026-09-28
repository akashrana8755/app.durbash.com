import { describe, expect, it } from "vitest";
import {
  compareTaskDue,
  readDailyWorkView,
  readTaskDueFilter,
  taskDueGroup,
  taskDueLabel,
} from "./daily-work-model";
import type { WorkTask } from "./types";

const now = Date.parse("2026-09-27T20:00:00Z"); // September 28, 01:30 IST.
const task = (due: string, id = due): WorkTask => ({
  id,
  due,
  contactId: "contact",
  applicationId: "lead",
  kind: "Follow-up",
  title: "Follow up",
  completed: false,
});

describe("daily work deadlines", () => {
  it("treats date-only India deadlines as due throughout the day and timestamps as exact deadlines", () => {
    expect(taskDueGroup(task("2026-09-28"), now)).toBe("today");
    expect(taskDueGroup(task("2026-09-28T01:00:00"), now)).toBe("overdue");
    expect(taskDueGroup(task("2026-09-28T01:30:00+05:30"), now)).toBe("today");
    expect(taskDueGroup(task("2026-09-27"), now)).toBe("overdue");
    expect(taskDueGroup(task("2026-09-29"), now)).toBe("upcoming");
    expect(taskDueGroup(task("2026-09-27T22:00:00Z"), now)).toBe("today");
  });

  it("keeps invalid dates visible in a separate group and sorts them last", () => {
    expect(taskDueGroup(task("2026-02-30"), now)).toBe("undated");
    expect(taskDueGroup(task("not a date"), now)).toBe("undated");
    expect(
      [
        task("invalid", "invalid"),
        task("2026-09-28T02:00:00", "later"),
        task("2026-09-27T20:00:00Z", "earlier"),
      ]
        .sort(compareTaskDue)
        .map(({ id }) => id),
    ).toEqual(["earlier", "later", "invalid"]);
    expect(taskDueLabel("2026-02-30")).toBe("No valid due date");
  });

  it("formats no-offset timestamps in India time, regardless of browser timezone", () => {
    expect(taskDueLabel("2026-09-28T01:00:00")).toContain("1:00");
    expect(taskDueLabel("2026-09-28T01:00:00")).toContain("28");
    expect(taskDueLabel("2026-09-28")).toContain("28");
    expect(taskDueLabel("2026-09-28")).toContain("IST");
  });

  it("accepts deep links and safely defaults unknown filters", () => {
    expect(readDailyWorkView("documents")).toBe("documents");
    expect(readDailyWorkView("unknown")).toBe("replies");
    expect(readTaskDueFilter("overdue")).toBe("overdue");
    expect(readTaskDueFilter(null)).toBe("all");
  });
});
