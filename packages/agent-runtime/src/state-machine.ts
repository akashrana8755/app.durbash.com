export const AGENT_RUN_STATUSES = [
  "CREATED",
  "PREPARING",
  "CONTEXT_READY",
  "MODEL_RUNNING",
  "TOOL_REQUESTED",
  "TOOL_RUNNING",
  "FINALIZING",
  "COMPLETED",
  "FAILED",
  "ESCALATED",
  "CANCELLED",
  "LIMIT_REACHED",
] as const;

export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];
export type TerminalAgentRunStatus =
  "COMPLETED" | "FAILED" | "ESCALATED" | "CANCELLED" | "LIMIT_REACHED";

const TRANSITIONS: Readonly<Record<AgentRunStatus, readonly AgentRunStatus[]>> =
  {
    CREATED: ["PREPARING", "FAILED", "CANCELLED"],
    PREPARING: ["CONTEXT_READY", "FAILED", "CANCELLED", "LIMIT_REACHED"],
    CONTEXT_READY: ["MODEL_RUNNING", "FAILED", "CANCELLED", "LIMIT_REACHED"],
    MODEL_RUNNING: [
      "CONTEXT_READY",
      "TOOL_REQUESTED",
      "FINALIZING",
      "FAILED",
      "ESCALATED",
      "CANCELLED",
      "LIMIT_REACHED",
    ],
    TOOL_REQUESTED: ["TOOL_RUNNING", "FAILED", "CANCELLED", "LIMIT_REACHED"],
    TOOL_RUNNING: [
      "TOOL_REQUESTED",
      "MODEL_RUNNING",
      "FAILED",
      "CANCELLED",
      "LIMIT_REACHED",
    ],
    FINALIZING: ["COMPLETED", "FAILED", "CANCELLED"],
    COMPLETED: [],
    FAILED: [],
    ESCALATED: [],
    CANCELLED: [],
    LIMIT_REACHED: [],
  };

export class InvalidAgentRunTransition extends Error {
  readonly from: AgentRunStatus;
  readonly to: AgentRunStatus;

  constructor(from: AgentRunStatus, to: AgentRunStatus) {
    super(`AgentRun cannot transition from ${from} to ${to}`);
    this.name = "InvalidAgentRunTransition";
    this.from = from;
    this.to = to;
  }
}

export function isTerminalAgentRunStatus(
  status: AgentRunStatus,
): status is TerminalAgentRunStatus {
  return TRANSITIONS[status].length === 0;
}

export function canTransitionAgentRun(
  from: AgentRunStatus,
  to: AgentRunStatus,
): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertAgentRunTransition(
  from: AgentRunStatus,
  to: AgentRunStatus,
): void {
  if (!canTransitionAgentRun(from, to)) {
    throw new InvalidAgentRunTransition(from, to);
  }
}
