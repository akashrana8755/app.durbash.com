export type LoanObservabilityPeriod = "today" | "7d" | "30d";
export type LoanActivityStatus =
  | "queued"
  | "processing"
  | "sent"
  | "completed"
  | "paused"
  | "suppressed"
  | "failed"
  | "unknown";
export interface LoanActivityItem {
  inboxId: string;
  traceId: string;
  accountId: string;
  providerMessageId: string;
  contactId: string | null;
  leadId: string | null;
  campaignId: string | null;
  turnId: string | null;
  receivedAt: string;
  completedAt: string | null;
  attempts: number;
  status: LoanActivityStatus;
  reason: string | null;
  measured: boolean;
}
export interface LoanActivityQuery {
  period?: LoanObservabilityPeriod;
  channel?: "all" | "whap" | "whatsapp-cloud";
  after?: string;
  limit?: number;
  status?: LoanActivityStatus;
  campaignId?: string;
  contactId?: string;
}
export interface LoanActivityPage {
  items: LoanActivityItem[];
  nextCursor: string | null;
}
export interface LoanActivityEvent {
  id: string;
  stage:
    | "receipt"
    | "queue"
    | "context"
    | "rag"
    | "llm"
    | "tools"
    | "send"
    | "delivery"
    | "document";
  outcome:
    | "started"
    | "succeeded"
    | "failed"
    | "paused"
    | "suppressed"
    | "unknown"
    | "retry";
  occurredAt: string;
  durationMs: number | null;
  errorCode: string | null;
  attempt: number | null;
  turnId: string | null;
  jobId: string | null;
}
export interface LoanActivityCall {
  physicalCallId: string;
  purpose:
    | "reply"
    | "continuation"
    | "repair"
    | "document-classification"
    | "document-extraction"
    | "document-structure";
  model: string;
  provider: string;
  status: "succeeded" | "failed" | "unknown" | "throttled";
  attempted: boolean;
  businessRound: number | null;
  repairAttempt: number | null;
  httpStatus: number | null;
  errorCode: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  } | null;
  estimatedCostUsd: number | null;
}
export interface LoanActivityDetail {
  activity: LoanActivityItem;
  events: LoanActivityEvent[];
  calls: LoanActivityCall[];
  truncated: boolean;
  historical: {
    admittedAt: string | null;
    contextBuiltAt: string | null;
    toolsCompletedAt: string | null;
    sendStartedAt: string | null;
    sentAt: string | null;
    deliveryStatus: string | null;
    deliveryAt: string | null;
  };
}
export interface LoanObservabilitySummary {
  period: LoanObservabilityPeriod;
  from: string;
  to: string;
  timeZone: "Asia/Kolkata";
  messages: number;
  measuredMessages: number;
  calls: {
    attempted: number;
    notAttempted: number;
    succeeded: number;
    failed: number;
    unknown: number;
    throttled: number;
    repairs: number;
    continuations: number;
    documents: number;
  };
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    knownCalls: number;
    unknownCalls: number;
  };
  latency: { medianMs: number | null; p95Ms: number | null };
  replyLatency: {
    medianMs: number | null;
    p95Ms: number | null;
    measuredReplies: number;
  };
  outcomes: Record<LoanActivityStatus, number>;
  /** Sent / (sent + failed + unknown), percent; pauses/suppression/inflight excluded. */
  replySuccessRate: number | null;
  retryEvents: number;
  estimatedCostUsd: number | null;
  costKnownCalls: number;
  costUnknownCalls: number;
}
