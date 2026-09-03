import { describe, expect, it } from "vitest";

import {
  ApplicationFailure,
  canonicalJson,
  containsCanary,
  isPropertyReference,
  redact,
  workspaceId,
} from "./index.js";

describe("shared foundation", () => {
  it("canonicalizes object keys recursively", () => {
    expect(canonicalJson({ z: 1, a: { y: 2, b: 3 } })).toBe(
      '{"a":{"b":3,"y":2},"z":1}',
    );
  });

  it("validates branded UUID identifiers", () => {
    expect(workspaceId("00000000-0000-7000-8000-000000000001")).toBe(
      "00000000-0000-7000-8000-000000000001",
    );
    expect(() => workspaceId("workspace-a")).toThrow(ApplicationFailure);
  });

  it("uses one fail-closed property-reference grammar", () => {
    expect(isPropertyReference("WT-102")).toBe(true);
    expect(isPropertyReference("A1-123")).toBe(false);
    expect(isPropertyReference("W-123")).toBe(false);
    expect(isPropertyReference("WT-12345678901")).toBe(false);
  });

  it("redacts nested sensitive values and remains idempotent", () => {
    const canary = "ONLY_SECRET_CANARY";
    const first = redact({
      requestId: "safe",
      headers: { Authorization: canary },
      nested: [{ database_url: canary }],
    });
    const second = redact(first);

    expect(first).toEqual(second);
    expect(containsCanary(first, canary)).toBe(false);
    expect(first).toMatchObject({ requestId: "safe" });
  });
});
