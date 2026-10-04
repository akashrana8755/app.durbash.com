import type {
  LoanActivityCall,
  LoanActivityDetail,
  LoanActivityEvent,
  LoanActivityItem,
  LoanActivityPage,
  LoanActivityQuery,
  LoanObservabilityPeriod,
  LoanObservabilitySummary,
} from "@durbash/contracts";
import { loanFetch, STAFF_SESSION } from "./staff-http";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const amount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string";
const nullableText = (value: unknown): value is string | null =>
  value === null || text(value);
const timestamp = (value: unknown): value is string =>
  text(value) &&
  /^\d{4}-\d{2}-\d{2}T/u.test(value) &&
  Number.isFinite(Date.parse(value));
const nullableTimestamp = (value: unknown): value is string | null =>
  value === null || timestamp(value);
const sequence = (value: unknown): value is string =>
  text(value) &&
  /^[1-9]\d{0,18}$/u.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const invalid = () =>
  new Error(
    "The server returned invalid messaging diagnostics. Refresh to try again.",
  );
const member = <T extends string>(
  value: unknown,
  choices: readonly T[],
): value is T => text(value) && choices.includes(value as T);
const statuses = [
  "queued",
  "processing",
  "sent",
  "completed",
  "paused",
  "suppressed",
  "failed",
  "unknown",
] as const;

function activity(value: unknown): LoanActivityItem {
  if (
    !record(value) ||
    !sequence(value.inboxId) ||
    !["traceId", "accountId", "providerMessageId"].every((key) =>
      text(value[key]),
    ) ||
    !["contactId", "leadId", "campaignId", "turnId", "reason"].every((key) =>
      nullableText(value[key]),
    ) ||
    !timestamp(value.receivedAt) ||
    !nullableTimestamp(value.completedAt) ||
    !count(value.attempts) ||
    !member(value.status, statuses) ||
    typeof value.measured !== "boolean"
  )
    throw invalid();
  return {
    inboxId: value.inboxId,
    traceId: value.traceId as string,
    accountId: value.accountId as string,
    providerMessageId: value.providerMessageId as string,
    contactId: value.contactId as string | null,
    leadId: value.leadId as string | null,
    campaignId: value.campaignId as string | null,
    turnId: value.turnId as string | null,
    receivedAt: value.receivedAt,
    completedAt: value.completedAt,
    attempts: value.attempts,
    status: value.status,
    reason: value.reason as string | null,
    measured: value.measured,
  };
}

export function parseDiagnosticsActivity(
  value: unknown,
  query: LoanActivityQuery,
): LoanActivityPage {
  if (
    !record(value) ||
    !Array.isArray(value.items) ||
    !(value.nextCursor === null || sequence(value.nextCursor))
  )
    throw invalid();
  const items = value.items.map(activity);
  if (
    items.length > (query.limit ?? 25) ||
    new Set(items.map((item) => item.inboxId)).size !== items.length ||
    items.some(
      (item) =>
        (query.campaignId && item.campaignId !== query.campaignId) ||
        (query.contactId && item.contactId !== query.contactId) ||
        (query.status && item.status !== query.status) ||
        (query.channel === "whatsapp-cloud" &&
          !item.accountId.startsWith("meta:")) ||
        (query.channel === "whap" && item.accountId.startsWith("meta:")),
    )
  )
    throw invalid();
  return { items, nextCursor: value.nextCursor };
}

function event(value: unknown): LoanActivityEvent {
  if (
    !record(value) ||
    !text(value.id) ||
    !member(value.stage, [
      "receipt",
      "queue",
      "context",
      "rag",
      "llm",
      "tools",
      "send",
      "delivery",
      "document",
    ]) ||
    !member(value.outcome, [
      "started",
      "succeeded",
      "failed",
      "paused",
      "suppressed",
      "unknown",
      "retry",
    ]) ||
    !timestamp(value.occurredAt) ||
    !(value.durationMs === null || amount(value.durationMs)) ||
    !(value.attempt === null || count(value.attempt)) ||
    !["errorCode", "turnId", "jobId"].every((key) => nullableText(value[key]))
  )
    throw invalid();
  return {
    id: value.id,
    stage: value.stage,
    outcome: value.outcome,
    occurredAt: value.occurredAt,
    durationMs: value.durationMs,
    attempt: value.attempt,
    errorCode: value.errorCode as string | null,
    turnId: value.turnId as string | null,
    jobId: value.jobId as string | null,
  };
}
function call(value: unknown): LoanActivityCall {
  if (!record(value)) throw invalid();
  const rawUsage = value.usage;
  if (
    !["physicalCallId", "model", "provider"].every((key) => text(value[key])) ||
    !member(value.purpose, [
      "reply",
      "continuation",
      "repair",
      "document-classification",
      "document-extraction",
      "document-structure",
    ]) ||
    !member(value.status, ["succeeded", "failed", "unknown", "throttled"]) ||
    typeof value.attempted !== "boolean" ||
    !["businessRound", "repairAttempt", "httpStatus"].every(
      (key) => value[key] === null || count(value[key]),
    ) ||
    !nullableText(value.errorCode) ||
    !timestamp(value.startedAt) ||
    !timestamp(value.finishedAt) ||
    !amount(value.durationMs) ||
    !(value.estimatedCostUsd === null || amount(value.estimatedCostUsd)) ||
    !(
      rawUsage === null ||
      (record(rawUsage) &&
        ["inputTokens", "outputTokens", "cachedInputTokens"].every((key) =>
          count(rawUsage[key]),
        ))
    )
  )
    throw invalid();
  const usage = rawUsage as LoanActivityCall["usage"];
  if (usage && usage.cachedInputTokens > usage.inputTokens) throw invalid();
  return {
    physicalCallId: value.physicalCallId as string,
    purpose: value.purpose,
    provider: value.provider as string,
    model: value.model as string,
    status: value.status,
    attempted: value.attempted,
    businessRound: value.businessRound as number | null,
    repairAttempt: value.repairAttempt as number | null,
    httpStatus: value.httpStatus as number | null,
    errorCode: value.errorCode,
    startedAt: value.startedAt,
    finishedAt: value.finishedAt,
    durationMs: value.durationMs,
    usage: usage
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cachedInputTokens,
        }
      : null,
    estimatedCostUsd: value.estimatedCostUsd,
  };
}
export function parseDiagnosticsDetail(
  value: unknown,
  inboxId: string,
): LoanActivityDetail {
  if (
    !record(value) ||
    !Array.isArray(value.events) ||
    !Array.isArray(value.calls) ||
    typeof value.truncated !== "boolean" ||
    !record(value.historical)
  )
    throw invalid();
  const item = activity(value.activity);
  if (item.inboxId !== inboxId) throw invalid();
  const historical = value.historical;
  if (
    ![
      "admittedAt",
      "contextBuiltAt",
      "toolsCompletedAt",
      "sendStartedAt",
      "sentAt",
      "deliveryAt",
    ].every((key) => nullableTimestamp(historical[key])) ||
    !nullableText(historical.deliveryStatus)
  )
    throw invalid();
  return {
    activity: item,
    events: value.events.map(event),
    calls: value.calls.map(call),
    truncated: value.truncated,
    historical: {
      admittedAt: historical.admittedAt as string | null,
      contextBuiltAt: historical.contextBuiltAt as string | null,
      toolsCompletedAt: historical.toolsCompletedAt as string | null,
      sendStartedAt: historical.sendStartedAt as string | null,
      sentAt: historical.sentAt as string | null,
      deliveryAt: historical.deliveryAt as string | null,
      deliveryStatus: historical.deliveryStatus,
    },
  };
}
export function parseDiagnosticsSummary(
  value: unknown,
  period: LoanObservabilityPeriod,
): LoanObservabilitySummary {
  if (
    !record(value) ||
    value.period !== period ||
    value.timeZone !== "Asia/Kolkata" ||
    !timestamp(value.from) ||
    !timestamp(value.to) ||
    Date.parse(value.from) > Date.parse(value.to) ||
    ![
      "messages",
      "measuredMessages",
      "retryEvents",
      "costKnownCalls",
      "costUnknownCalls",
    ].every((key) => count(value[key])) ||
    !record(value.calls) ||
    !record(value.tokens) ||
    !record(value.latency) ||
    !record(value.replyLatency) ||
    !record(value.outcomes) ||
    !(
      value.replySuccessRate === null ||
      (amount(value.replySuccessRate) && value.replySuccessRate <= 100)
    ) ||
    !(value.estimatedCostUsd === null || amount(value.estimatedCostUsd))
  )
    throw invalid();
  const { calls, tokens, latency, replyLatency, outcomes } = value;
  if (
    ![
      "attempted",
      "notAttempted",
      "succeeded",
      "failed",
      "unknown",
      "throttled",
      "repairs",
      "continuations",
      "documents",
    ].every((key) => count(calls[key])) ||
    ![
      "inputTokens",
      "outputTokens",
      "cachedInputTokens",
      "knownCalls",
      "unknownCalls",
    ].every((key) => count(tokens[key])) ||
    !["medianMs", "p95Ms"].every(
      (key) => latency[key] === null || amount(latency[key]),
    ) ||
    Number(value.measuredMessages) > Number(value.messages) ||
    !["medianMs", "p95Ms"].every(
      (key) => replyLatency[key] === null || amount(replyLatency[key]),
    ) ||
    !count(replyLatency.measuredReplies) ||
    !statuses.every((status) => count(outcomes[status])) ||
    Number(tokens.cachedInputTokens) > Number(tokens.inputTokens)
  )
    throw invalid();
  return {
    period,
    from: value.from,
    to: value.to,
    timeZone: "Asia/Kolkata",
    messages: value.messages as number,
    measuredMessages: value.measuredMessages as number,
    calls: {
      attempted: calls.attempted as number,
      notAttempted: calls.notAttempted as number,
      succeeded: calls.succeeded as number,
      failed: calls.failed as number,
      unknown: calls.unknown as number,
      throttled: calls.throttled as number,
      repairs: calls.repairs as number,
      continuations: calls.continuations as number,
      documents: calls.documents as number,
    },
    tokens: {
      inputTokens: tokens.inputTokens as number,
      outputTokens: tokens.outputTokens as number,
      cachedInputTokens: tokens.cachedInputTokens as number,
      knownCalls: tokens.knownCalls as number,
      unknownCalls: tokens.unknownCalls as number,
    },
    latency: {
      medianMs: latency.medianMs as number | null,
      p95Ms: latency.p95Ms as number | null,
    },
    retryEvents: value.retryEvents as number,
    replyLatency: {
      medianMs: replyLatency.medianMs as number | null,
      p95Ms: replyLatency.p95Ms as number | null,
      measuredReplies: replyLatency.measuredReplies,
    },
    outcomes: {
      queued: outcomes.queued as number,
      processing: outcomes.processing as number,
      sent: outcomes.sent as number,
      completed: outcomes.completed as number,
      paused: outcomes.paused as number,
      suppressed: outcomes.suppressed as number,
      failed: outcomes.failed as number,
      unknown: outcomes.unknown as number,
    },
    replySuccessRate: value.replySuccessRate,
    estimatedCostUsd: value.estimatedCostUsd,
    costKnownCalls: value.costKnownCalls as number,
    costUnknownCalls: value.costUnknownCalls as number,
  };
}

async function request(path: string, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await loanFetch(
      STAFF_SESSION,
      `/api/v1/loan-observability/${path}`,
      {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      },
    );
  } catch {
    if (signal.aborted)
      throw new DOMException("Diagnostics request cancelled", "AbortError");
    throw new Error(
      "Messaging diagnostics could not be loaded. Refresh to try again.",
    );
  }
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "Your session expired. Sign in to view messaging diagnostics."
        : response.status === 403
          ? "Only the workspace owner can view messaging diagnostics."
          : response.status === 404
            ? "This message is no longer available."
            : "Messaging diagnostics could not be loaded. Refresh to try again.",
    );
  return response.json().catch(() => null);
}
export async function readDiagnosticsActivity(
  query: LoanActivityQuery,
  signal: AbortSignal,
): Promise<LoanActivityPage> {
  const params = new URLSearchParams({ limit: String(query.limit ?? 25) });
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) params.set(key, String(value));
  return parseDiagnosticsActivity(
    await request(`activity?${params}`, signal),
    query,
  );
}
export async function readDiagnosticsDetail(
  inboxId: string,
  signal: AbortSignal,
): Promise<LoanActivityDetail> {
  if (!sequence(inboxId)) throw invalid();
  return parseDiagnosticsDetail(
    await request(`activity/${encodeURIComponent(inboxId)}`, signal),
    inboxId,
  );
}
export async function readDiagnosticsSummary(
  period: LoanObservabilityPeriod,
  signal: AbortSignal,
): Promise<LoanObservabilitySummary> {
  return parseDiagnosticsSummary(
    await request(`summary?${new URLSearchParams({ period })}`, signal),
    period,
  );
}
