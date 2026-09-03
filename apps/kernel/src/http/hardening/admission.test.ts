import { describe, expect, it } from "vitest";
import Fastify from "fastify";

import {
  ConcurrentRequestAdmission,
  createAdmissionHooks,
  REQUEST_CAPACITY_ERROR_CODE,
} from "./admission.js";

describe("ConcurrentRequestAdmission", () => {
  it("rejects above capacity with structured 429 semantics", () => {
    const admission = new ConcurrentRequestAdmission(2, 3);
    const first = admission.tryAcquire();
    const second = admission.tryAcquire();
    const rejected = admission.tryAcquire();

    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    expect(rejected).toEqual({
      accepted: false,
      statusCode: 429,
      retryAfterSeconds: 3,
      error: {
        code: REQUEST_CAPACITY_ERROR_CODE,
        message: "Server request capacity is temporarily exhausted",
        retryable: true,
      },
    });
    expect(admission.snapshot()).toEqual({
      active: 2,
      available: 0,
      limit: 2,
      rejectedTotal: 1,
    });
  });

  it("releases each lease once and makes capacity reusable", () => {
    const admission = new ConcurrentRequestAdmission(1);
    const first = admission.tryAcquire();

    expect(first.accepted).toBe(true);
    if (!first.accepted) {
      throw new Error("expected the first request to be admitted");
    }

    expect(first.lease.release()).toBe(true);
    expect(first.lease.release()).toBe(false);
    expect(admission.snapshot().active).toBe(0);
    expect(admission.tryAcquire().accepted).toBe(true);
  });

  it("rejects invalid limits before serving traffic", () => {
    expect(() => new ConcurrentRequestAdmission(0)).toThrow(RangeError);
    expect(() => new ConcurrentRequestAdmission(1, 0)).toThrow(RangeError);
  });

  it("rejects concurrent Fastify work and releases capacity after response", async () => {
    const app = Fastify({ logger: false });
    const admission = new ConcurrentRequestAdmission(1, 2);
    const hooks = createAdmissionHooks(admission);
    app.addHook("onRequest", hooks.onRequest);
    app.addHook("onResponse", hooks.onResponse);
    app.addHook("onTimeout", hooks.onTimeout);
    app.addHook("onRequestAbort", hooks.onRequestAbort);

    let release!: () => void;
    let entered!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.get("/held", async () => {
      entered();
      await held;
      return { ok: true };
    });
    await app.ready();

    try {
      const first = app.inject({ method: "GET", url: "/held" });
      await handlerEntered;
      const rejected = await app.inject({ method: "GET", url: "/held" });
      expect(rejected.statusCode).toBe(429);
      expect(rejected.headers["retry-after"]).toBe("2");
      expect(rejected.json()).toMatchObject({
        error: { code: REQUEST_CAPACITY_ERROR_CODE, retryable: true },
      });

      release();
      await expect(first).resolves.toMatchObject({ statusCode: 200 });
      await expect(
        app.inject({ method: "GET", url: "/held" }),
      ).resolves.toMatchObject({ statusCode: 200 });
    } finally {
      release();
      await app.close();
    }
  });

  it("can reserve health probes outside the business-work bulkhead", async () => {
    const app = Fastify({ logger: false });
    const admission = new ConcurrentRequestAdmission(1);
    const hooks = createAdmissionHooks(
      admission,
      (request) => request.routeOptions.url !== "/health/live",
    );
    app.addHook("onRequest", hooks.onRequest);
    app.addHook("onResponse", hooks.onResponse);
    app.addHook("onTimeout", hooks.onTimeout);
    app.addHook("onRequestAbort", hooks.onRequestAbort);

    let release!: () => void;
    let entered!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.get("/held", async () => {
      entered();
      await held;
      return { ok: true };
    });
    app.get("/health/live", async () => ({ status: "live" }));
    await app.ready();

    try {
      const business = app.inject({ method: "GET", url: "/held" });
      await handlerEntered;
      await expect(
        app.inject({ method: "GET", url: "/health/live" }),
      ).resolves.toMatchObject({ statusCode: 200 });
      expect(admission.snapshot().active).toBe(1);
      release();
      await expect(business).resolves.toMatchObject({ statusCode: 200 });
    } finally {
      release();
      await app.close();
    }
  });
});
