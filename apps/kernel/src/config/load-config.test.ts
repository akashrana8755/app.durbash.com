import { describe, expect, it } from "vitest";

import {
  loadConfig,
  loadRuntimeConfig,
  loadRuntimeConfigForMode,
} from "./load-config.js";

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://app:test@localhost:5432/test",
  WORKER_DATABASE_URL: "postgres://worker:test@localhost:5432/test",
  MIGRATION_DATABASE_URL: "postgres://migrator:test@localhost:5432/test",
  DEV_JWT_SECRET: "a-test-secret-that-is-at-least-32-bytes",
};

describe("loadConfig", () => {
  it("loads safe Phase 0 defaults", () => {
    const config = loadConfig(validEnv);
    expect(config.repository).toBe("postgres");
    expect(config.llm).toEqual({
      provider: "fake",
      model: "scripted-phase1",
      invocationTimeoutMs: 5000,
      leaseSafetyMarginMs: 250,
      maxRequestBytes: 262_144,
      maxResponseBytes: 65_536,
      retryBackoffMs: 100,
      maxProviderInvocationIdLength: 256,
      maxToolDefinitions: 16,
      maxToolCallsPerResponse: 1,
      maxToolArgumentsBytes: 8192,
      maxFinalResponseBytes: 32_768,
    });
    expect(config.database.poolMax).toBe(10);
    expect(config.http).toMatchObject({
      bodyLimitBytes: 1_048_576,
      requestTimeoutMs: 15_000,
      maxConcurrentRequests: 100,
    });
    expect(config.runtime.shutdownTimeoutMs).toBe(35_000);
    expect(Object.isFrozen(config.http)).toBe(true);
    expect(config.pagination).toEqual({
      cursorSecret: "local-only-cursor-signing-secret-change-me",
      previousCursorSecret: null,
    });
    expect(Object.isFrozen(config.pagination)).toBe(true);
  });

  it("rejects an in-memory runtime repository", () => {
    expect(() =>
      loadConfig({ ...validEnv, KERNEL_REPOSITORY: "memory" }),
    ).toThrow(/repository/);
  });

  it("rejects Phase 0 production boot", () => {
    expect(() =>
      loadConfig({
        ...validEnv,
        NODE_ENV: "production",
        API_CURSOR_SECRET: "production-test-cursor-secret-at-least-32-bytes",
      }),
    ).toThrow(/production boot is disabled/);
  });

  it("rejects invalid integer values", () => {
    expect(() => loadConfig({ ...validEnv, PORT: "3.14" })).toThrow(
      /PORT must be an integer/,
    );
  });

  it("rejects non-loopback development exposure", () => {
    expect(() => loadConfig({ ...validEnv, HOST: "0.0.0.0" })).toThrow(
      /loopback host/,
    );
    expect(() => loadConfig({ ...validEnv, HOST: "::" })).toThrow(
      /loopback host/,
    );
    expect(loadConfig({ ...validEnv, HOST: "::1" }).host).toBe("::1");
    expect(loadConfig({ ...validEnv, HOST: "localhost" }).host).toBe(
      "localhost",
    );
  });

  it("rejects non-PostgreSQL and incomplete database URLs", () => {
    expect(() =>
      loadConfig({ ...validEnv, DATABASE_URL: "https://db.example/test" }),
    ).toThrow(/postgres or postgresql scheme/);
    expect(() =>
      loadConfig({ ...validEnv, DATABASE_URL: "postgres://localhost" }),
    ).toThrow(/host and database/);
  });

  it("rejects unsafe timeout and rate-limit relationships", () => {
    expect(() =>
      loadConfig({
        ...validEnv,
        HTTP_REQUEST_TIMEOUT_MS: "20000",
        KERNEL_SHUTDOWN_TIMEOUT_MS: "19000",
      }),
    ).toThrow(/shorter than HTTP_REQUEST_TIMEOUT_MS/);
    expect(() =>
      loadConfig({
        ...validEnv,
        HTTP_READ_REQUESTS_PER_WINDOW: "10",
        HTTP_WRITE_REQUESTS_PER_WINDOW: "11",
      }),
    ).toThrow(/WRITE_REQUESTS_PER_WINDOW/);
    expect(() =>
      loadConfig({
        ...validEnv,
        LLM_INVOCATION_TIMEOUT_MS: "1000",
        LLM_LEASE_SAFETY_MARGIN_MS: "1000",
      }),
    ).toThrow(/LLM_LEASE_SAFETY_MARGIN_MS/);
    expect(() =>
      loadConfig({
        ...validEnv,
        LLM_MAX_RESPONSE_BYTES: "1024",
        LLM_MAX_FINAL_RESPONSE_BYTES: "1025",
      }),
    ).toThrow(/LLM_MAX_FINAL_RESPONSE_BYTES/);
    expect(() =>
      loadConfig({
        ...validEnv,
        JOB_LEASE_MS: "1000",
        LLM_INVOCATION_TIMEOUT_MS: "900",
        LLM_LEASE_SAFETY_MARGIN_MS: "50",
        LLM_RETRY_BACKOFF_MS: "850",
      }),
    ).toThrow(/LLM_RETRY_BACKOFF_MS/);
  });

  it("requires explicit live-model egress, a pinned model, and worker credentials", () => {
    const live = {
      ...validEnv,
      KERNEL_PROCESS_MODE: "worker",
      LLM_PROVIDER: "openai",
      LLM_MODEL: "gpt-4.1-mini-2025-04-14",
      OPENAI_PROJECT_ID: "project-test",
      OPENAI_REGION: "us",
      OPENAI_RETENTION_MODE: "zero_data_retention",
    };

    expect(() => loadConfig(live)).toThrow(/ALLOW_LIVE_LLM=true/);
    expect(() => loadConfig({ ...live, ALLOW_LIVE_LLM: "true" })).toThrow(
      /OPENAI_DATA_EGRESS_ACKNOWLEDGED=true/,
    );
    expect(() =>
      loadConfig({
        ...live,
        ALLOW_LIVE_LLM: "true",
        OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
      }),
    ).toThrow(/OPENAI_API_KEY is required/);
    expect(() =>
      loadConfig({
        ...live,
        ALLOW_LIVE_LLM: "true",
        OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
        OPENAI_API_KEY: "test-openai-api-key-at-least-twenty-bytes",
        LLM_MODEL: "gpt-4.1-mini",
      }),
    ).toThrow(/pinned Phase 11 GPT-4.1 snapshot/);

    const config = loadConfig({
      ...live,
      ALLOW_LIVE_LLM: "true",
      OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
      OPENAI_API_KEY: "test-openai-api-key-at-least-twenty-bytes",
    });
    expect(config.llm).toMatchObject({
      provider: "openai",
      model: "gpt-4.1-mini-2025-04-14",
      projectId: "project-test",
      region: "us",
      retentionMode: "zero_data_retention",
      dataEgressAcknowledged: true,
      maxConcurrentInvocations: 2,
      maxRequestsPerWindow: 30,
      maxOutputTokensPerWindow: 30_000,
    });
    if (config.llm.provider !== "openai") throw new Error("expected OpenAI");
    expect(config.llm.apiKey).toBe("test-openai-api-key-at-least-twenty-bytes");
    expect(Object.isFrozen(config.llm)).toBe(true);

    expect(() =>
      loadConfig({
        ...live,
        KERNEL_PROCESS_MODE: "all",
        ALLOW_LIVE_LLM: "true",
        OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
        OPENAI_API_KEY: "test-openai-api-key-at-least-twenty-bytes",
      }),
    ).toThrow(/requires isolated api and worker process modes/);
  });

  it("loads OpenAI API mode without retaining the worker API key", () => {
    const config = loadRuntimeConfigForMode("api", {
      ...validEnv,
      LLM_PROVIDER: "openai",
      LLM_MODEL: "gpt-4.1-mini-2025-04-14",
      ALLOW_LIVE_LLM: "true",
      OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
      OPENAI_PROJECT_ID: "project-test",
      OPENAI_REGION: "eu",
      OPENAI_RETENTION_MODE: "modified_abuse_monitoring",
      OPENAI_API_KEY: "test-openai-api-key-at-least-twenty-bytes",
    });

    expect(config.processMode).toBe("api");
    expect(config.llm.provider).toBe("openai");
    if (config.llm.provider !== "openai") throw new Error("expected OpenAI");
    expect(config.llm.apiKey).toBeNull();
  });

  it("scrubs every ambient OpenAI credential channel from API and fake process environments", () => {
    const originalEnvironment = { ...process.env };
    const credentialNames = [
      "OPENAI_API_KEY",
      "OPENAI_ADMIN_KEY",
      "OPENAI_WEBHOOK_SECRET",
      "OPENAI_CUSTOM_HEADERS",
    ] as const;
    const credentialCanaries = Object.fromEntries(
      credentialNames.map((name) => [name, `canary-${name.toLowerCase()}`]),
    );

    try {
      Object.assign(process.env, validEnv, credentialCanaries, {
        NODE_ENV: "test",
        LLM_PROVIDER: "openai",
        LLM_MODEL: "gpt-4.1-mini-2025-04-14",
        ALLOW_LIVE_LLM: "true",
        OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
        OPENAI_PROJECT_ID: "project-test",
        OPENAI_REGION: "us",
        OPENAI_RETENTION_MODE: "zero_data_retention",
      });
      const api = loadRuntimeConfigForMode("api");
      expect(api.llm.provider).toBe("openai");
      for (const name of credentialNames) {
        expect(process.env[name]).toBeUndefined();
      }
      expect(JSON.stringify(api)).not.toContain("canary-openai");

      Object.assign(process.env, credentialCanaries, {
        LLM_PROVIDER: "fake",
        LLM_MODEL: "scripted-phase1",
      });
      const fake = loadRuntimeConfigForMode("all");
      expect(fake.llm.provider).toBe("fake");
      for (const name of credentialNames) {
        expect(process.env[name]).toBeUndefined();
      }
      expect(JSON.stringify(fake)).not.toContain("canary-openai");
    } finally {
      for (const name of Object.keys(process.env)) {
        if (!Object.hasOwn(originalEnvironment, name)) delete process.env[name];
      }
      Object.assign(process.env, originalEnvironment);
    }
  });

  it.each([
    ["project", { OPENAI_PROJECT_ID: undefined }],
    ["project whitespace", { OPENAI_PROJECT_ID: "project test" }],
    [
      "credential whitespace",
      { OPENAI_API_KEY: "test-openai api-key-at-least-twenty-bytes" },
    ],
    ["region", { OPENAI_REGION: "apac" }],
    ["retention", { OPENAI_RETENTION_MODE: "unknown" }],
    ["concurrency", { LLM_MAX_CONCURRENT_INVOCATIONS: "0" }],
    ["request window", { LLM_MAX_REQUESTS_PER_WINDOW: "0" }],
    ["output budget", { LLM_MAX_OUTPUT_TOKENS_PER_WINDOW: "0" }],
    ["circuit threshold", { LLM_CIRCUIT_BREAKER_FAILURE_THRESHOLD: "0" }],
    ["circuit cooldown", { LLM_CIRCUIT_BREAKER_COOLDOWN_MS: "999" }],
  ])("rejects an invalid live-provider %s", (_label, override) => {
    expect(() =>
      loadConfig({
        ...validEnv,
        KERNEL_PROCESS_MODE: "worker",
        LLM_PROVIDER: "openai",
        LLM_MODEL: "gpt-4.1-mini-2025-04-14",
        ALLOW_LIVE_LLM: "true",
        OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
        OPENAI_PROJECT_ID: "project-test",
        OPENAI_REGION: "global",
        OPENAI_RETENTION_MODE: "standard",
        OPENAI_API_KEY: "test-openai-api-key-at-least-twenty-bytes",
        ...override,
      }),
    ).toThrow();
  });

  it("does not expose a stray OpenAI credential in fake runtime config", () => {
    const credentialCanary = "sk-live-credential-must-not-survive";
    const config = loadRuntimeConfig({
      ...validEnv,
      OPENAI_API_KEY: credentialCanary,
    });

    expect(config.llm.provider).toBe("fake");
    expect(JSON.stringify(config)).not.toContain(credentialCanary);
  });

  it("loads a bounded provider-neutral OIDC configuration", () => {
    const config = loadConfig({
      ...validEnv,
      AUTH_MODE: "oidc",
      DEV_JWT_SECRET: undefined,
      OIDC_ISSUER: "https://identity.example.test/tenant",
      OIDC_AUDIENCE: "durbash-api",
      OIDC_JWKS_URL: "https://identity.example.test/tenant/jwks.json",
      OIDC_ALLOWED_ALGORITHMS: "RS256,ES256",
    });

    expect(config.auth).toEqual({
      mode: "oidc",
      issuer: "https://identity.example.test/tenant",
      audience: "durbash-api",
      jwksUrl: "https://identity.example.test/tenant/jwks.json",
      allowedAlgorithms: ["RS256", "ES256"],
      requiredTokenType: "at+jwt",
      clockToleranceSeconds: 5,
      maxTokenLifetimeSeconds: 3600,
      jwksTimeoutMs: 5000,
      jwksCooldownMs: 30_000,
      jwksCacheMaxAgeMs: 600_000,
    });
    expect(Object.isFrozen(config.auth)).toBe(true);
  });

  it("rejects unsafe OIDC endpoints, algorithms, and cache relationships", () => {
    const oidc = {
      ...validEnv,
      AUTH_MODE: "oidc",
      OIDC_ISSUER: "https://identity.example.test",
      OIDC_AUDIENCE: "durbash-api",
      OIDC_JWKS_URL: "https://identity.example.test/jwks.json",
    };
    expect(() =>
      loadConfig({ ...oidc, OIDC_JWKS_URL: "http://identity.example/jwks" }),
    ).toThrow(/https scheme/);
    expect(() =>
      loadConfig({ ...oidc, OIDC_ALLOWED_ALGORITHMS: "HS256" }),
    ).toThrow(/supports only/);
    expect(() =>
      loadConfig({ ...oidc, OIDC_ALLOWED_ALGORITHMS: "RS256,RS256" }),
    ).toThrow(/duplicates/);
    expect(() =>
      loadConfig({
        ...oidc,
        OIDC_JWKS_COOLDOWN_MS: "2000",
        OIDC_JWKS_CACHE_MAX_AGE_MS: "1000",
      }),
    ).toThrow(/cannot exceed/);
  });

  it("requires explicit production cursor key material and validates rotation", () => {
    expect(() => loadConfig({ ...validEnv, NODE_ENV: "production" })).toThrow(
      /API_CURSOR_SECRET is required/,
    );
    expect(() =>
      loadConfig({
        ...validEnv,
        API_CURSOR_SECRET: "same-cursor-secret-that-is-at-least-32-bytes",
        API_CURSOR_PREVIOUS_SECRET:
          "same-cursor-secret-that-is-at-least-32-bytes",
      }),
    ).toThrow(/must differ/);
  });

  it("caps operational values before they can create hot loops or connection storms", () => {
    expect(() => loadConfig({ ...validEnv, DATABASE_POOL_MAX: "101" })).toThrow(
      /poolMax/,
    );
    expect(() =>
      loadConfig({ ...validEnv, JOB_POLL_INTERVAL_MS: "2147483648" }),
    ).toThrow(/pollIntervalMs/);
    expect(() => loadConfig({ ...validEnv, JOB_MAX_ATTEMPTS: "101" })).toThrow(
      /maxAttempts/,
    );
    expect(() =>
      loadConfig({ ...validEnv, OUTBOX_BACKOFF_CAP_MS: "3600001" }),
    ).toThrow(/backoffCapMs/);
  });

  it("loads an isolated API without worker credentials", () => {
    const config = loadRuntimeConfig({
      NODE_ENV: "test",
      KERNEL_PROCESS_MODE: "api",
      DATABASE_URL: validEnv["DATABASE_URL"],
      DEV_JWT_SECRET: validEnv["DEV_JWT_SECRET"],
    });

    expect(config.processMode).toBe("api");
    expect(config.database.url).toBe(validEnv["DATABASE_URL"]);
    expect(config.database.workerUrl).toBe(validEnv["DATABASE_URL"]);
  });

  it("loads an isolated worker without API or JWT credentials", () => {
    const config = loadRuntimeConfig({
      NODE_ENV: "test",
      KERNEL_PROCESS_MODE: "worker",
      WORKER_DATABASE_URL: validEnv["WORKER_DATABASE_URL"],
    });

    expect(config.processMode).toBe("worker");
    expect(config.database.url).toBe(validEnv["WORKER_DATABASE_URL"]);
    expect(config.database.workerUrl).toBe(validEnv["WORKER_DATABASE_URL"]);
    expect(config.auth.mode).toBe("dev_jwt");
    if (config.auth.mode !== "dev_jwt") throw new Error("expected dev JWT");
    expect(config.auth.secret).toBe("worker-process-does-not-load-jwt-secret");
    expect(config.pagination.cursorSecret).toBe(
      "worker-process-does-not-load-cursor-secret",
    );
  });

  it("binds dedicated entrypoints to their credential-isolated process mode", () => {
    const api = loadRuntimeConfigForMode("api", {
      NODE_ENV: "test",
      KERNEL_PROCESS_MODE: "worker",
      DATABASE_URL: validEnv["DATABASE_URL"],
      WORKER_DATABASE_URL: validEnv["WORKER_DATABASE_URL"],
      DEV_JWT_SECRET: validEnv["DEV_JWT_SECRET"],
    });
    const worker = loadRuntimeConfigForMode("worker", {
      NODE_ENV: "test",
      WORKER_DATABASE_URL: validEnv["WORKER_DATABASE_URL"],
      DEV_JWT_SECRET: validEnv["DEV_JWT_SECRET"],
    });

    expect(api.processMode).toBe("api");
    expect(api.database.workerUrl).toBe(api.database.url);
    expect(worker.processMode).toBe("worker");
    expect(worker.database.url).toBe(validEnv["WORKER_DATABASE_URL"]);
    expect(worker.auth.mode).toBe("dev_jwt");
    if (worker.auth.mode !== "dev_jwt") throw new Error("expected dev JWT");
    expect(worker.auth.secret).toBe("worker-process-does-not-load-jwt-secret");
  });
});
