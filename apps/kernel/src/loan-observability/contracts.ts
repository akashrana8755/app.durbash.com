export type LoanTelemetryStage =
  | "receipt"
  | "queue"
  | "context"
  | "rag"
  | "llm"
  | "tools"
  | "send"
  | "delivery"
  | "document";
export type LoanTelemetryOutcome =
  | "started"
  | "succeeded"
  | "failed"
  | "paused"
  | "suppressed"
  | "unknown"
  | "retry";
export interface LoanTelemetryCorrelation {
  workspaceId: string;
  traceId: string;
  providerMessageId?: string;
  accountId?: string;
  contactId?: string;
  leadId?: string;
  campaignId?: string;
  turnId?: string;
  jobId?: string;
  attempt?: number;
}
export interface LoanTelemetryEvent {
  correlation: LoanTelemetryCorrelation;
  stage: LoanTelemetryStage;
  outcome: LoanTelemetryOutcome;
  occurredAt: string;
  durationMs?: number;
  errorCode?: string;
}
export interface LoanProviderCallObservation {
  correlation?: LoanTelemetryCorrelation;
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
  physicalCallId: string;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  businessRound?: 1 | 2;
  repairAttempt?: number;
  attempted?: boolean;
  httpStatus?: number;
  errorCode?: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  } | null;
  estimatedCostUsd: number | null;
}
export interface LoanTelemetryWriter {
  record(event: LoanTelemetryEvent): void;
  observeProviderCall(observation: LoanProviderCallObservation): void;
  flush(): Promise<void>;
}
export interface LoanTelemetrySink extends LoanTelemetryWriter {
  run<T>(
    correlation: LoanTelemetryCorrelation,
    stage: LoanTelemetryStage,
    callback: () => Promise<T>,
  ): Promise<T>;
  withCorrelation<T>(
    correlation: LoanTelemetryCorrelation,
    callback: () => Promise<T>,
  ): Promise<T>;
}
