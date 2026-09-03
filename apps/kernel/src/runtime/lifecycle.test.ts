import { describe, expect, it } from "vitest";

import {
  RuntimeLifecycle,
  RuntimeLifecycleTransitionError,
} from "./lifecycle.js";

describe("RuntimeLifecycle", () => {
  it("moves through startup, readiness, drain, and stop explicitly", () => {
    const lifecycle = new RuntimeLifecycle();

    expect(lifecycle.readiness()).toEqual({
      state: "STARTING",
      live: true,
      ready: false,
      acceptingRequests: false,
    });
    expect(lifecycle.markReady()).toEqual({
      state: "READY",
      live: true,
      ready: true,
      acceptingRequests: true,
    });
    expect(lifecycle.beginDrain()).toEqual({
      state: "DRAINING",
      live: true,
      ready: false,
      acceptingRequests: false,
    });
    expect(lifecycle.markStopped()).toEqual({
      state: "STOPPED",
      live: false,
      ready: false,
      acceptingRequests: false,
    });
  });

  it("allows failure from every active state and keeps terminal calls idempotent", () => {
    const starting = new RuntimeLifecycle();
    const ready = new RuntimeLifecycle();
    const draining = new RuntimeLifecycle();

    ready.markReady();
    draining.markReady();
    draining.beginDrain();

    expect(starting.markFailed().state).toBe("FAILED");
    expect(ready.markFailed().state).toBe("FAILED");
    expect(draining.markFailed().state).toBe("FAILED");
    expect(draining.markFailed().state).toBe("FAILED");
  });

  it("rejects skipped and post-terminal transitions", () => {
    const lifecycle = new RuntimeLifecycle();

    expect(() => lifecycle.beginDrain()).toThrow(
      RuntimeLifecycleTransitionError,
    );

    lifecycle.markReady();
    lifecycle.beginDrain();
    lifecycle.markStopped();

    expect(() => lifecycle.markFailed()).toThrowError(
      "Invalid runtime lifecycle transition: STOPPED -> FAILED",
    );
  });
});
