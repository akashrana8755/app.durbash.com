import { hostname } from "node:os";

import type { Logger } from "pino";

import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  PostgresWorkQueue,
} from "@durbash/infra/postgres";
import { ResolveActor } from "@durbash/iam";
import { PostgresMembershipRepository } from "@durbash/iam/postgres";
import {
  GovernedLlmGateway,
  OpenAiResponsesProvider,
  ValidatedLlmGateway,
  type GovernedLlmObservation,
} from "@durbash/llm";
import { SystemClock, UuidV7Generator } from "@durbash/shared";
import type { ToolEnvironment } from "@durbash/tools";
import {
  DeterministicKnowledgeEmbeddingProvider,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
  type KnowledgeEmbeddingProvider,
} from "@durbash/knowledge";
import { PostgresKnowledgeIngestionRepository } from "@durbash/knowledge/postgres";

import type { KernelConfig } from "../config/index.js";
import { createLogger } from "../observability/index.js";
import {
  FoundationProbeOutboxHandler,
  LocalCaptureOutboxHandler,
  PHASE_ONE_OUTBOX_EVENT_TYPES,
  ComposedPhase1ModelGateway,
  Phase0Worker,
  Phase1AgentTurnJobHandler,
  Phase1MemoryPostTurnJobHandler,
  Phase10KnowledgeIngestionJobHandler,
  type Phase1LlmAdapterFactory,
} from "../worker/index.js";
import { PHASE_11_COMPATIBILITY } from "./schema-version.js";

const PHASE_TEN_OUTBOX_EVENT_TYPES = [
  "knowledge.ingestion.queued",
  "knowledge.version.activated",
] as const;

export interface WorkerApplication {
  readonly worker: Phase0Worker;
  readonly abortController: AbortController;
  readonly completion: Promise<void>;
  readonly logger: Logger;
  beginDrain(): void;
  close(): Promise<void>;
}

export interface CreateWorkerOptions {
  readonly runContinuously?: boolean;
  readonly workerId?: string;
  readonly llmAdapterFactory?: Phase1LlmAdapterFactory;
  readonly knowledgeEmbeddingProvider?: KnowledgeEmbeddingProvider;
}

export async function createWorker(
  config: KernelConfig,
  options: CreateWorkerOptions = {},
): Promise<WorkerApplication> {
  const logger = createLogger(config);
  const connection = new PostgresConnection({
    url: config.database.workerUrl,
    poolMin: config.database.poolMin,
    poolMax: config.database.poolMax,
    applicationName: "durbash-worker",
    statementTimeoutMs: config.database.statementTimeoutMs,
    lockTimeoutMs: config.database.lockTimeoutMs,
  });
  try {
    await connection.assertRuntimeRole("durbash_worker");
    await connection.assertMigrationCompatibility(PHASE_11_COMPATIBILITY);
  } catch (error) {
    await connection.destroy();
    throw error;
  }
  const unitOfWork = new PostgresTenantUnitOfWork(connection);
  const clock = new SystemClock();
  const ids = new UuidV7Generator();
  const knowledgeEmbeddingProvider =
    options.knowledgeEmbeddingProvider ??
    new DeterministicKnowledgeEmbeddingProvider();
  const knowledgeIngestionRepository = new PostgresKnowledgeIngestionRepository(
    ids,
  );
  const modelGatewayPolicy = {
    provider: config.llm.provider,
    model: config.llm.model,
    outputContractVersion: "phase1-v1",
    maxRequestBytes: config.llm.maxRequestBytes,
    maxResponseBytes: config.llm.maxResponseBytes,
    maxProviderInvocationIdBytes: config.llm.maxProviderInvocationIdLength,
    maxFinalTextBytes: config.llm.maxFinalResponseBytes,
    maxToolDefinitions: config.llm.maxToolDefinitions,
    maxToolCalls: config.llm.maxToolCallsPerResponse,
    maxToolArgumentBytes: config.llm.maxToolArgumentsBytes,
  } as const;
  const configuredLlmAdapterFactory =
    options.llmAdapterFactory ?? liveLlmAdapterFactory(config, logger);
  const modelGateway =
    configuredLlmAdapterFactory === undefined
      ? new ComposedPhase1ModelGateway(modelGatewayPolicy)
      : new ComposedPhase1ModelGateway(
          modelGatewayPolicy,
          configuredLlmAdapterFactory,
        );
  const outboxHandlers = [
    new FoundationProbeOutboxHandler(),
    ...(config.phase1Enabled
      ? PHASE_ONE_OUTBOX_EVENT_TYPES.map(
          (eventType) => new LocalCaptureOutboxHandler(eventType),
        )
      : []),
    ...(config.phase1Enabled
      ? PHASE_TEN_OUTBOX_EVENT_TYPES.map(
          (eventType) => new LocalCaptureOutboxHandler(eventType),
        )
      : []),
  ];
  const jobHandlers = config.phase1Enabled
    ? [
        new Phase1AgentTurnJobHandler(
          unitOfWork,
          clock,
          ids,
          toolEnvironment(config.environment),
          config.outbox.maxAttempts,
          config.worker.maxAttempts,
          modelGateway,
          {
            invocationTimeoutMs: config.llm.invocationTimeoutMs,
            leaseSafetyMarginMs: config.llm.leaseSafetyMarginMs,
            retryBackoffMs: config.llm.retryBackoffMs,
          },
          knowledgeEmbeddingProvider,
        ),
        new Phase1MemoryPostTurnJobHandler(
          unitOfWork,
          clock,
          ids,
          config.outbox.maxAttempts,
        ),
        new Phase10KnowledgeIngestionJobHandler(
          unitOfWork,
          knowledgeIngestionRepository,
          new KnowledgeArtifactProcessor({
            embeddingProvider: knowledgeEmbeddingProvider,
            extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
          }),
          config.worker.maxAttempts,
          config.outbox.maxAttempts,
        ),
      ]
    : [];
  const worker = new Phase0Worker(
    config,
    options.workerId ?? `${hostname()}:${process.pid}`,
    new PostgresWorkQueue(connection),
    unitOfWork,
    new ResolveActor(unitOfWork, new PostgresMembershipRepository()),
    outboxHandlers,
    clock,
    ids,
    logger,
    jobHandlers,
  );
  const abortController = new AbortController();
  const completion =
    options.runContinuously === false
      ? Promise.resolve()
      : worker.run(abortController.signal);
  let closePromise: Promise<void> | undefined;
  const beginDrain = (): void => abortController.abort();

  return {
    worker,
    abortController,
    completion,
    logger,
    beginDrain,
    close() {
      closePromise ??= (async () => {
        beginDrain();
        let drained: boolean;
        try {
          drained = await waitForDrain(
            completion,
            config.worker.drainTimeoutMs,
          );
        } catch (error) {
          await connection.destroy();
          throw error;
        }
        if (!drained) {
          void completion.catch((error: unknown) => {
            logger.error(
              { event_name: "worker.late_drain_failed", err: error },
              "worker failed after its drain deadline",
            );
          });
          void connection.destroy().catch((error: unknown) => {
            logger.error(
              { event_name: "worker.late_connection_close_failed", err: error },
              "worker connection failed to close after its drain deadline",
            );
          });
          throw new Error(
            `Worker did not drain within ${config.worker.drainTimeoutMs}ms`,
          );
        }
        await connection.destroy();
      })();
      return closePromise;
    },
  };
}

function liveLlmAdapterFactory(
  config: KernelConfig,
  logger: Logger,
): Phase1LlmAdapterFactory | undefined {
  if (config.llm.provider === "fake") return undefined;
  const llm = config.llm;
  if (config.processMode !== "worker" || llm.apiKey === null) {
    throw new Error(
      "OpenAI model execution requires an isolated worker with a credential",
    );
  }

  const provider = new OpenAiResponsesProvider({
    apiKey: llm.apiKey,
    project: llm.projectId,
    region: llm.region,
    maxRawResponseBytes: llm.maxResponseBytes,
  });
  const validatedProvider = new ValidatedLlmGateway(provider, {
    allowedProvider: "openai",
    allowedModel: llm.model,
    allowedOutputContractVersion: "phase1-v1",
    maxRequestBytes: llm.maxRequestBytes,
    maxResponseBytes: llm.maxResponseBytes,
    maxProviderInvocationIdBytes: llm.maxProviderInvocationIdLength,
    maxFinalTextBytes: llm.maxFinalResponseBytes,
    maxToolDefinitions: llm.maxToolDefinitions,
    maxToolCalls: llm.maxToolCallsPerResponse,
    maxToolArgumentBytes: llm.maxToolArgumentsBytes,
  });
  const governed = new GovernedLlmGateway(validatedProvider, {
    maxConcurrentInvocations: llm.maxConcurrentInvocations,
    rateLimitWindowMs: llm.rateLimitWindowMs,
    maxRequestsPerWindow: llm.maxRequestsPerWindow,
    maxOutputTokensPerWindow: llm.maxOutputTokensPerWindow,
    circuitBreakerFailureThreshold: llm.circuitBreakerFailureThreshold,
    circuitBreakerCooldownMs: llm.circuitBreakerCooldownMs,
    observe: (observation) => logLiveLlmObservation(llm, logger, observation),
  });

  // The same instance must serve every invocation so its process-local quota
  // and circuit state cannot be reset between durable attempts.
  return () => governed;
}

function logLiveLlmObservation(
  llm: Extract<KernelConfig["llm"], { readonly provider: "openai" }>,
  logger: Logger,
  observation: GovernedLlmObservation,
): void {
  logger.info(
    {
      event_name: "live_llm_gateway.observed",
      provider: llm.provider,
      model: llm.model,
      region: llm.region,
      retentionMode: llm.retentionMode,
      decision: observation.decision,
      durationMs: observation.durationMs,
      ...(observation.failureCode === undefined
        ? {}
        : { failureCode: observation.failureCode }),
      ...(observation.inputTokens === undefined
        ? {}
        : { inputTokens: observation.inputTokens }),
      ...(observation.outputTokens === undefined
        ? {}
        : { outputTokens: observation.outputTokens }),
    },
    "live model gateway observation",
  );
}

function toolEnvironment(
  environment: KernelConfig["environment"],
): ToolEnvironment {
  switch (environment) {
    case "development":
      return "DEVELOPMENT";
    case "test":
      return "TEST";
    case "production":
      return "PRODUCTION";
  }
}

async function waitForDrain(
  completion: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([completion.then(() => true), timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
