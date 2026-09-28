import type { LoanWorkspaceData } from "@durbash/contracts";

export type LoanFollowUpConfiguration = NonNullable<
  NonNullable<LoanWorkspaceData["funnels"][number]["followUps"]>["New enquiry"]
>;
export const LOAN_CONTACT_DAILY_LIMIT = 2;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const IST = 5.5 * HOUR;

export function loanFollowUpDelay(
  delay: number,
  unit: "hours" | "days",
): number {
  return delay * (unit === "hours" ? HOUR : DAY);
}

/** IST has no daylight-saving transitions. Always move forward into an allowed window. */
export function loanFollowUpWindow(
  at: number,
  window: LoanFollowUpConfiguration["sendingWindow"],
): number {
  const minutes = (value: string) => {
    const [hour, minute] = value.split(":").map(Number);
    return hour! * 60 + minute!;
  };
  if (
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(window.start) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(window.end) ||
    minutes(window.start) >= minutes(window.end) ||
    !window.days.length ||
    window.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  )
    throw new Error("Invalid follow-up sending window");
  const local = new Date(at + IST);
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  for (let offset = 0; offset <= 7; offset++) {
    const day = midnight + offset * DAY;
    if (!window.days.includes(new Date(day).getUTCDay())) continue;
    const opens = day + minutes(window.start) * 60_000 - IST;
    const closes = day + minutes(window.end) * 60_000 - IST;
    if (at < closes) return Math.max(at, opens);
  }
  throw new Error("Invalid follow-up sending window");
}

/** Every delay is measured from the previous actual successful send, not its planned time. */
export function nextLoanFollowUpAt(
  config: LoanFollowUpConfiguration,
  step: number,
  previousAt: number,
  now: number,
  recentOutboundAt: readonly number[],
): number {
  const item = config.steps[step] ?? config.afterLast;
  let due = loanFollowUpWindow(
    Math.max(now, previousAt + loanFollowUpDelay(item.delay, item.unit)),
    config.sendingWindow,
  );
  if (step >= config.steps.length) return due;
  for (;;) {
    const recent = recentOutboundAt
      .filter((sent) => sent > due - DAY && sent <= due)
      .sort((a, b) => a - b);
    if (recent.length < LOAN_CONTACT_DAILY_LIMIT) return due;
    due = loanFollowUpWindow(recent[0]! + DAY, config.sendingWindow);
  }
}
