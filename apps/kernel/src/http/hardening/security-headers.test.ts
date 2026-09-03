import { describe, expect, it } from "vitest";

import {
  applySecurityHeaders,
  DEFAULT_API_SECURITY_HEADERS,
  securityHeaders,
} from "./security-headers.js";

describe("API security headers", () => {
  it("applies restrictive, cache-safe defaults without dynamic values", () => {
    const applied = new Map<string, string>();

    applySecurityHeaders({
      header(name, value) {
        applied.set(name, value);
      },
    });

    expect(Object.fromEntries(applied)).toEqual(DEFAULT_API_SECURITY_HEADERS);
    expect(applied.get("cache-control")).toBe("no-store");
    expect(applied.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(applied.get("x-content-type-options")).toBe("nosniff");
  });

  it("adds HSTS only when the trusted HTTPS layer selects it", () => {
    expect(securityHeaders()).not.toHaveProperty("strict-transport-security");
    expect(
      securityHeaders({ includeStrictTransportSecurity: true }),
    ).toHaveProperty(
      "strict-transport-security",
      "max-age=31536000; includeSubDomains",
    );
  });
});
