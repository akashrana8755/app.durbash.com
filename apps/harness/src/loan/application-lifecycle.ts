import {
  applicationStages,
  type ApplicationStage,
  type ClosureOutcome,
  type LoanApplication,
} from "./types";

export const closureOutcomes: ClosureOutcome[] = [
  "Disbursed",
  "Declined",
  "Withdrawn",
  "Not interested",
];
export const activeApplicationStages = applicationStages.filter(
  (stage) => stage !== "Disbursed" && stage !== "Closed",
);

/** Terminal stages also cover records saved before closure metadata existed. */
export function isApplicationClosed(application: LoanApplication): boolean {
  return application.stage === "Disbursed" || application.stage === "Closed";
}

export function applicationOutcome(
  application: LoanApplication,
): ClosureOutcome | "Unspecified" {
  if (application.stage === "Disbursed") return "Disbursed";
  return application.closure?.outcome ?? "Unspecified";
}

function timestamp(now: string) {
  if (!Number.isFinite(Date.parse(now))) {
    throw new Error("Enter a valid date for this application change.");
  }
  return new Date(now).toISOString();
}

function requireActiveStage(stage: ApplicationStage) {
  if (!activeApplicationStages.some((item) => item === stage)) {
    throw new Error("Choose an active application stage.");
  }
}

function requireReason(reason: string) {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error("Enter a reason for this application change.");
  if (trimmed.length > 2000)
    throw new Error("Keep the reason within 2,000 characters.");
  return trimmed;
}

export function changeApplicationStage(
  application: LoanApplication,
  stage: ApplicationStage,
  now = new Date().toISOString(),
): LoanApplication {
  if (isApplicationClosed(application)) {
    throw new Error(
      "Reopen the application with a reason before changing its stage.",
    );
  }
  requireActiveStage(stage);
  if (stage === application.stage) return application;
  return { ...application, stage, stageEnteredAt: timestamp(now) };
}

export function closeApplication(
  application: LoanApplication,
  outcome: ClosureOutcome,
  reason: string,
  now = new Date().toISOString(),
): LoanApplication {
  if (isApplicationClosed(application))
    throw new Error("This application is already closed.");
  if (!closureOutcomes.includes(outcome))
    throw new Error("Choose a closure outcome.");
  const savedReason = requireReason(reason);
  const at = timestamp(now);
  const stage = outcome === "Disbursed" ? "Disbursed" : "Closed";
  return {
    ...application,
    stage,
    stageEnteredAt: at,
    closure: {
      outcome,
      reason: savedReason,
      closedAt: at,
      previousStage: application.stage,
    },
    lifecycleHistory: [
      ...(application.lifecycleHistory ?? []),
      { type: "closed", at, reason: savedReason, outcome, stage },
    ],
  };
}

export function reopenApplication(
  application: LoanApplication,
  stage: ApplicationStage,
  reason: string,
  now = new Date().toISOString(),
): LoanApplication {
  if (!isApplicationClosed(application))
    throw new Error("This application is already active.");
  requireActiveStage(stage);
  const savedReason = requireReason(reason);
  const at = timestamp(now);
  const record = { ...application };
  delete record.closure;
  return {
    ...record,
    stage,
    stageEnteredAt: at,
    lifecycleHistory: [
      ...(application.lifecycleHistory ?? []),
      { type: "reopened", at, reason: savedReason, stage },
    ],
  };
}
