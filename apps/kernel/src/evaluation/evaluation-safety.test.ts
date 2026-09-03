import { describe, expect, it, vi } from "vitest";

import {
  assertSafeEvaluationDatabaseTopology,
  assertSafeEvaluationTarget,
  authorizeKernelEvaluation,
  authorizedEvaluationDatabaseUrl,
} from "./evaluation-safety.js";

const localEvaluationUrl =
  "postgres://durbash_migrator:local@localhost:5432/durbash";

describe("kernel evaluation mutation safety", () => {
  it("requires a test-only explicit opt-in and dedicated URL", () => {
    const authorization = authorizeKernelEvaluation({
      NODE_ENV: "test",
      ALLOW_KERNEL_EVALUATION_MUTATIONS: "true",
      EVALUATION_DATABASE_URL: localEvaluationUrl,
    });
    expect(authorizedEvaluationDatabaseUrl(authorization)).toBe(
      localEvaluationUrl,
    );
  });

  it.each([
    {},
    { NODE_ENV: "development", ALLOW_KERNEL_EVALUATION_MUTATIONS: "true" },
    { NODE_ENV: "test", ALLOW_KERNEL_EVALUATION_MUTATIONS: "false" },
    { NODE_ENV: "test", ALLOW_KERNEL_EVALUATION_MUTATIONS: "true" },
  ])("rejects missing or unsafe mutation authorization: %o", (env) => {
    expect(() => authorizeKernelEvaluation(env)).toThrow(
      /Kernel evaluation requires/,
    );
  });

  it.each([
    "postgres://durbash_migrator:local@db.example.com:5432/durbash",
    "postgres://durbash_migrator:local@localhost:5432/another_database",
    "postgres://postgres:local@localhost:5432/durbash",
    "postgres://durbash_migrator:local@localhost:5432/durbash?host=evil.example",
    "postgres://durbash_migrator:local@localhost:5432/durbash?database=production",
  ])("rejects an unsafe or overridden target: %s", (databaseUrl) => {
    expect(() => assertSafeEvaluationTarget(databaseUrl)).toThrow(
      /query-override-free loopback durbash URL/,
    );
  });

  it("accepts role-specific URLs for one exact loopback target", () => {
    expect(() =>
      assertSafeEvaluationDatabaseTopology({
        applicationUrl: "postgres://durbash_app:local@localhost:5432/durbash",
        evaluationUrl:
          "postgres://durbash_migrator:local@localhost:5432/durbash",
        migrationUrl:
          "postgres://durbash_migrator:local@localhost:5432/durbash",
        workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
      }),
    ).not.toThrow();
  });

  it.each([
    {
      applicationUrl:
        "postgres://durbash_app:local@db.example.com:5432/durbash",
      workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
    },
    {
      applicationUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
      workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
    },
    {
      applicationUrl: "postgres://durbash_app:local@localhost:5433/durbash",
      workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
    },
    {
      applicationUrl: "postgres://durbash_app:local@localhost:5432/durbash",
      workerUrl:
        "postgres://durbash_worker:local@localhost:5432/durbash?host=evil.example",
    },
    {
      applicationUrl: "postgres://durbash_app:local@127.0.0.1:5432/durbash",
      workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
    },
    {
      applicationUrl: "postgres://durbash_app:local@localhost/durbash",
      workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
    },
  ])(
    "rejects an unsafe or mismatched runtime database topology: %o",
    ({ applicationUrl, workerUrl }) => {
      expect(() =>
        assertSafeEvaluationDatabaseTopology({
          applicationUrl,
          evaluationUrl: localEvaluationUrl,
          migrationUrl: localEvaluationUrl,
          workerUrl,
        }),
      ).toThrow(/Kernel evaluation requires/);
    },
  );

  it("rejects an omitted port even when PGPORT supplies an ambient fallback", () => {
    vi.stubEnv("PGPORT", "6543");
    try {
      expect(() =>
        assertSafeEvaluationDatabaseTopology({
          applicationUrl: "postgres://durbash_app:local@localhost/durbash",
          evaluationUrl: localEvaluationUrl,
          migrationUrl: localEvaluationUrl,
          workerUrl: "postgres://durbash_worker:local@localhost:5432/durbash",
        }),
      ).toThrow(/Kernel evaluation requires/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
