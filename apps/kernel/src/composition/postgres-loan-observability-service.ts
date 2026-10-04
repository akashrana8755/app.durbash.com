import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  LoanActivityItem,
  LoanActivityPage,
  LoanActivityQuery,
  LoanActivityDetail,
  LoanActivityEvent,
  LoanActivityCall,
  LoanObservabilityPeriod,
  LoanObservabilitySummary,
} from "@durbash/contracts";
import type {
  LoanTelemetryEvent,
  LoanProviderCallObservation,
  LoanTelemetryWriter,
  LoanTelemetryCorrelation,
} from "../loan-observability/contracts.js";

const stages = new Set([
  "receipt",
  "queue",
  "context",
  "rag",
  "llm",
  "tools",
  "send",
  "delivery",
  "document",
]);
const outcomes = new Set([
  "started",
  "succeeded",
  "failed",
  "paused",
  "suppressed",
  "unknown",
  "retry",
]);
const purposes = new Set([
  "reply",
  "continuation",
  "repair",
  "document-classification",
  "document-extraction",
  "document-structure",
]);
const statuses = new Set([
  "queued",
  "processing",
  "sent",
  "completed",
  "paused",
  "suppressed",
  "failed",
  "unknown",
]);
const periods = new Set(["today", "7d", "30d"]);
const code = /^[A-Z][A-Z0-9_]{0,99}$/u;
const identifier = /^[a-zA-Z0-9_.:/-]+$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
type Buffered =
  | { kind: "event"; id: string; value: LoanTelemetryEvent }
  | {
      kind: "call";
      value: LoanProviderCallObservation & {
        correlation: LoanTelemetryCorrelation;
      };
    };
const safeDate = (value: string) => Number.isFinite(Date.parse(value));
const safeNumber = (value: unknown, max = 86400000): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= max;
const normalizedTrace = (value: string) =>
  value.replaceAll("-", "").toLowerCase();
const activityProjection = sql`"inboxId","traceId","accountId","providerMessageId","contactId","leadId","campaignId","turnId","receivedAt","completedAt",attempts,status,reason,measured`;

/** Observation writes run in their own short transactions and never gate a loan action. */
export class PostgresLoanObservabilityService implements LoanTelemetryWriter {
  private readonly buffer: Buffered[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> | undefined;
  private readonly maxBuffer: number;
  private readonly batchSize: number;
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly actorFactory: () => Promise<ActorContext>,
    private readonly options: {
      maxBuffer?: number;
      batchSize?: number;
      onError?: (code: string) => void;
    } = {},
  ) {
    this.maxBuffer = options.maxBuffer ?? 2000;
    this.batchSize = options.batchSize ?? 100;
    if (
      !Number.isInteger(this.maxBuffer) ||
      this.maxBuffer < 1 ||
      this.maxBuffer > 10000 ||
      !Number.isInteger(this.batchSize) ||
      this.batchSize < 1 ||
      this.batchSize > 500
    )
      throw new Error("Invalid telemetry buffer configuration");
  }
  record(value: LoanTelemetryEvent): void {
    try {
      if (
        !validCorrelation(value.correlation) ||
        !stages.has(value.stage) ||
        !outcomes.has(value.outcome) ||
        !safeDate(value.occurredAt) ||
        (value.durationMs !== undefined && !safeNumber(value.durationMs)) ||
        (value.errorCode !== undefined && !code.test(value.errorCode))
      )
        return this.warn("LOAN_TELEMETRY_INVALID");
      // Explicit projection prevents unexpected/private fields becoming a log payload.
      this.push({
        kind: "event",
        id: randomUUID(),
        value: {
          correlation: projectCorrelation(value.correlation),
          stage: value.stage,
          outcome: value.outcome,
          occurredAt: new Date(value.occurredAt).toISOString(),
          ...(value.durationMs !== undefined
            ? { durationMs: value.durationMs }
            : {}),
          ...(value.errorCode ? { errorCode: value.errorCode } : {}),
        },
      });
    } catch {
      this.warn("LOAN_TELEMETRY_INVALID");
    }
  }
  observeProviderCall(value: LoanProviderCallObservation): void {
    try {
      if (!validCall(value)) return this.warn("LOAN_TELEMETRY_INVALID");
      this.push({
        kind: "call",
        value: {
          correlation: projectCorrelation(value.correlation!),
          purpose: value.purpose,
          provider: value.provider,
          model: value.model,
          status: value.status,
          physicalCallId: value.physicalCallId,
          durationMs: value.durationMs,
          startedAt: new Date(value.startedAt).toISOString(),
          finishedAt: new Date(value.finishedAt).toISOString(),
          attempted: value.attempted ?? true,
          usage: value.usage
            ? {
                inputTokens: value.usage.inputTokens,
                outputTokens: value.usage.outputTokens,
                cachedInputTokens: value.usage.cachedInputTokens,
              }
            : null,
          estimatedCostUsd: value.estimatedCostUsd,
          ...(value.businessRound
            ? { businessRound: value.businessRound }
            : {}),
          ...(value.repairAttempt !== undefined
            ? { repairAttempt: value.repairAttempt }
            : {}),
          ...(value.httpStatus ? { httpStatus: value.httpStatus } : {}),
          ...(value.errorCode ? { errorCode: value.errorCode } : {}),
        },
      });
    } catch {
      this.warn("LOAN_TELEMETRY_INVALID");
    }
  }
  private warn(value: string): void {
    try {
      this.options.onError?.(value);
    } catch {
      /* Observers cannot change loan processing. */
    }
  }
  private push(value: Buffered): void {
    if (this.buffer.length >= this.maxBuffer) {
      this.warn("LOAN_TELEMETRY_BUFFER_FULL");
      return;
    }
    this.buffer.push(value);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, 100);
      this.timer.unref();
    }
  }
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.flushing) {
      await this.flushing;
      return;
    }
    this.flushing = this.drain()
      .catch(() => this.warn("LOAN_TELEMETRY_WRITE_FAILED"))
      .finally(() => {
        this.flushing = undefined;
      });
    await this.flushing;
  }
  private async drain(): Promise<void> {
    while (this.buffer.length) {
      const batch = this.buffer.splice(0, this.batchSize);
      try {
        const actor = await this.actorFactory();
        const accepted = batch.filter(
          (item) => item.value.correlation?.workspaceId === actor.workspaceId,
        );
        if (accepted.length !== batch.length)
          this.warn("LOAN_TELEMETRY_SCOPE_MISMATCH");
        if (!accepted.length) continue;
        await this.unitOfWork.withActor(actor, async (scope) => {
          const db = tenantDatabase(scope);
          await sql`SET LOCAL statement_timeout='3000ms'`.execute(db);
          await sql`SET LOCAL lock_timeout='500ms'`.execute(db);
          const events = accepted
            .filter(
              (item): item is Extract<Buffered, { kind: "event" }> =>
                item.kind === "event",
            )
            .map((item) => ({
              event_id: item.id,
              ...correlationRow(item.value.correlation),
              stage: item.value.stage,
              outcome: item.value.outcome,
              occurred_at: item.value.occurredAt,
              duration_ms: item.value.durationMs ?? null,
              error_code: item.value.errorCode ?? null,
            }));
          const calls = accepted
            .filter(
              (item): item is Extract<Buffered, { kind: "call" }> =>
                item.kind === "call",
            )
            .map(({ value }) => ({
              ...correlationRow(value.correlation),
              physical_call_id: value.physicalCallId,
              purpose: value.purpose,
              provider: value.provider,
              model: value.model,
              status: value.status,
              attempted: value.attempted ?? true,
              business_round: value.businessRound ?? null,
              repair_attempt: value.repairAttempt ?? null,
              http_status: value.httpStatus ?? null,
              error_code: value.errorCode ?? null,
              started_at: value.startedAt,
              finished_at: value.finishedAt,
              duration_ms: value.durationMs,
              input_tokens: value.usage?.inputTokens ?? null,
              output_tokens: value.usage?.outputTokens ?? null,
              cached_input_tokens: value.usage?.cachedInputTokens ?? null,
              estimated_cost_usd: value.estimatedCostUsd,
            }));
          if (events.length)
            await sql`INSERT INTO loan.activity_events(workspace_id,event_id,trace_id,account_id,provider_message_id,contact_id,lead_id,campaign_id,turn_id,job_id,attempt,stage,outcome,occurred_at,duration_ms,error_code) SELECT ${scope.workspaceId}::uuid,r.* FROM jsonb_to_recordset(${JSON.stringify(events)}::jsonb) AS r(event_id uuid,trace_id text,account_id text,provider_message_id text,contact_id text,lead_id text,campaign_id text,turn_id text,job_id text,attempt integer,stage text,outcome text,occurred_at timestamptz,duration_ms double precision,error_code text) ON CONFLICT DO NOTHING`.execute(
              db,
            );
          if (calls.length)
            await sql`INSERT INTO loan.provider_call_observations(workspace_id,trace_id,account_id,provider_message_id,contact_id,lead_id,campaign_id,turn_id,job_id,attempt,physical_call_id,purpose,provider,model,status,attempted,business_round,repair_attempt,http_status,error_code,started_at,finished_at,duration_ms,input_tokens,output_tokens,cached_input_tokens,estimated_cost_usd) SELECT ${scope.workspaceId}::uuid,r.* FROM jsonb_to_recordset(${JSON.stringify(calls)}::jsonb) AS r(trace_id text,account_id text,provider_message_id text,contact_id text,lead_id text,campaign_id text,turn_id text,job_id text,attempt integer,physical_call_id text,purpose text,provider text,model text,status text,attempted boolean,business_round smallint,repair_attempt integer,http_status integer,error_code text,started_at timestamptz,finished_at timestamptz,duration_ms double precision,input_tokens bigint,output_tokens bigint,cached_input_tokens bigint,estimated_cost_usd double precision) ON CONFLICT DO NOTHING`.execute(
              db,
            );
        });
      } catch {
        // Retain a bounded batch for a later flush; never immediately spin on an outage.
        this.buffer.unshift(
          ...batch.slice(0, Math.max(0, this.maxBuffer - this.buffer.length)),
        );
        this.warn("LOAN_TELEMETRY_WRITE_FAILED");
        return;
      }
    }
  }
  async activity(
    actor: ActorContext,
    query: LoanActivityQuery = {},
  ): Promise<LoanActivityPage> {
    validateQuery(query);
    const limit = query.limit ?? 25;
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertOwner(scope, actor);
      const { from, to } = periodRange(query.period ?? "30d");
      const result =
        await sql<LoanActivityItem>`WITH activity AS (${activitySql(scope)}) SELECT ${activityProjection} FROM activity WHERE "receivedAt">=${from.toISOString()}::timestamptz AND "receivedAt"<${to.toISOString()}::timestamptz
        ${query.after ? sql`AND "receiptSequence"<${query.after}::bigint` : sql``}
        ${query.status ? sql`AND status=${query.status}` : sql``}
        ${query.campaignId ? sql`AND "campaignId"=${query.campaignId}` : sql``}
        ${query.contactId ? sql`AND "contactId"=${query.contactId}` : sql``}
        ${query.channel === "whap" ? sql`AND "accountId" NOT LIKE 'meta:%'` : query.channel === "whatsapp-cloud" ? sql`AND "accountId" LIKE 'meta:%'` : sql``}
        ORDER BY "receiptSequence" DESC LIMIT ${limit + 1}`.execute(
          tenantDatabase(scope),
        );
      const items = result.rows.slice(0, limit).map(normalizeActivity);
      return {
        items,
        nextCursor: result.rows.length > limit ? items.at(-1)!.inboxId : null,
      };
    });
  }
  async prune(): Promise<{ events: number; calls: number }> {
    try {
      const actor = await this.actorFactory();
      return await this.unitOfWork.withActor(actor, async (scope) => {
        const db = tenantDatabase(scope);
        await sql`SET LOCAL statement_timeout='3000ms'`.execute(db);
        await sql`SET LOCAL lock_timeout='500ms'`.execute(db);
        return (
          await sql<{
            result: { events: number; calls: number };
          }>`SELECT loan.prune_observability(${actor.permissionsVersion},${actor.principalType}) AS result`.execute(
            db,
          )
        ).rows[0]!.result;
      });
    } catch {
      this.warn("LOAN_TELEMETRY_PRUNE_FAILED");
      return { events: 0, calls: 0 };
    }
  }
  async detail(
    actor: ActorContext,
    inboxId: string,
  ): Promise<LoanActivityDetail> {
    validateCursor(inboxId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertOwner(scope, actor);
      const db = tenantDatabase(scope);
      const row = (
        await sql<LoanActivityItem>`WITH activity AS (${activitySql(scope)}) SELECT ${activityProjection} FROM activity WHERE "receiptSequence"=${inboxId}::bigint`.execute(
          db,
        )
      ).rows[0];
      if (!row) throw unavailable();
      const activity = normalizeActivity(row);
      const events =
        await sql<LoanActivityEvent>`SELECT event_id::text AS id,stage,outcome,occurred_at AS "occurredAt",duration_ms AS "durationMs",error_code AS "errorCode",attempt,turn_id AS "turnId",job_id AS "jobId" FROM loan.activity_events WHERE workspace_id=${scope.workspaceId}::uuid AND trace_id=${activity.traceId} ORDER BY occurred_at,event_id LIMIT 501`.execute(
          db,
        );
      const calls =
        await sql<LoanActivityCall>`SELECT physical_call_id AS "physicalCallId",purpose,model,provider,status,attempted,business_round AS "businessRound",repair_attempt AS "repairAttempt",http_status AS "httpStatus",error_code AS "errorCode",started_at AS "startedAt",finished_at AS "finishedAt",duration_ms AS "durationMs",CASE WHEN input_tokens IS NULL THEN NULL ELSE json_build_object('inputTokens',input_tokens,'outputTokens',output_tokens,'cachedInputTokens',cached_input_tokens) END AS usage,estimated_cost_usd AS "estimatedCostUsd" FROM loan.provider_call_observations WHERE workspace_id=${scope.workspaceId}::uuid AND trace_id=${activity.traceId} ORDER BY started_at,physical_call_id LIMIT 101`.execute(
          db,
        );
      const historical = (
        await sql<
          LoanActivityDetail["historical"]
        >`SELECT a.admitted_at AS "admittedAt",(SELECT min(created_at) FROM loan.context_builds WHERE workspace_id=a.workspace_id AND admission_id=a.admission_id) AS "contextBuiltAt",(SELECT max(created_at) FROM loan.tool_executions WHERE workspace_id=a.workspace_id AND admission_id=a.admission_id) AS "toolsCompletedAt",o.send_started_at AS "sendStartedAt",o.sent_at AS "sentAt",r.status AS "deliveryStatus",r.occurred_at AS "deliveryAt" FROM loan.whatsapp_admissions a LEFT JOIN loan.response_turns t USING(workspace_id,admission_id) LEFT JOIN loan.response_outbox o USING(workspace_id,turn_id) LEFT JOIN LATERAL (SELECT status,occurred_at FROM loan.whatsapp_cloud_receipts WHERE workspace_id=o.workspace_id AND account_id=o.account_id AND provider_message_id=o.provider_message_id ORDER BY occurred_at DESC LIMIT 1) r ON true WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.account_id=${activity.accountId} AND a.provider_message_id=${activity.providerMessageId}`.execute(
          db,
        )
      ).rows[0];
      return {
        activity,
        events: events.rows
          .slice(0, 500)
          .map((event) => ({ ...event, occurredAt: iso(event.occurredAt) })),
        calls: calls.rows.slice(0, 100).map((call) => ({
          ...call,
          startedAt: iso(call.startedAt),
          finishedAt: iso(call.finishedAt),
        })),
        truncated: events.rows.length > 500 || calls.rows.length > 100,
        historical: historical
          ? (Object.fromEntries(
              Object.entries(historical).map(([key, value]) => [
                key,
                key.endsWith("At") && value ? iso(value) : value,
              ]),
            ) as LoanActivityDetail["historical"])
          : {
              admittedAt: null,
              contextBuiltAt: null,
              toolsCompletedAt: null,
              sendStartedAt: null,
              sentAt: null,
              deliveryStatus: null,
              deliveryAt: null,
            },
      };
    });
  }
  async summary(
    actor: ActorContext,
    period: LoanObservabilityPeriod = "7d",
  ): Promise<LoanObservabilitySummary> {
    if (!periods.has(period)) throw invalid();
    const { from, to } = periodRange(period);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertOwner(scope, actor);
      const db = tenantDatabase(scope);
      const calls = (
        await sql<
          Pick<
            LoanObservabilitySummary,
            | "calls"
            | "tokens"
            | "latency"
            | "estimatedCostUsd"
            | "costKnownCalls"
            | "costUnknownCalls"
          >
        >`SELECT
        json_build_object('attempted',count(*) FILTER(WHERE attempted),'notAttempted',count(*) FILTER(WHERE NOT attempted),'succeeded',count(*) FILTER(WHERE attempted AND status='succeeded'),'failed',count(*) FILTER(WHERE attempted AND status='failed'),'unknown',count(*) FILTER(WHERE attempted AND status='unknown'),'throttled',count(*) FILTER(WHERE status='throttled'),'repairs',count(*) FILTER(WHERE attempted AND purpose='repair'),'continuations',count(*) FILTER(WHERE attempted AND purpose='continuation'),'documents',count(*) FILTER(WHERE attempted AND purpose LIKE 'document-%')) AS calls,
        json_build_object('inputTokens',COALESCE(sum(input_tokens) FILTER(WHERE attempted),0),'outputTokens',COALESCE(sum(output_tokens) FILTER(WHERE attempted),0),'cachedInputTokens',COALESCE(sum(cached_input_tokens) FILTER(WHERE attempted),0),'knownCalls',count(*) FILTER(WHERE attempted AND input_tokens IS NOT NULL),'unknownCalls',count(*) FILTER(WHERE attempted AND input_tokens IS NULL)) AS tokens,
        json_build_object('medianMs',percentile_cont(0.5) WITHIN GROUP(ORDER BY duration_ms) FILTER(WHERE attempted),'p95Ms',percentile_cont(0.95) WITHIN GROUP(ORDER BY duration_ms) FILTER(WHERE attempted)) AS latency,
        sum(estimated_cost_usd) FILTER(WHERE attempted) AS "estimatedCostUsd",(count(*) FILTER(WHERE attempted AND estimated_cost_usd IS NOT NULL))::integer AS "costKnownCalls",(count(*) FILTER(WHERE attempted AND estimated_cost_usd IS NULL))::integer AS "costUnknownCalls"
        FROM loan.provider_call_observations WHERE workspace_id=${scope.workspaceId}::uuid AND started_at>=${from} AND started_at<${to}`.execute(
          db,
        )
      ).rows[0]!;
      const totals = (
        await sql<{
          messages: number;
          measuredMessages: number;
          outcomes: LoanObservabilitySummary["outcomes"];
        }>`WITH activity AS (${activitySql(scope)}) SELECT count(*)::integer AS messages,(count(*) FILTER(WHERE measured))::integer AS "measuredMessages",json_build_object('sent',count(*) FILTER(WHERE status='sent'),'completed',count(*) FILTER(WHERE status='completed'),'paused',count(*) FILTER(WHERE status='paused'),'suppressed',count(*) FILTER(WHERE status='suppressed'),'failed',count(*) FILTER(WHERE status='failed'),'unknown',count(*) FILTER(WHERE status='unknown'),'queued',count(*) FILTER(WHERE status='queued'),'processing',count(*) FILTER(WHERE status='processing')) AS outcomes FROM activity WHERE "receivedAt">=${from} AND "receivedAt"<${to}`.execute(
          db,
        )
      ).rows[0]!;
      const replyLatency = (
        await sql<
          LoanObservabilitySummary["replyLatency"]
        >`WITH durations AS (SELECT GREATEST(0,EXTRACT(EPOCH FROM (o.sent_at-i.received_at))*1000)::double precision AS milliseconds FROM loan.whatsapp_cloud_inbox i JOIN loan.whatsapp_admissions a ON a.workspace_id=i.workspace_id AND a.account_id=i.account_id AND a.provider_message_id=i.provider_message_id JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.received_at>=${from} AND i.received_at<${to} AND o.status='SENT' AND o.sent_at IS NOT NULL AND (EXISTS(SELECT 1 FROM loan.activity_events e WHERE e.workspace_id=i.workspace_id AND e.trace_id=i.trace_id) OR EXISTS(SELECT 1 FROM loan.provider_call_observations c WHERE c.workspace_id=i.workspace_id AND c.trace_id=i.trace_id))) SELECT percentile_cont(0.5) WITHIN GROUP(ORDER BY milliseconds) AS "medianMs",percentile_cont(0.95) WITHIN GROUP(ORDER BY milliseconds) AS "p95Ms",count(*)::integer AS "measuredReplies" FROM durations`.execute(
          db,
        )
      ).rows[0]!;
      const retry = (
        await sql<{
          count: number;
        }>`SELECT count(*)::integer AS count FROM loan.activity_events WHERE workspace_id=${scope.workspaceId}::uuid AND occurred_at>=${from} AND occurred_at<${to} AND outcome='retry'`.execute(
          db,
        )
      ).rows[0]!;
      return {
        period,
        from: from.toISOString(),
        to: to.toISOString(),
        timeZone: "Asia/Kolkata",
        ...calls,
        ...totals,
        replyLatency,
        replySuccessRate:
          totals.outcomes.sent +
          totals.outcomes.failed +
          totals.outcomes.unknown
            ? (100 * totals.outcomes.sent) /
              (totals.outcomes.sent +
                totals.outcomes.failed +
                totals.outcomes.unknown)
            : null,
        retryEvents: retry.count,
      };
    });
  }
}

function activitySql(scope: TenantScope) {
  return sql`SELECT i.receipt_sequence AS "receiptSequence",i.receipt_sequence::text AS "inboxId",i.trace_id AS "traceId",i.account_id AS "accountId",i.provider_message_id AS "providerMessageId",a.contact_id AS "contactId",a.lead_id AS "leadId",a.campaign_id AS "campaignId",t.turn_id::text AS "turnId",i.received_at AS "receivedAt",i.completed_at AS "completedAt",i.attempts,
    CASE WHEN i.state='UNKNOWN' OR t.status='UNKNOWN' OR o.status='UNKNOWN' THEN 'unknown'
      WHEN i.state='DEAD_LETTER' THEN 'failed'
      WHEN a.reason='HUMAN_TAKEOVER' THEN 'paused'
      WHEN t.status='SENT' THEN 'sent'
      WHEN a.status='SUPPRESSED' OR t.status='SUPPRESSED' OR i.state='IGNORED' THEN 'suppressed'
      WHEN i.state='PROCESSING' THEN 'processing' WHEN i.state='PENDING' THEN 'queued'
      WHEN a.status='FAILED' THEN 'failed' ELSE 'completed' END AS status,
    COALESCE(i.last_error_code,t.reason,a.reason) AS reason,
    EXISTS(SELECT 1 FROM loan.activity_events e WHERE e.workspace_id=i.workspace_id AND e.trace_id=i.trace_id) OR EXISTS(SELECT 1 FROM loan.provider_call_observations c WHERE c.workspace_id=i.workspace_id AND c.trace_id=i.trace_id) AS measured
    FROM loan.whatsapp_cloud_inbox i LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=i.workspace_id AND a.account_id=i.account_id AND a.provider_message_id=i.provider_message_id LEFT JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id LEFT JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id WHERE i.workspace_id=${scope.workspaceId}::uuid`;
}
function validCorrelation(
  value: LoanTelemetryCorrelation | undefined,
): boolean {
  return Boolean(
    value &&
    uuid.test(value.workspaceId) &&
    /^[a-f0-9]{32}$/u.test(normalizedTrace(value.traceId)) &&
    [
      "accountId",
      "providerMessageId",
      "contactId",
      "leadId",
      "campaignId",
      "turnId",
      "jobId",
    ].every((key) => {
      const v = value[key as keyof LoanTelemetryCorrelation];
      return (
        v === undefined ||
        (typeof v === "string" &&
          v.length >= 1 &&
          !v.includes("\u0000") &&
          v.length <= (key === "providerMessageId" ? 256 : 128))
      );
    }) &&
    (value.attempt === undefined ||
      (Number.isInteger(value.attempt) &&
        value.attempt >= 0 &&
        value.attempt <= 100)),
  );
}
function projectCorrelation(
  value: LoanTelemetryCorrelation,
): LoanTelemetryCorrelation {
  const projected: LoanTelemetryCorrelation = {
    workspaceId: value.workspaceId,
    traceId: normalizedTrace(value.traceId),
  };
  for (const key of [
    "accountId",
    "providerMessageId",
    "contactId",
    "leadId",
    "campaignId",
    "turnId",
    "jobId",
    "attempt",
  ] as const)
    if (value[key] !== undefined)
      Object.assign(projected, { [key]: value[key] });
  return projected;
}
function correlationRow(value: LoanTelemetryCorrelation) {
  return {
    trace_id: value.traceId,
    account_id: value.accountId ?? null,
    provider_message_id: value.providerMessageId ?? null,
    contact_id: value.contactId ?? null,
    lead_id: value.leadId ?? null,
    campaign_id: value.campaignId ?? null,
    turn_id: value.turnId ?? null,
    job_id: value.jobId ?? null,
    attempt: value.attempt ?? null,
  };
}
function validCall(value: LoanProviderCallObservation): boolean {
  const usage = value.usage;
  return (
    validCorrelation(value.correlation) &&
    purposes.has(value.purpose) &&
    ["succeeded", "failed", "unknown", "throttled"].includes(value.status) &&
    identifier.test(value.model) &&
    value.model.length <= 200 &&
    identifier.test(value.provider) &&
    value.provider.length <= 100 &&
    typeof value.physicalCallId === "string" &&
    value.physicalCallId.length > 0 &&
    value.physicalCallId.length <= 128 &&
    !value.physicalCallId.includes("\u0000") &&
    (value.attempted === undefined || typeof value.attempted === "boolean") &&
    safeNumber(value.durationMs) &&
    safeDate(value.startedAt) &&
    safeDate(value.finishedAt) &&
    Date.parse(value.finishedAt) >= Date.parse(value.startedAt) &&
    (value.businessRound === undefined ||
      [1, 2].includes(value.businessRound)) &&
    (value.repairAttempt === undefined ||
      (Number.isInteger(value.repairAttempt) &&
        safeNumber(value.repairAttempt, 10))) &&
    (value.httpStatus === undefined ||
      (Number.isInteger(value.httpStatus) &&
        value.httpStatus >= 100 &&
        value.httpStatus <= 599)) &&
    (value.errorCode === undefined || code.test(value.errorCode)) &&
    (usage === null ||
      ([usage.inputTokens, usage.outputTokens, usage.cachedInputTokens].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) &&
        usage.cachedInputTokens <= usage.inputTokens)) &&
    (value.estimatedCostUsd === null ||
      safeNumber(value.estimatedCostUsd, 999999)) &&
    (value.attempted !== false ||
      (usage === null && value.estimatedCostUsd === null))
  );
}
function normalizeActivity(value: LoanActivityItem): LoanActivityItem {
  return {
    ...value,
    receivedAt: iso(value.receivedAt),
    completedAt: value.completedAt ? iso(value.completedAt) : null,
    reason: value.reason && code.test(value.reason) ? value.reason : null,
  };
}
function iso(value: unknown): string {
  return new Date(value as string | number | Date).toISOString();
}
function invalid() {
  return applicationFailure({
    code: "LOAN_OBSERVABILITY_INPUT_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "Invalid diagnostics query.",
  });
}
function unavailable() {
  return applicationFailure({
    code: "LOAN_OBSERVABILITY_NOT_FOUND",
    category: "NOT_FOUND",
    retryable: false,
    safeMessage: "This activity is unavailable.",
  });
}
function forbidden() {
  return applicationFailure({
    code: "LOAN_OBSERVABILITY_OWNER_REQUIRED",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "An Owner must review diagnostics.",
  });
}
async function assertOwner(scope: TenantScope, actor: ActorContext) {
  if (
    actor.principalType !== "HUMAN" ||
    actor.membershipRole !== "OWNER" ||
    !actor.grantedPermissions.includes("loan:read")
  )
    throw forbidden();
  const allowed = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_observability_owner(${actor.permissionsVersion}) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!allowed.rows[0]?.allowed) throw forbidden();
}
function validateCursor(value: string) {
  if (!/^[0-9]{1,19}$/u.test(value) || BigInt(value) > 9223372036854775807n)
    throw invalid();
}
function validateQuery(query: LoanActivityQuery) {
  if (query.after !== undefined) validateCursor(query.after);
  if (
    query.limit !== undefined &&
    (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)
  )
    throw invalid();
  if (query.status !== undefined && !statuses.has(query.status))
    throw invalid();
  if (query.period !== undefined && !periods.has(query.period)) throw invalid();
  if (
    query.channel !== undefined &&
    !["all", "whap", "whatsapp-cloud"].includes(query.channel)
  )
    throw invalid();
  if (
    query.campaignId !== undefined &&
    (query.campaignId.length < 1 || query.campaignId.length > 128)
  )
    throw invalid();
  if (
    query.contactId !== undefined &&
    (query.contactId.length < 1 || query.contactId.length > 128)
  )
    throw invalid();
}
function periodRange(period: LoanObservabilityPeriod) {
  const to = new Date();
  const date = new Date(to.valueOf() + 19800000).toISOString().slice(0, 10);
  const days = period === "today" ? 1 : period === "7d" ? 7 : 30;
  return {
    from: new Date(
      Date.parse(`${date}T00:00:00.000Z`) - 19800000 - (days - 1) * 86400000,
    ),
    to,
  };
}
