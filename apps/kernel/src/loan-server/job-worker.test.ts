import { afterEach, describe, expect, it, vi } from "vitest";
import { LoanJobWorker } from "./job-worker.js";

const flush = async () => {
  for (let index = 0; index < 12; index++) await Promise.resolve();
};
afterEach(() => vi.useRealTimers());

describe("bounded loan job worker", () => {
  it("limits simultaneous jobs and refills freed slots without waiting for another poll", async () => {
    vi.useFakeTimers();
    let started = 0,
      active = 0,
      maximum = 0;
    const pending: (() => void)[] = [];
    const worker = new LoanJobWorker({
      concurrency: 3,
      pollMs: 1000,
      runOne: async () => {
        if (started >= 7) return false;
        started++;
        maximum = Math.max(maximum, ++active);
        await new Promise<void>((resolve) => pending.push(resolve));
        active--;
        return true;
      },
    });
    worker.start();
    await flush();
    expect(started).toBe(3);
    for (let index = 0; index < 10; index++) worker.wake();
    await flush();
    expect(started).toBe(3);
    pending.shift()!();
    await flush();
    expect(started).toBe(4);
    while (pending.length) {
      pending.splice(0).forEach((finish) => finish());
      await flush();
    }
    expect(maximum).toBe(3);
    expect(worker.snapshot()).toEqual({
      concurrency: 3,
      active: 0,
      completed: 7,
      errors: 0,
    });
    await worker.close();
  });

  it("drains in-flight work and never claims new work after shutdown starts", async () => {
    vi.useFakeTimers();
    const pending: (() => void)[] = [];
    const runOne = vi.fn(async () => {
      await new Promise<void>((resolve) => pending.push(resolve));
      return true;
    });
    const worker = new LoanJobWorker({ concurrency: 2, pollMs: 1000, runOne });
    worker.start();
    await flush();
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    worker.wake();
    await vi.advanceTimersByTimeAsync(5000);
    expect(closed).toBe(false);
    expect(runOne).toHaveBeenCalledTimes(2);
    pending.splice(0).forEach((finish) => finish());
    await closing;
    expect(worker.snapshot().completed).toBe(2);
    worker.start();
    worker.wake();
    await flush();
    expect(runOne).toHaveBeenCalledTimes(2);
    await worker.close();
  });

  it("recovers on the next poll after job and observer failures without spinning", async () => {
    vi.useFakeTimers();
    const onError = vi.fn(() => {
      throw new Error("observer failed");
    });
    const runOne = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const worker = new LoanJobWorker({
      concurrency: 1,
      pollMs: 1000,
      runOne,
      onError,
    });
    worker.start();
    await flush();
    expect(worker.snapshot()).toMatchObject({
      active: 0,
      errors: 1,
      completed: 0,
    });
    expect(runOne).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runOne).toHaveBeenCalledTimes(3);
    expect(worker.snapshot()).toMatchObject({
      active: 0,
      errors: 1,
      completed: 1,
    });
    await worker.close();
  });

  it.each([
    { concurrency: 0, pollMs: 1000 },
    { concurrency: 33, pollMs: 1000 },
    { concurrency: 1.5, pollMs: 1000 },
    { concurrency: 1, pollMs: 99 },
  ])("rejects invalid bounds %j", (options) => {
    expect(
      () => new LoanJobWorker({ ...options, runOne: async () => false }),
    ).toThrow("Invalid loan worker configuration");
  });
});
