import { describe, expect, it } from "vitest";

import {
  FakeClock,
  SeededRandomSource,
  SequenceIdGenerator,
} from "../src/index.js";

describe("deterministic primitives", () => {
  it("controls time without sharing mutable Date objects", async () => {
    const clock = new FakeClock("2025-01-02T03:04:05.000Z");
    const first = clock.now();
    first.setUTCFullYear(1999);

    expect(clock.nowIso()).toBe("2025-01-02T03:04:05.000Z");
    await clock.sleep(1_500);
    expect(clock.nowIso()).toBe("2025-01-02T03:04:06.500Z");
    expect(() => clock.advanceBy(-1)).toThrow(RangeError);
  });

  it("emits deterministic, valid UUID-like sequence IDs", () => {
    const ids = new SequenceIdGenerator(1);

    expect(ids.peek()).toBe("00000000-0000-7000-8000-000000000001");
    expect(ids.next()).toBe("00000000-0000-7000-8000-000000000001");
    expect(ids.generate()).toBe("00000000-0000-7000-8000-000000000002");
    expect(ids.nextId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("replays the same pseudo-random sequence", () => {
    const left = new SeededRandomSource("phase-0");
    const right = new SeededRandomSource("phase-0");
    const leftValues = Array.from({ length: 5 }, () => left.next());
    const rightValues = Array.from({ length: 5 }, () => right.next());

    expect(leftValues).toEqual(rightValues);
    expect(new Set(leftValues).size).toBeGreaterThan(1);
    left.reset();
    expect(left.next()).toBe(leftValues[0]);
  });
});
