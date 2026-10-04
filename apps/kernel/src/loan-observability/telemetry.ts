import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Span,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  NodeTracerProvider,
  BatchSpanProcessor,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { loanProviderDispatchEvidence } from "./provider-dispatch.js";
import type {
  LoanProviderCallObservation,
  LoanTelemetryCorrelation,
  LoanTelemetryEvent,
  LoanTelemetrySink,
  LoanTelemetryWriter,
} from "./contracts.js";

export interface LoanModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
}
export interface LoanTelemetrySnapshot {
  events: Record<string, number>;
  providerCalls: Record<string, number>;
  stageDurations: Record<
    string,
    { count: number; sumMs: number; buckets: number[] }
  >;
  durationBoundsMs: readonly number[];
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  usageMissingCalls: number;
  quotaDeniedCalls: number;
  estimatedCostUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
}
export interface LoanTelemetryRuntime extends LoanTelemetrySink {
  snapshot(): LoanTelemetrySnapshot;
  shutdown(): Promise<void>;
}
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
const statuses = new Set(["succeeded", "failed", "unknown", "throttled"]);
const bounds = [10, 50, 100, 500, 1000, 5000, 15000, 60000, 120000];
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_:.+/=-]{1,160}$/u.test(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function loanTraceId(value: string): string {
  const compact = value.replaceAll("-", "").toLowerCase();
  return /^[0-9a-f]{32}$/u.test(compact) && !/^0+$/u.test(compact)
    ? compact
    : createHash("sha256").update(value).digest("hex").slice(0, 32);
}
export function loanTelemetryErrorCode(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return typeof code === "string" &&
    /^(?:LOAN_|EXTRACTION_|WHATSAPP_|INBOUND_)[A-Z0-9_]{1,88}$/u.test(code)
    ? code
    : "LOAN_PROCESSING_FAILED";
}
function correlation(
  value: LoanTelemetryCorrelation,
): LoanTelemetryCorrelation | undefined {
  if (!identifier(value.workspaceId) || !identifier(value.traceId))
    return undefined;
  const result: LoanTelemetryCorrelation = {
    workspaceId: value.workspaceId,
    traceId: loanTraceId(value.traceId),
  };
  for (const key of [
    "providerMessageId",
    "accountId",
    "contactId",
    "leadId",
    "campaignId",
    "turnId",
    "jobId",
  ] as const)
    if (identifier(value[key])) result[key] = value[key];
  if (count(value.attempt)) result.attempt = value.attempt;
  return result;
}
function usage(
  value: LoanProviderCallObservation["usage"],
): LoanProviderCallObservation["usage"] {
  if (
    !value ||
    !count(value.inputTokens) ||
    !count(value.outputTokens) ||
    !count(value.cachedInputTokens) ||
    value.cachedInputTokens > value.inputTokens
  )
    return null;
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    cachedInputTokens: value.cachedInputTokens,
  };
}
function quiet(callback: () => unknown): void {
  try {
    void Promise.resolve(callback()).catch(() => {});
  } catch {
    /* Telemetry never replaces a business result. */
  }
}
async function bounded(
  callback: () => Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(callback)
        .catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export const noopLoanTelemetry: LoanTelemetrySink = {
  record() {},
  observeProviderCall() {},
  async flush() {},
  async run(_correlation, _stage, callback) {
    return callback();
  },
  async withCorrelation(_correlation, callback) {
    return callback();
  },
};

/** Manual spans only. The projection deliberately has no arbitrary attributes,
 * request bodies, exception messages, prompts, CRM values or document text. */
export function createLoanTelemetry(options: {
  sink: LoanTelemetryWriter;
  serviceRole: string;
  endpoint?: string;
  pricing?: Readonly<Record<string, LoanModelPrice>>;
  exporter?: SpanExporter;
  shutdownTimeoutMs?: number;
}): LoanTelemetryRuntime {
  const local = new AsyncLocalStorage<{
    correlation: LoanTelemetryCorrelation;
    span?: Span;
  }>();
  const metrics: LoanTelemetrySnapshot = {
    events: {},
    providerCalls: {},
    stageDurations: {},
    durationBoundsMs: bounds,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    usageMissingCalls: 0,
    quotaDeniedCalls: 0,
    estimatedCostUsd: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
  };
  const timeout = Math.max(
    10,
    Math.min(2000, options.shutdownTimeoutMs ?? 1500),
  );
  let provider: NodeTracerProvider | undefined;
  try {
    const exporter =
      options.exporter ??
      (options.endpoint
        ? new OTLPTraceExporter({
            url: options.endpoint,
            timeoutMillis: 1000,
            concurrencyLimit: 1,
          })
        : undefined);
    if (exporter)
      provider = new NodeTracerProvider({
        resource: resourceFromAttributes({
          "service.name": "durbash-loan",
          "service.instance.role": identifier(options.serviceRole)
            ? options.serviceRole
            : "unknown",
        }),
        spanProcessors: [
          new BatchSpanProcessor(exporter, {
            maxQueueSize: 512,
            maxExportBatchSize: 64,
            scheduledDelayMillis: 1000,
            exportTimeoutMillis: 1000,
          }),
        ],
      });
  } catch {
    /* A bad/unavailable exporter does not disable local telemetry. */
  }
  const tracer = provider?.getTracer("durbash-loan", "1");
  function merged(
    value: LoanTelemetryCorrelation,
  ): LoanTelemetryCorrelation | undefined {
    const parent = local.getStore()?.correlation;
    // An explicit different tenant/trace must never inherit another turn's IDs.
    return correlation(
      parent && parent.workspaceId === value.workspaceId
        ? { ...parent, ...value, traceId: parent.traceId }
        : value,
    );
  }
  function spanFor(
    value: LoanTelemetryCorrelation,
    name: string,
    start: number,
  ): Span | undefined {
    if (!tracer) return undefined;
    const parent = local.getStore();
    const context =
      parent?.span && parent.correlation.traceId === value.traceId
        ? trace.setSpan(ROOT_CONTEXT, parent.span)
        : trace.setSpanContext(ROOT_CONTEXT, {
            traceId: value.traceId,
            spanId: createHash("sha256")
              .update(`root:${value.traceId}`)
              .digest("hex")
              .slice(0, 16),
            traceFlags: 1,
            isRemote: true,
          });
    return tracer.startSpan(
      name,
      {
        startTime: start,
        attributes: Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [`loan.${key}`, entry]),
        ),
      },
      context,
    );
  }
  function record(event: LoanTelemetryEvent, exportSpan = true): void {
    quiet(() => {
      const scope = merged(event.correlation);
      const at = Date.parse(event.occurredAt);
      if (
        !scope ||
        !stages.has(event.stage) ||
        !outcomes.has(event.outcome) ||
        !Number.isFinite(at)
      )
        return;
      const safe: LoanTelemetryEvent = {
        correlation: scope,
        stage: event.stage,
        outcome: event.outcome,
        occurredAt: new Date(at).toISOString(),
      };
      if (
        typeof event.durationMs === "number" &&
        Number.isFinite(event.durationMs) &&
        event.durationMs >= 0
      )
        safe.durationMs = Math.min(86400000, event.durationMs);
      if (event.errorCode)
        safe.errorCode = loanTelemetryErrorCode({ code: event.errorCode });
      const key = `${safe.stage}:${safe.outcome}`;
      metrics.events[key] = (metrics.events[key] ?? 0) + 1;
      if (safe.durationMs !== undefined && safe.outcome !== "started") {
        const histogram = (metrics.stageDurations[safe.stage] ??= {
          count: 0,
          sumMs: 0,
          buckets: bounds.map(() => 0),
        });
        histogram.count++;
        histogram.sumMs += safe.durationMs;
        bounds.forEach((bound, index) => {
          if (safe.durationMs! <= bound)
            histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
        });
      }
      quiet(() => options.sink.record(safe));
      if (exportSpan) {
        const span = spanFor(
          scope,
          `loan.${safe.stage}`,
          at - (safe.durationMs ?? 0),
        );
        span?.setAttribute("loan.outcome", safe.outcome);
        if (safe.errorCode)
          span?.setAttribute("loan.error_code", safe.errorCode);
        if (safe.outcome === "failed")
          span?.setStatus({ code: SpanStatusCode.ERROR });
        span?.end(at);
      }
    });
  }
  const runtime: LoanTelemetryRuntime = {
    record,
    async withCorrelation(value, callback) {
      const scope = merged(value);
      return scope
        ? local.run(
            {
              correlation: scope,
              ...(local.getStore()?.span &&
              local.getStore()?.correlation.workspaceId === scope.workspaceId
                ? { span: local.getStore()!.span! }
                : {}),
            },
            callback,
          )
        : callback();
    },
    async run(value, stage, callback) {
      const scope = merged(value);
      if (!scope) return callback();
      const started = Date.now();
      let span: Span | undefined;
      quiet(() => {
        span = spanFor(scope, `loan.${stage}`, started);
      });
      record(
        {
          correlation: scope,
          stage,
          outcome: "started",
          occurredAt: new Date(started).toISOString(),
        },
        false,
      );
      return local.run(
        { correlation: scope, ...(span ? { span } : {}) },
        async () => {
          try {
            const result = await callback();
            record(
              {
                correlation: scope,
                stage,
                outcome: "succeeded",
                occurredAt: new Date().toISOString(),
                durationMs: Date.now() - started,
              },
              false,
            );
            return result;
          } catch (error) {
            record(
              {
                correlation: scope,
                stage,
                outcome: "failed",
                occurredAt: new Date().toISOString(),
                durationMs: Date.now() - started,
                errorCode: loanTelemetryErrorCode(error),
              },
              false,
            );
            quiet(() => {
              span?.setStatus({ code: SpanStatusCode.ERROR });
            });
            throw error;
          } finally {
            quiet(() => {
              span?.end();
            });
          }
        },
      );
    },
    observeProviderCall(value) {
      quiet(() => {
        const scope = value.correlation
          ? merged(value.correlation)
          : local.getStore()?.correlation;
        const start = Date.parse(value.startedAt),
          finish = Date.parse(value.finishedAt);
        if (
          !scope ||
          !purposes.has(value.purpose) ||
          !statuses.has(value.status) ||
          !identifier(value.model) ||
          !identifier(value.provider) ||
          !identifier(value.physicalCallId) ||
          !Number.isFinite(start) ||
          !Number.isFinite(finish)
        )
          return;
        const actual = value.attempted === false ? null : usage(value.usage);
        const price = options.pricing?.[value.model];
        const validPrice =
          price &&
          [
            price.inputPerMillionUsd,
            price.outputPerMillionUsd,
            price.cachedInputPerMillionUsd,
          ].every((cost) => Number.isFinite(cost) && cost >= 0);
        const cost =
          actual && validPrice
            ? ((actual.inputTokens - actual.cachedInputTokens) *
                price.inputPerMillionUsd +
                actual.cachedInputTokens * price.cachedInputPerMillionUsd +
                actual.outputTokens * price.outputPerMillionUsd) /
              1000000
            : null;
        const safe: LoanProviderCallObservation = {
          correlation: scope,
          purpose: value.purpose,
          model: value.model,
          provider: value.provider,
          status: value.status,
          physicalCallId: value.physicalCallId,
          startedAt: new Date(start).toISOString(),
          finishedAt: new Date(finish).toISOString(),
          durationMs: Math.max(0, Math.min(86400000, finish - start)),
          usage: actual,
          estimatedCostUsd:
            cost !== null && Number.isFinite(cost) ? cost : null,
        };
        if (value.businessRound === 1 || value.businessRound === 2)
          safe.businessRound = value.businessRound;
        if (count(value.repairAttempt))
          safe.repairAttempt = value.repairAttempt;
        if (typeof value.attempted === "boolean")
          safe.attempted = value.attempted;
        if (
          count(value.httpStatus) &&
          value.httpStatus >= 100 &&
          value.httpStatus <= 599
        )
          safe.httpStatus = value.httpStatus;
        if (value.errorCode)
          safe.errorCode = loanTelemetryErrorCode({ code: value.errorCode });
        const key = `${safe.purpose}:${safe.status}`;
        if (safe.attempted === false) metrics.quotaDeniedCalls++;
        else {
          metrics.providerCalls[key] = (metrics.providerCalls[key] ?? 0) + 1;
          if (actual) {
            metrics.inputTokens += actual.inputTokens;
            metrics.outputTokens += actual.outputTokens;
            metrics.cachedInputTokens += actual.cachedInputTokens;
          } else metrics.usageMissingCalls++;
          if (safe.estimatedCostUsd !== null) {
            metrics.estimatedCostUsd += safe.estimatedCostUsd;
            metrics.pricedCalls++;
          } else metrics.unpricedCalls++;
        }
        quiet(() => options.sink.observeProviderCall(safe));
        const span = spanFor(scope, "loan.provider_call", start);
        span?.setAttributes({
          "loan.purpose": safe.purpose,
          "gen_ai.provider.name": safe.provider,
          "gen_ai.request.model": safe.model,
          "loan.outcome": safe.status,
          "loan.physical_call_id": safe.physicalCallId,
        });
        if (actual)
          span?.setAttributes({
            "gen_ai.usage.input_tokens": actual.inputTokens,
            "gen_ai.usage.output_tokens": actual.outputTokens,
            "loan.cached_input_tokens": actual.cachedInputTokens,
          });
        if (safe.errorCode)
          span?.setAttribute("loan.error_code", safe.errorCode);
        if (safe.httpStatus)
          span?.setAttribute("http.response.status_code", safe.httpStatus);
        if (safe.status === "failed")
          span?.setStatus({ code: SpanStatusCode.ERROR });
        span?.end(finish);
      });
    },
    snapshot() {
      return structuredClone(metrics);
    },
    async flush() {
      await bounded(async () => {
        await Promise.allSettled([
          Promise.resolve().then(() => options.sink.flush()),
          Promise.resolve().then(() => provider?.forceFlush()),
        ]);
      }, timeout);
    },
    async shutdown() {
      await bounded(async () => {
        await Promise.allSettled([
          Promise.resolve().then(() => options.sink.flush()),
          Promise.resolve().then(() => provider?.shutdown()),
        ]);
      }, timeout);
    },
  };
  return runtime;
}

/** Observe each physical Responses request before business-output validation.
 * The body is inspected only for numeric usage; it is never forwarded/stored. */
export async function observeLoanResponsesRequest(
  telemetry: LoanTelemetrySink,
  metadata: Pick<
    LoanProviderCallObservation,
    "model" | "purpose" | "businessRound" | "repairAttempt"
  >,
  request: () => Promise<Response>,
  read: (response: Response) => Promise<unknown>,
): Promise<unknown> {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const physicalCallId = randomUUID();
  let httpStatus: number | undefined;
  const emit = (body: unknown, error?: unknown) => {
    const object =
      body && typeof body === "object"
        ? (body as Record<string, unknown>)
        : undefined;
    const raw = object?.["usage"];
    const source =
      raw && typeof raw === "object"
        ? (raw as Record<string, unknown>)
        : undefined;
    const details = source?.["input_tokens_details"];
    const cached =
      details && typeof details === "object" && "cached_tokens" in details
        ? details.cached_tokens
        : undefined;
    const actual =
      source &&
      count(source["input_tokens"]) &&
      count(source["output_tokens"]) &&
      count(cached)
        ? usage({
            inputTokens: source["input_tokens"],
            outputTokens: source["output_tokens"],
            cachedInputTokens: cached,
          })
        : null;
    const errorObject =
      error && typeof error === "object"
        ? (error as Record<string, unknown>)
        : undefined;
    const status =
      httpStatus ??
      loanProviderDispatchEvidence(error)?.httpStatus ??
      (count(errorObject?.["httpStatus"])
        ? errorObject["httpStatus"]
        : undefined);
    const attempted =
      loanProviderDispatchEvidence(error)?.attempted ??
      (errorObject?.["providerAttempted"] !== false &&
        errorObject?.["code"] !== "LOAN_PROVIDER_REQUEST_TOO_LARGE");
    quiet(() =>
      telemetry.observeProviderCall({
        ...metadata,
        provider: "openai",
        physicalCallId,
        status:
          status === 429 || errorObject?.["code"] === "LOAN_PROVIDER_THROTTLED"
            ? "throttled"
            : error
              ? status || !attempted
                ? "failed"
                : "unknown"
              : object?.["status"] === "completed"
                ? "succeeded"
                : "failed",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        usage: actual,
        estimatedCostUsd: null,
        attempted,
        ...(status !== undefined ? { httpStatus: status } : {}),
        ...(error ? { errorCode: loanTelemetryErrorCode(error) } : {}),
      }),
    );
  };
  try {
    const response = await request();
    httpStatus = response.status;
    const body = await read(response);
    emit(body);
    return body;
  } catch (error) {
    emit(undefined, error);
    throw error;
  }
}
