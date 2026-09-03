import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applicationFailure, requestId, traceId } from "@durbash/shared";

import { installErrorHandler } from "./error-handler.js";

describe("HTTP error handler", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest("actor", null);
    app.decorateRequest(
      "durbashRequestId",
      requestId("00000000-0000-7000-8000-000000000991"),
    );
    app.decorateRequest(
      "durbashTraceId",
      traceId("00000000-0000-7000-8000-000000000992"),
    );
    installErrorHandler(app);
    app.get("/limited", async () => {
      throw applicationFailure({
        code: "RATE_LIMIT_EXCEEDED",
        category: "RATE_LIMIT",
        retryable: true,
        safeMessage: "The request rate limit was exceeded",
        details: { retryAfterSeconds: 7 },
      });
    });
    app.get("/authenticated", async () => {
      throw applicationFailure({
        code: "AUTHENTICATION_REQUIRED",
        category: "AUTHENTICATION",
        retryable: false,
        safeMessage: "A valid bearer credential is required",
      });
    });
    await app.ready();
  });

  afterEach(async () => app.close());

  it("maps rate limits to 429 with a bounded retry hint", async () => {
    const response = await app.inject({ method: "GET", url: "/limited" });
    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("7");
    expect(response.json()).toMatchObject({
      error: { code: "RATE_LIMIT_EXCEEDED", retryable: true },
    });
  });

  it("adds a Bearer challenge and gives unknown routes a closed code", async () => {
    const [unauthenticated, missing] = await Promise.all([
      app.inject({ method: "GET", url: "/authenticated" }),
      app.inject({ method: "GET", url: "/missing" }),
    ]);
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.headers["www-authenticate"]).toBe(
      'Bearer realm="durbash-kernel"',
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({
      error: { code: "ROUTE_NOT_FOUND", retryable: false },
    });
  });
});
