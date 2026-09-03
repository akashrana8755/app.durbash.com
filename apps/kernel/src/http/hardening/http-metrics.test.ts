import { describe, expect, it } from "vitest";

import {
  HttpMetricsCollector,
  normalizeHttpRouteTemplate,
} from "./http-metrics.js";

describe("HttpMetricsCollector", () => {
  it("records normalized route, status, and cumulative latency buckets", () => {
    const metrics = new HttpMetricsCollector({
      latencyBucketsMs: [10, 50],
    });
    metrics.registerRoute("/v1/contacts/:contactId");

    metrics.observe({
      method: "get",
      routeTemplate: "/v1/contacts/:contactId",
      statusCode: 200,
      durationMs: 25,
    });

    const snapshot = metrics.prometheusSnapshot();
    const labels =
      'method="GET",route="/v1/contacts/:param",status_class="2xx",status_code="200"';
    expect(snapshot).toContain(`durbash_http_requests_total{${labels}} 1`);
    expect(snapshot).toContain(
      `durbash_http_request_duration_seconds_bucket{${labels},le="0.01"} 0`,
    );
    expect(snapshot).toContain(
      `durbash_http_request_duration_seconds_bucket{${labels},le="0.05"} 1`,
    );
    expect(snapshot).toContain(
      `durbash_http_request_duration_seconds_bucket{${labels},le="+Inf"} 1`,
    );
    expect(snapshot).toContain(
      `durbash_http_request_duration_seconds_sum{${labels}} 0.025`,
    );
  });

  it("never labels with raw URLs, query values, or unregistered paths", () => {
    const metrics = new HttpMetricsCollector();
    metrics.registerRoute("/v1/contacts/:contactId");
    const secretCanary = "SECRET_CONTACT_2cc45eb9";

    metrics.observe({
      method: "GET",
      routeTemplate: `/v1/contacts/${secretCanary}?token=${secretCanary}`,
      statusCode: 404,
      durationMs: 1,
    });

    const snapshot = metrics.prometheusSnapshot();
    expect(snapshot).not.toContain(secretCanary);
    expect(snapshot).not.toContain("token=");
    expect(snapshot).toContain('route="unmatched"');
  });

  it("caps route and metric-series cardinality", () => {
    const metrics = new HttpMetricsCollector({ maxRoutes: 1, maxSeries: 2 });

    expect(metrics.registerRoute("/first")).toBe("/first");
    expect(metrics.registerRoute("/second")).toBe("overflow");
    metrics.observe({
      method: "GET",
      routeTemplate: "/first",
      statusCode: 200,
      durationMs: 1,
    });
    metrics.observe({
      method: "POST",
      routeTemplate: "/first",
      statusCode: 201,
      durationMs: 2,
    });
    metrics.observe({
      method: "DELETE",
      routeTemplate: "/first",
      statusCode: 204,
      durationMs: 3,
    });

    expect(metrics.registeredRouteCount).toBe(1);
    expect(metrics.seriesCount).toBe(2);
    expect(metrics.prometheusSnapshot()).toContain('route="overflow"');
  });

  it("removes parameter names, queries, and fragments from templates", () => {
    expect(
      normalizeHttpRouteTemplate(
        "/v1/workspaces/:workspaceId/contacts/{contactId}?debug=true#trace",
      ),
    ).toBe("/v1/workspaces/:param/contacts/:param");
  });
});
