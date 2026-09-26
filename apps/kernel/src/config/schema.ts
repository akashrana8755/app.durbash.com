import { Type, type Static } from "@sinclair/typebox";

const LeaseMilliseconds = Type.Integer({ minimum: 1000, maximum: 900_000 });
const BoundedRuntimeMilliseconds = Type.Integer({
  minimum: 1000,
  maximum: 300_000,
});
const DatabasePoolMinimum = Type.Integer({ minimum: 0, maximum: 100 });
const DatabasePoolMaximum = Type.Integer({ minimum: 1, maximum: 100 });
const DatabaseTimeoutMilliseconds = Type.Integer({
  minimum: 1,
  maximum: 300_000,
});
const PollMilliseconds = Type.Integer({ minimum: 1, maximum: 300_000 });
const RetryAttempts = Type.Integer({ minimum: 1, maximum: 100 });
const BackoffMilliseconds = Type.Integer({
  minimum: 1,
  maximum: 3_600_000,
});

const LlmCommonProperties = {
  model: Type.String({ minLength: 1, maxLength: 256 }),
  invocationTimeoutMs: Type.Integer({ minimum: 100, maximum: 30_000 }),
  leaseSafetyMarginMs: Type.Integer({ minimum: 50, maximum: 5000 }),
  maxRequestBytes: Type.Integer({ minimum: 4096, maximum: 1_048_576 }),
  maxResponseBytes: Type.Integer({ minimum: 1024, maximum: 262_144 }),
  retryBackoffMs: Type.Integer({ minimum: 0, maximum: 10_000 }),
  maxProviderInvocationIdLength: Type.Integer({
    minimum: 32,
    maximum: 512,
  }),
  maxToolDefinitions: Type.Integer({ minimum: 1, maximum: 64 }),
  maxToolCallsPerResponse: Type.Integer({ minimum: 1, maximum: 8 }),
  maxToolArgumentsBytes: Type.Integer({ minimum: 256, maximum: 65_536 }),
  maxFinalResponseBytes: Type.Integer({ minimum: 256, maximum: 32_768 }),
} as const;

const FakeLlmConfigSchema = Type.Object(
  {
    provider: Type.Literal("fake"),
    ...LlmCommonProperties,
  },
  { additionalProperties: false },
);

const OpenAiRegionSchema = Type.Union([
  Type.Literal("global"),
  Type.Literal("us"),
  Type.Literal("eu"),
]);

const OpenAiRetentionModeSchema = Type.Union([
  Type.Literal("standard"),
  Type.Literal("modified_abuse_monitoring"),
  Type.Literal("zero_data_retention"),
]);

const OpenAiLlmConfigSchema = Type.Object(
  {
    provider: Type.Literal("openai"),
    ...LlmCommonProperties,
    /** API-only processes deliberately receive null after credential scrubbing. */
    apiKey: Type.Union([
      Type.String({ minLength: 20, maxLength: 4096 }),
      Type.Null(),
    ]),
    projectId: Type.String({ minLength: 1, maxLength: 256 }),
    region: OpenAiRegionSchema,
    retentionMode: OpenAiRetentionModeSchema,
    dataEgressAcknowledged: Type.Literal(true),
    maxConcurrentInvocations: Type.Integer({ minimum: 1, maximum: 100 }),
    rateLimitWindowMs: Type.Integer({ minimum: 1000, maximum: 3_600_000 }),
    maxRequestsPerWindow: Type.Integer({ minimum: 1, maximum: 100_000 }),
    maxOutputTokensPerWindow: Type.Integer({
      minimum: 1,
      maximum: 100_000_000,
    }),
    circuitBreakerFailureThreshold: Type.Integer({ minimum: 1, maximum: 100 }),
    circuitBreakerCooldownMs: Type.Integer({
      minimum: 1000,
      maximum: 3_600_000,
    }),
  },
  { additionalProperties: false },
);

const DisabledChannelConfigSchema = Type.Object(
  {
    provider: Type.Literal("disabled"),
  },
  { additionalProperties: false },
);

const TwilioSmsChannelConfigSchema = Type.Object(
  {
    provider: Type.Literal("twilio_sms"),
    accountSid: Type.String({ pattern: "^AC[0-9A-Fa-f]{32}$" }),
    webhookBaseUrl: Type.String({ minLength: 1, maxLength: 2048 }),
    /** Worker-only processes deliberately receive null after credential scrubbing. */
    webhookAuthToken: Type.Union([
      Type.String({ minLength: 16, maxLength: 4096 }),
      Type.Null(),
    ]),
    /** API-only processes deliberately receive null after credential scrubbing. */
    apiKeySid: Type.Union([
      Type.String({ pattern: "^SK[0-9A-Fa-f]{32}$" }),
      Type.Null(),
    ]),
    /** API-only processes deliberately receive null after credential scrubbing. */
    apiKeySecret: Type.Union([
      Type.String({ minLength: 16, maxLength: 4096 }),
      Type.Null(),
    ]),
    /** API-only processes deliberately receive null after credential scrubbing. */
    servicePrincipalId: Type.Union([
      Type.String({
        pattern:
          "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
      }),
      Type.Null(),
    ]),
    dataEgressAcknowledged: Type.Literal(true),
    invocationTimeoutMs: Type.Integer({ minimum: 100, maximum: 30_000 }),
    maxResponseBytes: Type.Integer({ minimum: 1024, maximum: 262_144 }),
    maxOutboundAttempts: Type.Integer({ minimum: 1, maximum: 10 }),
  },
  { additionalProperties: false },
);

const DevJwtAuthConfigSchema = Type.Object(
  {
    mode: Type.Literal("dev_jwt"),
    issuer: Type.String({ minLength: 1, maxLength: 2048 }),
    audience: Type.String({ minLength: 1, maxLength: 512 }),
    secret: Type.String({ minLength: 32 }),
    ttlSeconds: Type.Integer({ minimum: 60, maximum: 86_400 }),
  },
  { additionalProperties: false },
);

const OidcAlgorithmSchema = Type.Union([
  Type.Literal("RS256"),
  Type.Literal("PS256"),
  Type.Literal("ES256"),
  Type.Literal("EdDSA"),
]);

const OidcAuthConfigSchema = Type.Object(
  {
    mode: Type.Literal("oidc"),
    issuer: Type.String({ minLength: 1, maxLength: 2048 }),
    audience: Type.String({ minLength: 1, maxLength: 512 }),
    jwksUrl: Type.String({ minLength: 1, maxLength: 2048 }),
    allowedAlgorithms: Type.Array(OidcAlgorithmSchema, {
      minItems: 1,
      maxItems: 4,
      uniqueItems: true,
    }),
    requiredTokenType: Type.String({ minLength: 1, maxLength: 64 }),
    clockToleranceSeconds: Type.Integer({ minimum: 0, maximum: 60 }),
    maxTokenLifetimeSeconds: Type.Integer({ minimum: 60, maximum: 86_400 }),
    jwksTimeoutMs: Type.Integer({ minimum: 100, maximum: 30_000 }),
    jwksCooldownMs: Type.Integer({ minimum: 1000, maximum: 3_600_000 }),
    jwksCacheMaxAgeMs: Type.Integer({ minimum: 1000, maximum: 86_400_000 }),
  },
  { additionalProperties: false },
);

export const KernelConfigSchema = Type.Object(
  {
    environment: Type.Union([
      Type.Literal("development"),
      Type.Literal("test"),
      Type.Literal("production"),
    ]),
    host: Type.String({ minLength: 1 }),
    port: Type.Integer({ minimum: 1, maximum: 65_535 }),
    processMode: Type.Union([
      Type.Literal("api"),
      Type.Literal("worker"),
      Type.Literal("all"),
    ]),
    phase1Enabled: Type.Boolean(),
    internalHarnessEnabled: Type.Boolean(),
    repository: Type.Literal("postgres"),
    http: Type.Object(
      {
        bodyLimitBytes: Type.Integer({ minimum: 1024, maximum: 1_048_576 }),
        requestTimeoutMs: BoundedRuntimeMilliseconds,
        connectionTimeoutMs: BoundedRuntimeMilliseconds,
        keepAliveTimeoutMs: BoundedRuntimeMilliseconds,
        maxRequestsPerSocket: Type.Integer({ minimum: 1, maximum: 100_000 }),
        maxConcurrentRequests: Type.Integer({ minimum: 1, maximum: 10_000 }),
        rateLimitWindowMs: Type.Integer({ minimum: 1000, maximum: 3_600_000 }),
        readRequestsPerWindow: Type.Integer({ minimum: 1, maximum: 1_000_000 }),
        writeRequestsPerWindow: Type.Integer({
          minimum: 1,
          maximum: 1_000_000,
        }),
        rateLimitMaxPrincipals: Type.Integer({
          minimum: 1,
          maximum: 1_000_000,
        }),
      },
      { additionalProperties: false },
    ),
    runtime: Type.Object(
      {
        shutdownTimeoutMs: BoundedRuntimeMilliseconds,
      },
      { additionalProperties: false },
    ),
    database: Type.Object(
      {
        url: Type.String({ minLength: 1 }),
        workerUrl: Type.String({ minLength: 1 }),
        migrationUrl: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
        poolMin: DatabasePoolMinimum,
        poolMax: DatabasePoolMaximum,
        statementTimeoutMs: DatabaseTimeoutMilliseconds,
        lockTimeoutMs: DatabaseTimeoutMilliseconds,
      },
      { additionalProperties: false },
    ),
    auth: Type.Union([DevJwtAuthConfigSchema, OidcAuthConfigSchema]),
    pagination: Type.Object(
      {
        cursorSecret: Type.String({ minLength: 32 }),
        previousCursorSecret: Type.Union([
          Type.String({ minLength: 32 }),
          Type.Null(),
        ]),
      },
      { additionalProperties: false },
    ),
    worker: Type.Object(
      {
        enabled: Type.Boolean(),
        pollIntervalMs: PollMilliseconds,
        leaseMs: LeaseMilliseconds,
        maxAttempts: RetryAttempts,
        batchSize: Type.Integer({ minimum: 1, maximum: 100 }),
        drainTimeoutMs: Type.Integer({ minimum: 1000, maximum: 300_000 }),
        backoffBaseMs: BackoffMilliseconds,
        backoffCapMs: BackoffMilliseconds,
      },
      { additionalProperties: false },
    ),
    outbox: Type.Object(
      {
        enabled: Type.Boolean(),
        pollIntervalMs: PollMilliseconds,
        leaseMs: LeaseMilliseconds,
        maxAttempts: RetryAttempts,
        backoffBaseMs: BackoffMilliseconds,
        backoffCapMs: BackoffMilliseconds,
        consumerName: Type.String({ minLength: 1, maxLength: 128 }),
        handlerVersion: Type.Integer({
          minimum: 1,
          maximum: 2_147_483_647,
        }),
      },
      { additionalProperties: false },
    ),
    channel: Type.Union([
      DisabledChannelConfigSchema,
      TwilioSmsChannelConfigSchema,
    ]),
    llm: Type.Union([FakeLlmConfigSchema, OpenAiLlmConfigSchema]),
    knowledgeGeneration: Type.Object(
      {
        provider: Type.Union([
          Type.Literal("extractive"),
          Type.Literal("openai"),
        ]),
        apiKey: Type.Union([
          Type.String({ minLength: 20, maxLength: 4096 }),
          Type.Null(),
        ]),
        model: Type.String({ minLength: 1, maxLength: 128 }),
        timeoutMs: Type.Integer({ minimum: 1000, maximum: 180000 }),
      },
      { additionalProperties: false },
    ),
    logging: Type.Object(
      {
        level: Type.Union([
          Type.Literal("trace"),
          Type.Literal("debug"),
          Type.Literal("info"),
          Type.Literal("warn"),
          Type.Literal("error"),
          Type.Literal("fatal"),
        ]),
        pretty: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    observability: Type.Object(
      {
        metricsEnabled: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type KernelConfig = Static<typeof KernelConfigSchema>;
export type DevJwtAuthConfig = Static<typeof DevJwtAuthConfigSchema>;
export type OidcAuthConfig = Static<typeof OidcAuthConfigSchema>;
export type OidcAlgorithm = Static<typeof OidcAlgorithmSchema>;
export type OpenAiRegion = Static<typeof OpenAiRegionSchema>;
export type OpenAiRetentionMode = Static<typeof OpenAiRetentionModeSchema>;
export type ChannelConfig = KernelConfig["channel"];
export type TwilioSmsChannelConfig = Static<
  typeof TwilioSmsChannelConfigSchema
>;
