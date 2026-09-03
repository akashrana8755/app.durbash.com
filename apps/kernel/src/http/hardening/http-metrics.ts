import type {
  onRequestAbortHookHandler,
  onRequestHookHandler,
  onResponseHookHandler,
  onRouteHookHandler,
  onTimeoutHookHandler,
} from "fastify";

const KNOWN_METHODS = new Set([
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
]);
const UNMATCHED_ROUTE = "unmatched";
const OVERFLOW_ROUTE = "overflow";
const OTHER_METHOD = "OTHER";
const OTHER_STATUS = "other";
const DEFAULT_LATENCY_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
];

interface MetricLabels {
  readonly method: string;
  readonly route: string;
  readonly statusClass: string;
  readonly statusCode: string;
}

interface MetricSeries {
  readonly labels: MetricLabels;
  readonly latencyBucketCounts: number[];
  latencySumMs: number;
  requests: number;
}

export interface HttpMetricObservation {
  readonly method: string;
  /** A registered route template such as `/v1/contacts/:contactId`. */
  readonly routeTemplate?: string;
  readonly statusCode: number;
  readonly durationMs: number;
}

export interface HttpMetricsOptions {
  readonly latencyBucketsMs?: readonly number[];
  readonly maxRoutes?: number;
  /** Includes one reserved overflow series. */
  readonly maxSeries?: number;
}

export interface HttpMetricsHooks {
  readonly onRoute: onRouteHookHandler;
  readonly onRequest: onRequestHookHandler;
  readonly onResponse: onResponseHookHandler;
  readonly onTimeout: onTimeoutHookHandler;
  readonly onRequestAbort: onRequestAbortHookHandler;
}

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }

  return value;
}

function normalizeMethod(method: string): string {
  const normalized = method.toUpperCase();
  return KNOWN_METHODS.has(normalized) ? normalized : OTHER_METHOD;
}

function normalizeStatus(statusCode: number): {
  readonly statusClass: string;
  readonly statusCode: string;
} {
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    return { statusClass: OTHER_STATUS, statusCode: OTHER_STATUS };
  }

  return {
    statusClass: `${Math.floor(statusCode / 100)}xx`,
    statusCode: String(statusCode),
  };
}

/**
 * Canonicalizes route templates and deliberately discards parameter names.
 * Query strings and fragments are never part of a metric label.
 */
export function normalizeHttpRouteTemplate(routeTemplate: string): string {
  const path = routeTemplate.split(/[?#]/u, 1)[0];
  if (path === undefined || !path.startsWith("/")) {
    return UNMATCHED_ROUTE;
  }

  if (path === "/") {
    return path;
  }

  const segments = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      if (
        segment === "*" ||
        segment.startsWith(":") ||
        segment.startsWith("{")
      ) {
        return ":param";
      }

      return /^[A-Za-z][A-Za-z0-9._~-]{0,63}$/u.test(segment)
        ? segment
        : ":param";
    });

  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

function incrementSaturated(value: number): number {
  return value < Number.MAX_SAFE_INTEGER ? value + 1 : value;
}

function addSaturated(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function escapePrometheusLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll('"', '\\"');
}

function renderLabels(labels: MetricLabels, le?: string): string {
  const entries: [string, string][] = [
    ["method", labels.method],
    ["route", labels.route],
    ["status_class", labels.statusClass],
    ["status_code", labels.statusCode],
  ];
  if (le !== undefined) {
    entries.push(["le", le]);
  }

  return entries
    .map(([name, value]) => `${name}="${escapePrometheusLabel(value)}"`)
    .join(",");
}

function seriesKey(labels: MetricLabels): string {
  return JSON.stringify([
    labels.method,
    labels.route,
    labels.statusClass,
    labels.statusCode,
  ]);
}

function validateBuckets(input: readonly number[]): readonly number[] {
  const buckets = [...input];
  if (
    buckets.length === 0 ||
    buckets.some((value) => !Number.isFinite(value) || value <= 0)
  ) {
    throw new RangeError(
      "latencyBucketsMs must contain positive finite values",
    );
  }

  buckets.sort((left, right) => left - right);
  if (new Set(buckets).size !== buckets.length) {
    throw new RangeError("latencyBucketsMs must not contain duplicates");
  }

  return buckets;
}

/**
 * A dependency-free HTTP metrics collector. Routes must be registered from the
 * router; observations for request URLs or unknown routes collapse to one
 * `unmatched` label, preventing attacker-controlled cardinality.
 */
export class HttpMetricsCollector {
  readonly #latencyBucketsMs: readonly number[];
  readonly #maxRoutes: number;
  readonly #maxSeries: number;
  readonly #registeredRoutes = new Set<string>();
  readonly #series = new Map<string, MetricSeries>();

  constructor(options: HttpMetricsOptions = {}) {
    this.#latencyBucketsMs = validateBuckets(
      options.latencyBucketsMs ?? DEFAULT_LATENCY_BUCKETS_MS,
    );
    this.#maxRoutes = positiveSafeInteger(
      options.maxRoutes ?? 128,
      "maxRoutes",
    );
    this.#maxSeries = positiveSafeInteger(
      options.maxSeries ?? 1024,
      "maxSeries",
    );
  }

  get registeredRouteCount(): number {
    return this.#registeredRoutes.size;
  }

  get seriesCount(): number {
    return this.#series.size;
  }

  registerRoute(routeTemplate: string): string {
    const route = normalizeHttpRouteTemplate(routeTemplate);
    if (route === UNMATCHED_ROUTE || this.#registeredRoutes.has(route)) {
      return route;
    }

    if (this.#registeredRoutes.size >= this.#maxRoutes) {
      return OVERFLOW_ROUTE;
    }

    this.#registeredRoutes.add(route);
    return route;
  }

  observe(observation: HttpMetricObservation): void {
    if (
      !Number.isFinite(observation.durationMs) ||
      observation.durationMs < 0
    ) {
      throw new RangeError("durationMs must be a non-negative finite number");
    }

    const method = normalizeMethod(observation.method);
    const candidateRoute =
      observation.routeTemplate === undefined
        ? UNMATCHED_ROUTE
        : normalizeHttpRouteTemplate(observation.routeTemplate);
    const route = this.#registeredRoutes.has(candidateRoute)
      ? candidateRoute
      : UNMATCHED_ROUTE;
    const status = normalizeStatus(observation.statusCode);
    const labels: MetricLabels = {
      method,
      route,
      statusClass: status.statusClass,
      statusCode: status.statusCode,
    };
    const metricSeries = this.#getSeries(labels);

    metricSeries.requests = incrementSaturated(metricSeries.requests);
    metricSeries.latencySumMs = addSaturated(
      metricSeries.latencySumMs,
      observation.durationMs,
    );
    for (const [index, upperBound] of this.#latencyBucketsMs.entries()) {
      if (observation.durationMs <= upperBound) {
        const count = metricSeries.latencyBucketCounts[index];
        if (count !== undefined) {
          metricSeries.latencyBucketCounts[index] = incrementSaturated(count);
        }
      }
    }
  }

  prometheusSnapshot(): string {
    const lines = [
      "# HELP durbash_http_requests_total Completed HTTP requests.",
      "# TYPE durbash_http_requests_total counter",
    ];
    const sortedSeries = [...this.#series.values()].sort((left, right) =>
      seriesKey(left.labels).localeCompare(seriesKey(right.labels)),
    );

    for (const metricSeries of sortedSeries) {
      lines.push(
        `durbash_http_requests_total{${renderLabels(metricSeries.labels)}} ${metricSeries.requests}`,
      );
    }

    lines.push(
      "# HELP durbash_http_request_duration_seconds HTTP request latency.",
      "# TYPE durbash_http_request_duration_seconds histogram",
    );
    for (const metricSeries of sortedSeries) {
      for (const [index, upperBoundMs] of this.#latencyBucketsMs.entries()) {
        lines.push(
          `durbash_http_request_duration_seconds_bucket{${renderLabels(metricSeries.labels, String(upperBoundMs / 1000))}} ${metricSeries.latencyBucketCounts[index] ?? 0}`,
        );
      }
      lines.push(
        `durbash_http_request_duration_seconds_bucket{${renderLabels(metricSeries.labels, "+Inf")}} ${metricSeries.requests}`,
        `durbash_http_request_duration_seconds_sum{${renderLabels(metricSeries.labels)}} ${metricSeries.latencySumMs / 1000}`,
        `durbash_http_request_duration_seconds_count{${renderLabels(metricSeries.labels)}} ${metricSeries.requests}`,
      );
    }

    return `${lines.join("\n")}\n`;
  }

  #getSeries(labels: MetricLabels): MetricSeries {
    const key = seriesKey(labels);
    const existing = this.#series.get(key);
    if (existing !== undefined) {
      return existing;
    }

    // Reserve one of the bounded slots for all excess combinations.
    if (this.#series.size < this.#maxSeries - 1) {
      const created = this.#createSeries(labels);
      this.#series.set(key, created);
      return created;
    }

    const overflowLabels: MetricLabels = {
      method: OTHER_METHOD,
      route: OVERFLOW_ROUTE,
      statusClass: OTHER_STATUS,
      statusCode: OTHER_STATUS,
    };
    const overflowKey = seriesKey(overflowLabels);
    const overflow = this.#series.get(overflowKey);
    if (overflow !== undefined) {
      return overflow;
    }

    const created = this.#createSeries(overflowLabels);
    this.#series.set(overflowKey, created);
    return created;
  }

  #createSeries(labels: MetricLabels): MetricSeries {
    return {
      labels,
      latencyBucketCounts: this.#latencyBucketsMs.map(() => 0),
      latencySumMs: 0,
      requests: 0,
    };
  }
}

export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

export function createHttpMetricsHooks(
  collector: HttpMetricsCollector,
  now: () => number = () => performance.now(),
): HttpMetricsHooks {
  const startedAt = new WeakMap<object, number>();
  const finish = (
    request: {
      readonly method: string;
      readonly routeOptions: { readonly url: string | undefined };
    },
    statusCode: number,
  ): void => {
    const start = startedAt.get(request);
    if (start === undefined) {
      return;
    }

    startedAt.delete(request);
    const routeTemplate = request.routeOptions.url;
    collector.observe({
      method: request.method,
      ...(routeTemplate === undefined ? {} : { routeTemplate }),
      statusCode,
      durationMs: Math.max(0, now() - start),
    });
  };

  return {
    onRoute(options) {
      collector.registerRoute(options.url);
    },
    onRequest(request, _reply, done) {
      startedAt.set(request, now());
      done();
    },
    onResponse(request, reply, done) {
      finish(request, reply.statusCode);
      done();
    },
    onTimeout(request, _reply, done) {
      finish(request, 504);
      done();
    },
    onRequestAbort(request, done) {
      finish(request, 499);
      done();
    },
  };
}
