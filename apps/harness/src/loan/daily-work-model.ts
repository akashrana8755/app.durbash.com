import { taskDueTimestamp } from "./dashboard-model";
import type { WorkTask } from "./types";

export const dailyWorkViews = [
  "replies",
  "advisor",
  "tasks",
  "documents",
] as const;
export type DailyWorkView = (typeof dailyWorkViews)[number];
export const taskDueFilters = [
  "all",
  "overdue",
  "today",
  "upcoming",
  "undated",
] as const;
export type TaskDueFilter = (typeof taskDueFilters)[number];

export function readDailyWorkView(value: string | null): DailyWorkView {
  return dailyWorkViews.find((view) => view === value) ?? "replies";
}

export function readTaskDueFilter(value: string | null): TaskDueFilter {
  return taskDueFilters.find((filter) => filter === value) ?? "all";
}

/** Keep exact deadlines and date-only India deadlines consistent with Dashboard. */
export function taskDueGroup(
  task: WorkTask,
  now: number,
): Exclude<TaskDueFilter, "all"> {
  const due = taskDueTimestamp(task.due);
  if (!Number.isFinite(due)) return "undated";
  const indiaDay = (time: number) =>
    Math.floor((time + 19_800_000) / 86_400_000);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(task.due.trim());
  if (dateOnly ? indiaDay(due) < indiaDay(now) : due < now) return "overdue";
  return indiaDay(due) === indiaDay(now) ? "today" : "upcoming";
}

export function taskDueLabel(due: string): string {
  const timestamp = taskDueTimestamp(due);
  if (!Number.isFinite(timestamp)) return "No valid due date";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(due.trim());
  return `${new Date(timestamp).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(!dateOnly
      ? { hour: "numeric" as const, minute: "2-digit" as const }
      : {}),
    timeZone: "Asia/Kolkata",
  })} IST`;
}

export function compareTaskDue(left: WorkTask, right: WorkTask): number {
  const first = taskDueTimestamp(left.due);
  const second = taskDueTimestamp(right.due);
  const firstValid = Number.isFinite(first);
  const secondValid = Number.isFinite(second);
  if (firstValid !== secondValid) return firstValid ? -1 : 1;
  return (
    (firstValid && first !== second ? first - second : 0) ||
    left.id.localeCompare(right.id, "en")
  );
}
