import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import dotenv from "dotenv";
import { Value } from "@sinclair/typebox/value";

import { OPENAI_STATELESS_RESPONSES_MODELS } from "@durbash/llm";
import { applicationFailure } from "@durbash/shared";

import {
  KernelConfigSchema,
  type KernelConfig,
  type OidcAlgorithm,
} from "./schema.js";

const forbiddenRuntimeEnvironmentNames = [
  "MIGRATION_DATABASE_URL",
  "POSTGRES_ADMIN_URL",
  "POSTGRES_BOOTSTRAP_URL",
  "POSTGRES_ROOT_PASSWORD",
  "POSTGRES_PASSWORD",
  "POSTGRES_SUPERUSER",
  "DURBASH_MIGRATOR_PASSWORD",
  "DURBASH_APP_PASSWORD",
  "DURBASH_WORKER_PASSWORD",
] as const;

const oidcAlgorithms = new Set<OidcAlgorithm>([
  "RS256",
  "PS256",
  "ES256",
  "EdDSA",
]);

const phase11OpenAiModels = new Set<string>(OPENAI_STATELESS_RESPONSES_MODELS);

const openAiRegions = new Set(["global", "us", "eu"]);
const openAiRetentionModes = new Set([
  "standard",
  "modified_abuse_monitoring",
  "zero_data_retention",
]);

const workerUnusedCredentialNames = [
  "DEV_JWT_SECRET",
  "OIDC_ISSUER",
  "OIDC_AUDIENCE",
  "OIDC_JWKS_URL",
  "OIDC_ALLOWED_ALGORITHMS",
  "OIDC_REQUIRED_TOKEN_TYP",
  "OIDC_CLOCK_TOLERANCE_SECONDS",
  "OIDC_MAX_TOKEN_LIFETIME_SECONDS",
  "OIDC_JWKS_TIMEOUT_MS",
  "OIDC_JWKS_COOLDOWN_MS",
  "OIDC_JWKS_CACHE_MAX_AGE_MS",
  "API_CURSOR_SECRET",
  "API_CURSOR_PREVIOUS_SECRET",
] as const;

const openAiCredentialEnvironmentNames = [
  "OPENAI_API_KEY",
  "OPENAI_ADMIN_KEY",
  "OPENAI_WEBHOOK_SECRET",
  "OPENAI_CUSTOM_HEADERS",
] as const;

const apiUnusedCredentialNames = openAiCredentialEnvironmentNames;

const twilioCredentialEnvironmentNames = [
  "TWILIO_WEBHOOK_AUTH_TOKEN",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_SERVICE_PRINCIPAL_ID",
] as const;

// These conventional aliases could silently grant broader Twilio authority to
// a helper library. Phase 12 accepts only the explicitly partitioned names.
const forbiddenTwilioCredentialEnvironmentNames = [
  "TWILIO_AUTH_TOKEN",
  "TWILIO_API_KEY",
  "TWILIO_API_SECRET",
] as const;

const twilioApiUnusedCredentialNames = [
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_SERVICE_PRINCIPAL_ID",
] as const;

const twilioWorkerUnusedCredentialNames = [
  "TWILIO_WEBHOOK_AUTH_TOKEN",
] as const;

const localCursorSecret = "local-only-cursor-signing-secret-change-me";

function findRepositoryRoot(): string {
  const starts = [process.cwd(), path.dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let candidate = path.resolve(start);
    while (true) {
      if (existsSync(path.join(candidate, "pnpm-workspace.yaml"))) {
        return candidate;
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  return process.cwd();
}

function loadRepositoryEnvironment(): NodeJS.ProcessEnv {
  const envPath = path.join(findRepositoryRoot(), ".env");
  const fromFile = existsSync(envPath)
    ? dotenv.parse(readFileSync(envPath))
    : {};
  return { ...fromFile, ...process.env };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw configFailure(`${name} is required`);
  }
  return value;
}

function requiredOpaqueIdentifier(
  env: NodeJS.ProcessEnv,
  name: string,
  minimumLength: number,
  maximumLength: number,
): string {
  const value = required(env, name);
  if (
    value.length < minimumLength ||
    value.length > maximumLength ||
    /\s/u.test(value)
  ) {
    throw configFailure(
      `${name} must be a bounded identifier without whitespace`,
    );
  }
  return value;
}

function requiredUuidIdentifier(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value,
    )
  ) {
    throw configFailure(`${name} must be a UUID`);
  }
  return value.toLowerCase();
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw configFailure(`${name} must be an integer`);
  return Number(raw);
}

function boolean(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw configFailure(`${name} must be true or false`);
}

function configFailure(message: string): Error {
  return applicationFailure({
    code: "CONFIG_INVALID",
    category: "INTERNAL",
    retryable: false,
    safeMessage: message,
  });
}

function isLoopbackHost(host: string): boolean {
  return ["127.0.0.1", "::1", "localhost"].includes(host.toLowerCase());
}

function requirePostgresUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw configFailure(`${name} must be a valid PostgreSQL URL`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw configFailure(`${name} must use the postgres or postgresql scheme`);
  }
  if (
    parsed.hostname === "" ||
    parsed.pathname === "" ||
    parsed.pathname === "/"
  ) {
    throw configFailure(`${name} must identify a PostgreSQL host and database`);
  }
  return value;
}

function requireHttpsUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw configFailure(`${name} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== "https:") {
    throw configFailure(`${name} must use the https scheme`);
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw configFailure(
      `${name} must not contain credentials, a query, or a fragment`,
    );
  }
  return value;
}

function requireCanonicalHttpsBaseUrl(value: string, name: string): string {
  if (value !== value.trim()) {
    throw configFailure(`${name} must not contain surrounding whitespace`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw configFailure(`${name} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== "https:") {
    throw configFailure(`${name} must use the https scheme`);
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    throw configFailure(
      `${name} must not contain credentials, a query, or a fragment`,
    );
  }

  parsed.pathname = parsed.pathname.replace(/\/+$/u, "") || "/";
  const canonical = parsed.toString();
  return canonical.endsWith("/") ? canonical.slice(0, -1) : canonical;
}

function requiredTwilioSid(
  env: NodeJS.ProcessEnv,
  name: string,
  prefix: "AC" | "SK",
): string {
  const value = required(env, name);
  const pattern = new RegExp(`^${prefix}[0-9A-Fa-f]{32}$`, "u");
  if (!pattern.test(value)) {
    throw configFailure(`${name} must be ${prefix} followed by 32 hex digits`);
  }
  return value;
}

function oidcAllowedAlgorithms(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env["OIDC_ALLOWED_ALGORITHMS"] ?? "RS256";
  const algorithms = raw.split(",").map((value) => value.trim());
  if (algorithms.some((value) => value === "")) {
    throw configFailure(
      "OIDC_ALLOWED_ALGORITHMS must be a comma-separated algorithm list",
    );
  }
  for (const algorithm of algorithms) {
    if (!oidcAlgorithms.has(algorithm as OidcAlgorithm)) {
      throw configFailure(
        "OIDC_ALLOWED_ALGORITHMS supports only RS256, PS256, ES256, and EdDSA",
      );
    }
  }
  if (new Set(algorithms).size !== algorithms.length) {
    throw configFailure("OIDC_ALLOWED_ALGORITHMS must not contain duplicates");
  }
  return algorithms;
}

function authConfig(env: NodeJS.ProcessEnv, mode: string): object {
  if (mode === "dev_jwt") {
    return {
      mode,
      issuer: env["DEV_JWT_ISSUER"] ?? "durbash-local",
      audience: env["DEV_JWT_AUDIENCE"] ?? "durbash-kernel",
      secret: required(env, "DEV_JWT_SECRET"),
      ttlSeconds: integer(env, "DEV_JWT_TTL_SECONDS", 3600),
    };
  }
  if (mode === "oidc") {
    return {
      mode,
      issuer: requireHttpsUrl(required(env, "OIDC_ISSUER"), "OIDC_ISSUER"),
      audience: required(env, "OIDC_AUDIENCE"),
      jwksUrl: requireHttpsUrl(required(env, "OIDC_JWKS_URL"), "OIDC_JWKS_URL"),
      allowedAlgorithms: oidcAllowedAlgorithms(env),
      requiredTokenType: env["OIDC_REQUIRED_TOKEN_TYP"] ?? "at+jwt",
      clockToleranceSeconds: integer(env, "OIDC_CLOCK_TOLERANCE_SECONDS", 5),
      maxTokenLifetimeSeconds: integer(
        env,
        "OIDC_MAX_TOKEN_LIFETIME_SECONDS",
        3600,
      ),
      jwksTimeoutMs: integer(env, "OIDC_JWKS_TIMEOUT_MS", 5000),
      jwksCooldownMs: integer(env, "OIDC_JWKS_COOLDOWN_MS", 30_000),
      jwksCacheMaxAgeMs: integer(env, "OIDC_JWKS_CACHE_MAX_AGE_MS", 600_000),
    };
  }
  return { mode };
}

function paginationConfig(env: NodeJS.ProcessEnv, environment: string): object {
  const previous = env["API_CURSOR_PREVIOUS_SECRET"];
  if (previous !== undefined && previous.trim() === "") {
    throw configFailure("API_CURSOR_PREVIOUS_SECRET must not be empty");
  }
  return {
    cursorSecret:
      environment === "production"
        ? required(env, "API_CURSOR_SECRET")
        : (env["API_CURSOR_SECRET"] ?? localCursorSecret),
    previousCursorSecret: previous ?? null,
  };
}

function llmCommonConfig(env: NodeJS.ProcessEnv, model: string): object {
  return {
    model,
    invocationTimeoutMs: integer(env, "LLM_INVOCATION_TIMEOUT_MS", 5000),
    leaseSafetyMarginMs: integer(env, "LLM_LEASE_SAFETY_MARGIN_MS", 250),
    maxRequestBytes: integer(env, "LLM_MAX_REQUEST_BYTES", 262_144),
    maxResponseBytes: integer(env, "LLM_MAX_RESPONSE_BYTES", 65_536),
    retryBackoffMs: integer(env, "LLM_RETRY_BACKOFF_MS", 100),
    maxProviderInvocationIdLength: integer(
      env,
      "LLM_MAX_PROVIDER_INVOCATION_ID_LENGTH",
      256,
    ),
    maxToolDefinitions: integer(env, "LLM_MAX_TOOL_DEFINITIONS", 16),
    maxToolCallsPerResponse: integer(env, "LLM_MAX_TOOL_CALLS_PER_RESPONSE", 1),
    maxToolArgumentsBytes: integer(env, "LLM_MAX_TOOL_ARGUMENTS_BYTES", 8192),
    maxFinalResponseBytes: integer(env, "LLM_MAX_FINAL_RESPONSE_BYTES", 32_768),
  };
}

function enumerated(
  env: NodeJS.ProcessEnv,
  name: string,
  allowed: ReadonlySet<string>,
): string {
  const value = required(env, name);
  if (!allowed.has(value)) {
    throw configFailure(`${name} is not an allowed value`);
  }
  return value;
}

function llmConfig(env: NodeJS.ProcessEnv, processMode: string): object {
  const provider = env["LLM_PROVIDER"] ?? "fake";
  if (provider === "fake") {
    const model = env["LLM_MODEL"] ?? "scripted-phase1";
    if (model !== "scripted-phase1") {
      throw configFailure(
        "LLM_MODEL must be scripted-phase1 when LLM_PROVIDER=fake",
      );
    }
    return { provider, ...llmCommonConfig(env, model) };
  }

  if (provider !== "openai") return { provider };
  if (processMode === "all") {
    throw configFailure(
      "LLM_PROVIDER=openai requires isolated api and worker process modes",
    );
  }
  if (!boolean(env, "ALLOW_LIVE_LLM", false)) {
    throw configFailure(
      "ALLOW_LIVE_LLM=true is required when LLM_PROVIDER=openai",
    );
  }
  if (!boolean(env, "OPENAI_DATA_EGRESS_ACKNOWLEDGED", false)) {
    throw configFailure(
      "OPENAI_DATA_EGRESS_ACKNOWLEDGED=true is required when LLM_PROVIDER=openai",
    );
  }
  const model = required(env, "LLM_MODEL");
  if (!phase11OpenAiModels.has(model)) {
    throw configFailure("LLM_MODEL must be a pinned Phase 11 GPT-4.1 snapshot");
  }

  return {
    provider,
    ...llmCommonConfig(env, model),
    apiKey:
      processMode === "api"
        ? null
        : requiredOpaqueIdentifier(env, "OPENAI_API_KEY", 20, 4_096),
    projectId: requiredOpaqueIdentifier(env, "OPENAI_PROJECT_ID", 1, 256),
    region: enumerated(env, "OPENAI_REGION", openAiRegions),
    retentionMode: enumerated(
      env,
      "OPENAI_RETENTION_MODE",
      openAiRetentionModes,
    ),
    dataEgressAcknowledged: true,
    maxConcurrentInvocations: integer(env, "LLM_MAX_CONCURRENT_INVOCATIONS", 2),
    rateLimitWindowMs: integer(env, "LLM_RATE_LIMIT_WINDOW_MS", 60_000),
    maxRequestsPerWindow: integer(env, "LLM_MAX_REQUESTS_PER_WINDOW", 30),
    maxOutputTokensPerWindow: integer(
      env,
      "LLM_MAX_OUTPUT_TOKENS_PER_WINDOW",
      30_000,
    ),
    circuitBreakerFailureThreshold: integer(
      env,
      "LLM_CIRCUIT_BREAKER_FAILURE_THRESHOLD",
      5,
    ),
    circuitBreakerCooldownMs: integer(
      env,
      "LLM_CIRCUIT_BREAKER_COOLDOWN_MS",
      30_000,
    ),
  };
}

function channelConfig(env: NodeJS.ProcessEnv, processMode: string): object {
  const provider = env["CHANNEL_PROVIDER"] ?? "disabled";
  if (provider === "disabled") return { provider };
  if (provider !== "twilio_sms") return { provider };

  if (processMode === "all") {
    throw configFailure(
      "CHANNEL_PROVIDER=twilio_sms requires isolated api and worker process modes",
    );
  }
  if (!boolean(env, "ALLOW_LIVE_CHANNEL", false)) {
    throw configFailure(
      "ALLOW_LIVE_CHANNEL=true is required when CHANNEL_PROVIDER=twilio_sms",
    );
  }
  if (!boolean(env, "TWILIO_DATA_EGRESS_ACKNOWLEDGED", false)) {
    throw configFailure(
      "TWILIO_DATA_EGRESS_ACKNOWLEDGED=true is required when CHANNEL_PROVIDER=twilio_sms",
    );
  }

  return {
    provider,
    accountSid: requiredTwilioSid(env, "TWILIO_ACCOUNT_SID", "AC"),
    webhookBaseUrl: requireCanonicalHttpsBaseUrl(
      required(env, "TWILIO_WEBHOOK_BASE_URL"),
      "TWILIO_WEBHOOK_BASE_URL",
    ),
    webhookAuthToken:
      processMode === "api"
        ? requiredOpaqueIdentifier(env, "TWILIO_WEBHOOK_AUTH_TOKEN", 16, 4096)
        : null,
    apiKeySid:
      processMode === "worker"
        ? requiredTwilioSid(env, "TWILIO_API_KEY_SID", "SK")
        : null,
    apiKeySecret:
      processMode === "worker"
        ? requiredOpaqueIdentifier(env, "TWILIO_API_KEY_SECRET", 16, 4096)
        : null,
    servicePrincipalId:
      processMode === "worker"
        ? requiredUuidIdentifier(env, "TWILIO_SERVICE_PRINCIPAL_ID")
        : null,
    dataEgressAcknowledged: true,
    invocationTimeoutMs: integer(env, "TWILIO_INVOCATION_TIMEOUT_MS", 5000),
    maxResponseBytes: integer(env, "TWILIO_MAX_RESPONSE_BYTES", 65_536),
    maxOutboundAttempts: integer(env, "TWILIO_MAX_OUTBOUND_ATTEMPTS", 3),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return Object.freeze(value);
}

export function loadConfig(env?: NodeJS.ProcessEnv): KernelConfig {
  env ??= loadRepositoryEnvironment();
  const environment = env["NODE_ENV"] ?? "development";
  const processMode = env["KERNEL_PROCESS_MODE"] ?? "all";
  const repository = env["KERNEL_REPOSITORY"] ?? "postgres";
  const authMode = env["AUTH_MODE"] ?? "dev_jwt";
  const logLevel = env["LOG_LEVEL"] ?? "info";

  const config = {
    environment,
    host: env["HOST"] ?? "127.0.0.1",
    port: integer(env, "PORT", 3000),
    processMode,
    phase1Enabled: boolean(env, "PHASE1_ENABLED", environment !== "production"),
    internalHarnessEnabled: boolean(
      env,
      "INTERNAL_HARNESS_ENABLED",
      environment !== "production",
    ),
    repository,
    http: {
      bodyLimitBytes: integer(env, "HTTP_BODY_LIMIT_BYTES", 1_048_576),
      requestTimeoutMs: integer(env, "HTTP_REQUEST_TIMEOUT_MS", 15_000),
      connectionTimeoutMs: integer(env, "HTTP_CONNECTION_TIMEOUT_MS", 10_000),
      keepAliveTimeoutMs: integer(env, "HTTP_KEEP_ALIVE_TIMEOUT_MS", 5_000),
      maxRequestsPerSocket: integer(env, "HTTP_MAX_REQUESTS_PER_SOCKET", 1000),
      maxConcurrentRequests: integer(env, "HTTP_MAX_CONCURRENT_REQUESTS", 100),
      rateLimitWindowMs: integer(env, "HTTP_RATE_LIMIT_WINDOW_MS", 60_000),
      readRequestsPerWindow: integer(env, "HTTP_READ_REQUESTS_PER_WINDOW", 600),
      writeRequestsPerWindow: integer(
        env,
        "HTTP_WRITE_REQUESTS_PER_WINDOW",
        120,
      ),
      rateLimitMaxPrincipals: integer(
        env,
        "HTTP_RATE_LIMIT_MAX_PRINCIPALS",
        10_000,
      ),
    },
    runtime: {
      shutdownTimeoutMs: integer(env, "KERNEL_SHUTDOWN_TIMEOUT_MS", 35_000),
    },
    database: {
      url: requirePostgresUrl(required(env, "DATABASE_URL"), "DATABASE_URL"),
      workerUrl: requirePostgresUrl(
        env["WORKER_DATABASE_URL"] ?? required(env, "DATABASE_URL"),
        "WORKER_DATABASE_URL",
      ),
      migrationUrl:
        env["MIGRATION_DATABASE_URL"] === undefined
          ? null
          : requirePostgresUrl(
              env["MIGRATION_DATABASE_URL"],
              "MIGRATION_DATABASE_URL",
            ),
      poolMin: integer(env, "DATABASE_POOL_MIN", 0),
      poolMax: integer(env, "DATABASE_POOL_MAX", 10),
      statementTimeoutMs: integer(env, "DATABASE_STATEMENT_TIMEOUT_MS", 5000),
      lockTimeoutMs: integer(env, "DATABASE_LOCK_TIMEOUT_MS", 2000),
    },
    auth: authConfig(env, authMode),
    pagination: paginationConfig(env, environment),
    worker: {
      enabled: boolean(env, "KERNEL_WORKER_ENABLED", true),
      pollIntervalMs: integer(env, "JOB_POLL_INTERVAL_MS", 250),
      leaseMs: integer(env, "JOB_LEASE_MS", 30_000),
      maxAttempts: integer(env, "JOB_MAX_ATTEMPTS", 5),
      batchSize: integer(env, "JOB_BATCH_SIZE", 10),
      drainTimeoutMs: integer(env, "WORKER_DRAIN_TIMEOUT_MS", 30_000),
      backoffBaseMs: integer(env, "JOB_BACKOFF_BASE_MS", 1000),
      backoffCapMs: integer(env, "JOB_BACKOFF_CAP_MS", 60_000),
    },
    outbox: {
      enabled: boolean(env, "OUTBOX_DISPATCHER_ENABLED", true),
      pollIntervalMs: integer(env, "OUTBOX_POLL_INTERVAL_MS", 250),
      leaseMs: integer(env, "OUTBOX_LEASE_MS", 30_000),
      maxAttempts: integer(env, "OUTBOX_MAX_ATTEMPTS", 5),
      backoffBaseMs: integer(env, "OUTBOX_BACKOFF_BASE_MS", 1000),
      backoffCapMs: integer(env, "OUTBOX_BACKOFF_CAP_MS", 60_000),
      consumerName: env["OUTBOX_CONSUMER_NAME"] ?? "durbash-kernel-local",
      handlerVersion: integer(env, "OUTBOX_HANDLER_VERSION", 1),
    },
    channel: channelConfig(env, processMode),
    llm: llmConfig(env, processMode),
    knowledgeGeneration: knowledgeGenerationConfig(env, processMode),
    logging: {
      level: logLevel,
      pretty: boolean(env, "LOG_PRETTY", environment === "development"),
    },
    observability: {
      metricsEnabled: boolean(env, "METRICS_ENABLED", true),
    },
  };

  if (!Value.Check(KernelConfigSchema, config)) {
    const messages = [...Value.Errors(KernelConfigSchema, config)]
      .map((error) => `${error.path || "/"}: ${error.message}`)
      .join("; ");
    throw configFailure(messages);
  }

  const checked: KernelConfig = config;
  if (checked.database.poolMin > checked.database.poolMax) {
    throw configFailure("DATABASE_POOL_MIN cannot exceed DATABASE_POOL_MAX");
  }
  if (checked.outbox.backoffBaseMs > checked.outbox.backoffCapMs) {
    throw configFailure(
      "OUTBOX_BACKOFF_BASE_MS cannot exceed OUTBOX_BACKOFF_CAP_MS",
    );
  }
  if (checked.worker.backoffBaseMs > checked.worker.backoffCapMs) {
    throw configFailure("JOB_BACKOFF_BASE_MS cannot exceed JOB_BACKOFF_CAP_MS");
  }
  if (
    checked.pagination.previousCursorSecret !== null &&
    checked.pagination.previousCursorSecret === checked.pagination.cursorSecret
  ) {
    throw configFailure(
      "API_CURSOR_PREVIOUS_SECRET must differ from API_CURSOR_SECRET",
    );
  }
  if (
    checked.auth.mode === "oidc" &&
    checked.auth.jwksCooldownMs > checked.auth.jwksCacheMaxAgeMs
  ) {
    throw configFailure(
      "OIDC_JWKS_COOLDOWN_MS cannot exceed OIDC_JWKS_CACHE_MAX_AGE_MS",
    );
  }
  if (checked.llm.leaseSafetyMarginMs >= checked.llm.invocationTimeoutMs) {
    throw configFailure(
      "LLM_LEASE_SAFETY_MARGIN_MS must be shorter than LLM_INVOCATION_TIMEOUT_MS",
    );
  }
  if (checked.llm.leaseSafetyMarginMs >= checked.worker.leaseMs) {
    throw configFailure(
      "LLM_LEASE_SAFETY_MARGIN_MS must be shorter than JOB_LEASE_MS",
    );
  }
  if (
    checked.llm.retryBackoffMs + checked.llm.leaseSafetyMarginMs + 100 >=
    checked.worker.leaseMs
  ) {
    throw configFailure(
      "LLM_RETRY_BACKOFF_MS plus the lease safety margin must leave at least 100ms inside JOB_LEASE_MS",
    );
  }
  if (
    checked.channel.provider === "twilio_sms" &&
    checked.channel.invocationTimeoutMs + 1_000 >
      Math.min(checked.worker.leaseMs, 30_000)
  ) {
    throw configFailure(
      "TWILIO_INVOCATION_TIMEOUT_MS must leave at least 1000ms inside the channel-delivery job lease",
    );
  }
  if (
    checked.channel.provider === "twilio_sms" &&
    checked.channel.maxOutboundAttempts > checked.worker.maxAttempts
  ) {
    throw configFailure(
      "TWILIO_MAX_OUTBOUND_ATTEMPTS cannot exceed JOB_MAX_ATTEMPTS",
    );
  }
  if (checked.channel.provider === "twilio_sms" && !checked.phase1Enabled) {
    throw configFailure(
      "CHANNEL_PROVIDER=twilio_sms requires PHASE1_ENABLED=true",
    );
  }
  if (checked.llm.maxFinalResponseBytes > checked.llm.maxResponseBytes) {
    throw configFailure(
      "LLM_MAX_FINAL_RESPONSE_BYTES cannot exceed LLM_MAX_RESPONSE_BYTES",
    );
  }
  if (checked.llm.maxToolArgumentsBytes > checked.llm.maxResponseBytes) {
    throw configFailure(
      "LLM_MAX_TOOL_ARGUMENTS_BYTES cannot exceed LLM_MAX_RESPONSE_BYTES",
    );
  }
  if (
    checked.http.writeRequestsPerWindow > checked.http.readRequestsPerWindow
  ) {
    throw configFailure(
      "HTTP_WRITE_REQUESTS_PER_WINDOW cannot exceed HTTP_READ_REQUESTS_PER_WINDOW",
    );
  }
  if (checked.runtime.shutdownTimeoutMs < checked.http.requestTimeoutMs) {
    throw configFailure(
      "KERNEL_SHUTDOWN_TIMEOUT_MS cannot be shorter than HTTP_REQUEST_TIMEOUT_MS",
    );
  }
  if (
    checked.processMode !== "api" &&
    checked.runtime.shutdownTimeoutMs < checked.worker.drainTimeoutMs
  ) {
    throw configFailure(
      "KERNEL_SHUTDOWN_TIMEOUT_MS cannot be shorter than WORKER_DRAIN_TIMEOUT_MS",
    );
  }
  if (!isLoopbackHost(checked.host)) {
    throw configFailure(
      "kernel authentication and the internal harness may bind only to a loopback host until trusted ingress is implemented",
    );
  }
  if (checked.environment === "production") {
    throw configFailure(
      "Kernel production boot is disabled while deferred ingress and distributed production controls remain active",
    );
  }

  return deepFreeze(checked);
}

export function loadRuntimeConfig(
  suppliedEnvironment?: NodeJS.ProcessEnv,
): KernelConfig {
  const env =
    suppliedEnvironment === undefined
      ? loadRepositoryEnvironment()
      : { ...suppliedEnvironment };
  return loadRuntimeEnvironment(env, suppliedEnvironment === undefined);
}

export function loadRuntimeConfigForMode(
  mode: KernelConfig["processMode"],
  suppliedEnvironment?: NodeJS.ProcessEnv,
): KernelConfig {
  const env =
    suppliedEnvironment === undefined
      ? loadRepositoryEnvironment()
      : { ...suppliedEnvironment };
  env["KERNEL_PROCESS_MODE"] = mode;
  if (suppliedEnvironment === undefined) {
    process.env["KERNEL_PROCESS_MODE"] = mode;
  }
  return loadRuntimeEnvironment(env, suppliedEnvironment === undefined);
}

function loadRuntimeEnvironment(
  env: NodeJS.ProcessEnv,
  scrubProcessEnvironment: boolean,
): KernelConfig {
  const remove = (name: string): void => {
    delete env[name];
    if (scrubProcessEnvironment) delete process.env[name];
  };
  for (const name of forbiddenRuntimeEnvironmentNames) {
    remove(name);
  }
  for (const name of forbiddenTwilioCredentialEnvironmentNames) {
    remove(name);
  }
  const processMode = env["KERNEL_PROCESS_MODE"] ?? "all";
  if (
    processMode === "worker" ||
    (env["KNOWLEDGE_QA_PROVIDER"] ?? "extractive") !== "openai"
  ) {
    remove("KNOWLEDGE_QA_OPENAI_API_KEY");
  }
  if ((env["LLM_PROVIDER"] ?? "fake") === "fake") {
    for (const name of openAiCredentialEnvironmentNames) remove(name);
  }
  if ((env["CHANNEL_PROVIDER"] ?? "disabled") !== "twilio_sms") {
    for (const name of twilioCredentialEnvironmentNames) remove(name);
    remove("TWILIO_ACCOUNT_SID");
  }

  if (processMode !== "worker" && env["AUTH_MODE"] === "oidc") {
    remove("DEV_JWT_SECRET");
  }
  if (processMode === "api") {
    for (const name of apiUnusedCredentialNames) remove(name);
    for (const name of twilioApiUnusedCredentialNames) remove(name);
    remove("WORKER_DATABASE_URL");
  } else if (processMode === "worker") {
    const workerUrl = required(env, "WORKER_DATABASE_URL");
    remove("DATABASE_URL");
    for (const name of workerUnusedCredentialNames) remove(name);
    for (const name of twilioWorkerUnusedCredentialNames) remove(name);
    env["DATABASE_URL"] = workerUrl;
    env["AUTH_MODE"] = "dev_jwt";
    env["DEV_JWT_SECRET"] = "worker-process-has-no-jwt-secret-value";
    env["API_CURSOR_SECRET"] = "worker-process-has-no-cursor-secret-value";
  }

  const config = loadConfig(env);

  if (config.processMode === "api") {
    return Object.freeze({
      ...config,
      database: Object.freeze({
        ...config.database,
        workerUrl: config.database.url,
        migrationUrl: null,
      }),
    });
  }

  if (config.processMode === "worker") {
    if (config.auth.mode !== "dev_jwt") {
      throw configFailure(
        "Worker authentication credentials were not scrubbed",
      );
    }
    return Object.freeze({
      ...config,
      database: Object.freeze({
        ...config.database,
        url: config.database.workerUrl,
        migrationUrl: null,
      }),
      auth: Object.freeze({
        ...config.auth,
        secret: "worker-process-does-not-load-jwt-secret",
      }),
      pagination: Object.freeze({
        cursorSecret: "worker-process-does-not-load-cursor-secret",
        previousCursorSecret: null,
      }),
    });
  }

  return Object.freeze({
    ...config,
    database: Object.freeze({ ...config.database, migrationUrl: null }),
  });
}

export function requireMigrationDatabaseUrl(config: KernelConfig): string {
  if (config.database.migrationUrl === null) {
    throw configFailure(
      "MIGRATION_DATABASE_URL is required for database administration commands",
    );
  }
  return config.database.migrationUrl;
}

function knowledgeGenerationConfig(
  env: NodeJS.ProcessEnv,
  processMode: string,
): KernelConfig["knowledgeGeneration"] {
  const provider = env["KNOWLEDGE_QA_PROVIDER"] ?? "extractive";
  if (provider !== "extractive" && provider !== "openai")
    throw configFailure("KNOWLEDGE_QA_PROVIDER must be extractive or openai");
  const model = env["KNOWLEDGE_QA_MODEL"] ?? "gpt-4.1-mini-2025-04-14";
  if (provider === "openai" && !phase11OpenAiModels.has(model))
    throw configFailure(
      "KNOWLEDGE_QA_MODEL must be a supported pinned OpenAI model",
    );
  if (
    provider === "openai" &&
    !boolean(env, "KNOWLEDGE_QA_DATA_EGRESS_ACKNOWLEDGED", false)
  )
    throw configFailure(
      "AI document processing requires KNOWLEDGE_QA_DATA_EGRESS_ACKNOWLEDGED=true",
    );
  if (provider === "openai" && processMode === "all")
    throw configFailure(
      "AI document processing requires isolated api and worker process modes",
    );
  return {
    provider,
    apiKey:
      provider === "openai" && processMode !== "worker"
        ? required(env, "KNOWLEDGE_QA_OPENAI_API_KEY")
        : null,
    model,
    timeoutMs: integer(env, "KNOWLEDGE_QA_TIMEOUT_MS", 25000),
  };
}
