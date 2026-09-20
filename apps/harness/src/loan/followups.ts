import type { MessageTemplate, StageFollowUp } from "./types";

export const DEFAULT_CONTACT_MESSAGE_LIMIT = 2;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const IST_OFFSET = 5.5 * HOUR;
const MAX_DELAY = 30 * DAY;

export interface FollowUpPreviewContext {
  startedAt: string;
  contactConsent?: "Opted in" | "Opted out" | "Unknown";
  lastInboundAt?: string;
  humanTakeover?: boolean;
  stageChanged?: boolean;
  actionCompleted?: boolean;
  applicationClosed?: boolean;
  sentAtByStep?: Record<string, string>;
  otherOutboundAt?: string[];
}

export interface FollowUpPreviewItem {
  id: string;
  kind: "message" | "task" | "stop";
  at: string;
  templateId?: string;
  language?: string;
  delayLabel: string;
  status: "planned" | "sent";
  note?: string;
}

export interface FollowUpPreviewPlan {
  items: FollowUpPreviewItem[];
  status: "planned" | "paused" | "cancelled" | "blocked" | "disabled";
  reason?: string;
}

const minutes = (time: string): number => {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  const [hours = NaN, mins = NaN] = time.split(":").map(Number);
  return hours * 60 + mins;
};

const delayMs = (delay: number, unit: "hours" | "days") =>
  delay * (unit === "days" ? DAY : HOUR);

const validDelay = (
  delay: number,
  unit: "hours" | "days",
  allowZero: boolean,
) =>
  Number.isFinite(delay) &&
  (unit === "hours" || unit === "days") &&
  (allowZero ? delay >= 0 : delay > 0) &&
  delayMs(delay, unit) <= MAX_DELAY;

const labelDelay = (delay: number, unit: "hours" | "days") =>
  delay === 0
    ? "On stage entry"
    : `Wait ${delay} ${delay === 1 ? unit.slice(0, -1) : unit}`;

export function validateFollowUp(
  config: StageFollowUp,
  templates: MessageTemplate[],
): string[] {
  const errors: string[] = [];
  if (config.enabled && config.steps.length === 0) {
    errors.push("Add at least one message before enabling follow-ups.");
  }
  if (config.steps.length > 5) {
    errors.push("A stage can contain up to five follow-up messages.");
  }
  const ids = new Set<string>();
  config.steps.forEach((step, index) => {
    const label = `Message ${index + 1}`;
    if (!step.id.trim() || ids.has(step.id)) {
      errors.push(`${label} needs a unique message ID.`);
    }
    ids.add(step.id);
    if (!validDelay(step.delay, step.unit, index === 0)) {
      errors.push(
        `${label}: enter a ${index === 0 ? "non-negative" : "positive"} delay of no more than 30 days.`,
      );
    }
    if (config.enabled) {
      const template = templates.find((item) => item.id === step.templateId);
      if (!template || template.status !== "Approved") {
        errors.push(`${label}: select an approved WhatsApp template.`);
      } else if (template.language !== step.language) {
        errors.push(`${label}: the language must match the selected template.`);
      }
    }
  });

  const start = minutes(config.sendingWindow.start);
  const end = minutes(config.sendingWindow.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    errors.push("Sending hours must have a valid start before the end (IST).");
  }
  if (
    config.sendingWindow.days.length === 0 ||
    config.sendingWindow.days.some(
      (day) => !Number.isInteger(day) || day < 0 || day > 6,
    )
  ) {
    errors.push("Choose at least one valid sending day.");
  }
  if (
    config.afterLast.action !== "task" &&
    config.afterLast.action !== "stop"
  ) {
    errors.push("Choose an action after the final message.");
  }
  if (!validDelay(config.afterLast.delay, config.afterLast.unit, false)) {
    errors.push(
      "The final action needs a positive wait of no more than 30 days.",
    );
  }
  return errors;
}

/** Moves a projection forward only. IST is UTC+05:30 and has no DST. */
function withinSendingWindow(
  at: number,
  window: StageFollowUp["sendingWindow"],
) {
  const start = minutes(window.start);
  const end = minutes(window.end);
  const local = new Date(at + IST_OFFSET);
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = midnight + offset * DAY;
    if (!window.days.includes(new Date(day).getUTCDay())) continue;
    const opens = day + start * 60 * 1000 - IST_OFFSET;
    const closes = day + end * 60 * 1000 - IST_OFFSET;
    if (at < closes) return Math.max(at, opens);
  }
  // Validation guarantees at least one allowed day in a seven-day week.
  return at;
}

function applyContactLimit(
  at: number,
  outbound: number[],
  window: StageFollowUp["sendingWindow"],
) {
  let due = withinSendingWindow(at, window);
  for (;;) {
    const recent = outbound
      .filter((sent) => sent > due - DAY && sent <= due)
      .sort((a, b) => a - b);
    if (recent.length < DEFAULT_CONTACT_MESSAGE_LIMIT) return due;
    due = withinSendingWindow(recent[0]! + DAY, window);
  }
}

/** Local schedule preview only; this function never sends or schedules work. */
export function planFollowUps(
  config: StageFollowUp,
  templates: MessageTemplate[],
  context: FollowUpPreviewContext,
): FollowUpPreviewPlan {
  const sentItems: FollowUpPreviewItem[] = config.steps.flatMap((step) => {
    const at = context.sentAtByStep?.[step.id];
    return at && Number.isFinite(Date.parse(at))
      ? [
          {
            id: step.id,
            kind: "message" as const,
            at: new Date(at).toISOString(),
            templateId: step.templateId,
            language: step.language,
            delayLabel: labelDelay(step.delay, step.unit),
            status: "sent" as const,
            note: "Recorded successful send",
          },
        ]
      : [];
  });
  const halted = (
    status: Exclude<FollowUpPreviewPlan["status"], "planned">,
    reason: string,
  ): FollowUpPreviewPlan => ({ status, reason, items: sentItems });

  if (context.applicationClosed) {
    return halted(
      "cancelled",
      "The application is closed. Pending messages and final actions are cancelled.",
    );
  }
  if (context.contactConsent === "Opted out") {
    return halted(
      "cancelled",
      "The customer opted out. Pending messages are cancelled.",
    );
  }
  if (context.stageChanged) {
    return halted("cancelled", "The application moved to another stage.");
  }
  if (context.actionCompleted) {
    return halted("cancelled", "The required action is complete.");
  }
  if (!config.enabled)
    return halted("disabled", "Follow-ups are disabled for this stage.");
  if (context.contactConsent !== "Opted in") {
    return halted(
      "blocked",
      "Customer opt-in is required before sending follow-ups.",
    );
  }
  if (context.humanTakeover) {
    return halted("paused", "An advisor has taken over the conversation.");
  }
  const started = Date.parse(context.startedAt);
  if (!Number.isFinite(started)) {
    return halted("blocked", "A valid stage-entry time is required.");
  }
  if (context.lastInboundAt) {
    const inbound = Date.parse(context.lastInboundAt);
    if (!Number.isFinite(inbound)) {
      return halted("blocked", "The customer's reply time is invalid.");
    }
    if (inbound >= started) {
      return halted(
        "paused",
        "The customer replied. Pending follow-ups are paused.",
      );
    }
  }
  const errors = validateFollowUp(config, templates);
  if (errors.length) return halted("blocked", errors.join(" "));
  const externalOutbound = (context.otherOutboundAt ?? []).map((at) =>
    Date.parse(at),
  );
  if (externalOutbound.some((at) => !Number.isFinite(at))) {
    return halted("blocked", "A contact message timestamp is invalid.");
  }

  let missingSend = false;
  let lastRecordedAt = started;
  for (const step of config.steps) {
    const recorded = context.sentAtByStep?.[step.id];
    if (recorded === undefined) {
      missingSend = true;
      continue;
    }
    const at = Date.parse(recorded);
    if (!Number.isFinite(at) || at < lastRecordedAt || missingSend) {
      return halted(
        "blocked",
        "Recorded sends must have valid timestamps in sequence order after stage entry.",
      );
    }
    lastRecordedAt = at;
  }

  let previous = started;
  const outbound = [...externalOutbound];
  const items: FollowUpPreviewItem[] = [];
  for (const step of config.steps) {
    const recorded = context.sentAtByStep?.[step.id];
    const rawDue = previous + delayMs(step.delay, step.unit);
    const due = recorded
      ? Date.parse(recorded)
      : applyContactLimit(rawDue, outbound, config.sendingWindow);
    const note = recorded
      ? "Recorded successful send"
      : due > rawDue
        ? "Adjusted for IST sending hours or the contact message limit"
        : undefined;
    items.push({
      id: step.id,
      kind: "message",
      at: new Date(due).toISOString(),
      templateId: step.templateId,
      language: step.language,
      delayLabel: labelDelay(step.delay, step.unit),
      status: recorded ? "sent" : "planned",
      ...(note ? { note } : {}),
    });
    outbound.push(due);
    previous = due;
  }
  const after = config.afterLast;
  const actionAt = withinSendingWindow(
    previous + delayMs(after.delay, after.unit),
    config.sendingWindow,
  );
  items.push({
    id: "after-last",
    kind: after.action,
    at: new Date(actionAt).toISOString(),
    delayLabel: labelDelay(after.delay, after.unit),
    status: "planned",
    note:
      after.action === "task"
        ? "Create an advisor task if there is still no reply"
        : "End the sequence if there is still no reply",
  });
  return { items, status: "planned" };
}
