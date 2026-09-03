import { describe, expect, it } from "vitest";

import { assertSafeResetTarget } from "./reset-safety.js";

describe("database reset safety", () => {
  it("accepts the explicit local migrator target", () => {
    expect(() =>
      assertSafeResetTarget(
        "postgres://durbash_migrator:local@127.0.0.1:5432/durbash",
      ),
    ).not.toThrow();
  });

  it.each([
    "postgres://durbash_migrator:local@db.example.com:5432/durbash",
    "postgres://durbash_migrator:local@localhost:5432/another_database",
    "postgres://postgres:local@localhost:5432/durbash",
    "postgres://durbash_migrator:local@localhost:5432/durbash?host=evil.example",
    "postgres://durbash_migrator:local@localhost:5432/durbash?database=production",
  ])("rejects an unsafe or overridden target: %s", (databaseUrl) => {
    expect(() => assertSafeResetTarget(databaseUrl)).toThrow(
      /restricted to the loopback durbash database/,
    );
  });
});
