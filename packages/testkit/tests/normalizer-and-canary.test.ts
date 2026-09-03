import { describe, expect, it } from "vitest";

import {
  CanaryRegistry,
  assertNoCanaryLeaks,
  canonicalStringify,
  collectCanaryLeaks,
  normalizeCanonical,
} from "../src/index.js";

describe("canonical normalization and canaries", () => {
  it("sorts keys and redacts sensitive fields and canary values", () => {
    const canaries = new CanaryRegistry("redaction");
    const token = canaries.issue("customer-email");

    expect(normalizeCanonical({ z: 1, password: "secret", a: token })).toEqual({
      a: "[REDACTED_CANARY]",
      password: "[REDACTED]",
      z: 1,
    });
    expect(canonicalStringify({ z: 1, a: 2 })).toBe('{"a":2,"z":1}');
  });

  it("normalizes dynamic identifiers while preserving repeated identity", () => {
    const id = "00000000-0000-7000-8000-000000000123";
    const normalized = normalizeCanonical(
      { first: id, nested: `${id} at 2025-01-01T00:00:00.000Z` },
      { normalizeIds: true, normalizeTimestamps: true },
    );

    expect(normalized).toEqual({
      first: "<uuid:1>",
      nested: "<uuid:1> at <timestamp>",
    });
  });

  it("finds canary paths and rejects leaks", () => {
    const canaries = new CanaryRegistry();
    const token = canaries.issue("secret");
    const value = { nested: [{ safe: true }, { leaked: `prefix ${token}` }] };

    expect(collectCanaryLeaks(value, canaries.tokens)).toEqual([
      { path: "/nested/1/leaked", token },
    ]);
    expect(() => canaries.assertNoLeaks(value)).toThrow(/Canary leak/);
    expect(() => assertNoCanaryLeaks({ safe: true })).not.toThrow();
  });
});
