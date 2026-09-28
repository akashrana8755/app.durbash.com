import type { FastifyInstance } from "fastify";

import { GetAgent, ListAgents } from "@durbash/agent";
import { PostgresAgentRepository } from "@durbash/agent/postgres";
import { ResolveActor } from "@durbash/iam";
import {
  PostgresFederatedIdentityRepository,
  PostgresMembershipRepository,
} from "@durbash/iam/postgres";
import { ExecuteFoundationProbe, ReadFoundationStatus } from "@durbash/infra";
import {
  PostgresConnection,
  PostgresFoundationEffects,
  PostgresFoundationStatusRepository,
  PostgresIdempotencyStore,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import { PostgresKnowledgeIngestionRepository } from "@durbash/knowledge/postgres";
import {
  DeterministicKnowledgeEmbeddingProvider,
  GroundedKnowledgeQaGenerator,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
} from "@durbash/knowledge";
import {
  applicationFailure,
  SystemClock,
  UuidV7Generator,
} from "@durbash/shared";

import { createIdentityAuthenticator } from "../auth/index.js";
import { SignedTwilioWebhookService } from "../channel/index.js";
import type { KernelConfig } from "../config/index.js";
import { createHttpServer } from "../http/index.js";
import { SignedPageCursorCodec } from "../phase1/index.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { PostgresLoanHumanReplyQueueService } from "./postgres-loan-human-reply-queue-service.js";
import { PostgresLoanAdvisorQueueService } from "./postgres-loan-advisor-queue-service.js";
import { PostgresPhase1HttpService } from "./postgres-phase1-http-service.js";
import { PostgresKnowledgeHttpService } from "./postgres-knowledge-http-service.js";
import { PostgresKnowledgeCurationService } from "./postgres-knowledge-curation-service.js";
import { OpenAiKnowledgeQaModel } from "../knowledge/openai-knowledge-qa-model.js";
import { PostgresTwilioWebhookPersistence } from "./postgres-twilio-webhook-persistence.js";
import { RuntimeLifecycle } from "../runtime/index.js";
import { PHASE_12_COMPATIBILITY } from "./schema-version.js";

export interface KernelApplication {
  readonly http: FastifyInstance;
  readonly database: PostgresConnection;
  readonly lifecycle: RuntimeLifecycle;
  beginDrain(): void;
  close(): Promise<void>;
}

export interface CreateApplicationOptions {
  /** Internal deterministic-evaluation isolation; never sourced from runtime config. */
  readonly agentTurnQueueName?: string;
}

export async function createApplication(
  config: KernelConfig,
  options: CreateApplicationOptions = {},
): Promise<KernelApplication> {
  const clock = new SystemClock();
  const ids = new UuidV7Generator();
  const lifecycle = new RuntimeLifecycle();
  const database = new PostgresConnection({
    url: config.database.url,
    poolMin: config.database.poolMin,
    poolMax: config.database.poolMax,
    applicationName: "durbash-api",
    statementTimeoutMs: config.database.statementTimeoutMs,
    lockTimeoutMs: config.database.lockTimeoutMs,
  });
  try {
    await database.assertRuntimeRole("durbash_app");
    await database.assertMigrationCompatibility(PHASE_12_COMPATIBILITY);
  } catch (error) {
    await database.destroy();
    throw error;
  }
  const unitOfWork = new PostgresTenantUnitOfWork(database);
  const memberships = new PostgresMembershipRepository();
  const agents = new PostgresAgentRepository();
  const foundationStatus = new PostgresFoundationStatusRepository();
  const idempotency = new PostgresIdempotencyStore();
  const knowledgeIngestions = new PostgresKnowledgeIngestionRepository(ids);
  const authenticator = createIdentityAuthenticator(
    config.auth,
    new PostgresFederatedIdentityRepository(database),
  );
  const pageCursors =
    config.pagination.previousCursorSecret === null
      ? new SignedPageCursorCodec(config.pagination.cursorSecret)
      : new SignedPageCursorCodec(
          config.pagination.cursorSecret,
          config.pagination.previousCursorSecret,
        );
  const channelWebhookService =
    config.channel.provider === "twilio_sms"
      ? new SignedTwilioWebhookService(
          {
            accountSid: config.channel.accountSid,
            webhookAuthToken: requireWebhookAuthToken(
              config.channel.webhookAuthToken,
            ),
            webhookBaseUrl: config.channel.webhookBaseUrl,
          },
          new PostgresTwilioWebhookPersistence(database, unitOfWork, ids, {
            jobMaxAttempts: config.worker.maxAttempts,
            outboxMaxAttempts: config.outbox.maxAttempts,
            modelProvider: config.llm.provider,
            modelName: config.llm.model,
            ...(options.agentTurnQueueName === undefined
              ? {}
              : { agentTurnQueueName: options.agentTurnQueueName }),
          }),
        )
      : undefined;

  let http: FastifyInstance;
  try {
    http = await createHttpServer({
      config,
      clock,
      ids,
      database,
      lifecycle,
      migrationCompatibility: PHASE_12_COMPATIBILITY,
      loanWorkspaceService: new PostgresLoanWorkspaceService(unitOfWork),
      humanReplyQueueService: new PostgresLoanHumanReplyQueueService(
        unitOfWork,
        clock,
      ),
      advisorQueueService: new PostgresLoanAdvisorQueueService(
        unitOfWork,
        clock,
      ),
      authenticator,
      resolveActor: new ResolveActor(unitOfWork, memberships),
      listAgents: new ListAgents(unitOfWork, agents),
      getAgent: new GetAgent(unitOfWork, agents),
      readFoundationStatus: new ReadFoundationStatus(
        unitOfWork,
        foundationStatus,
      ),
      executeFoundationProbe: new ExecuteFoundationProbe(
        unitOfWork,
        idempotency,
        new PostgresFoundationEffects({
          jobMaxAttempts: config.worker.maxAttempts,
          outboxMaxAttempts: config.outbox.maxAttempts,
        }),
        clock,
        ids,
      ),
      phase1Service: new PostgresPhase1HttpService(
        unitOfWork,
        idempotency,
        clock,
        ids,
        pageCursors,
        {
          jobMaxAttempts: config.worker.maxAttempts,
          outboxMaxAttempts: config.outbox.maxAttempts,
          modelProvider: config.llm.provider,
          modelName: config.llm.model,
        },
      ),
      knowledgeService: new PostgresKnowledgeHttpService(
        unitOfWork,
        idempotency,
        knowledgeIngestions,
        clock,
        ids,
        {
          jobMaxAttempts: config.worker.maxAttempts,
          outboxMaxAttempts: config.outbox.maxAttempts,
        },
      ),
      knowledgeCurationService: new PostgresKnowledgeCurationService(
        unitOfWork,
        idempotency,
        knowledgeIngestions,
        new GroundedKnowledgeQaGenerator({
          processor: new KnowledgeArtifactProcessor({
            embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
            extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
          }),
          timeoutMs: config.knowledgeGeneration.timeoutMs,
          ...(config.knowledgeGeneration.provider === "openai"
            ? {
                model: new OpenAiKnowledgeQaModel({
                  apiKey: requireKnowledgeGenerationKey(
                    config.knowledgeGeneration.apiKey,
                  ),
                  model: config.knowledgeGeneration.model,
                  timeoutMs: config.knowledgeGeneration.timeoutMs,
                }),
              }
            : {}),
        }),
        clock,
        ids,
        {
          jobMaxAttempts: config.worker.maxAttempts,
          outboxMaxAttempts: config.outbox.maxAttempts,
        },
      ),
      ...(channelWebhookService === undefined ? {} : { channelWebhookService }),
    });
  } catch (error) {
    await database.destroy();
    throw error;
  }

  lifecycle.markReady();
  let closePromise: Promise<void> | undefined;
  const beginDrain = (): void => {
    if (lifecycle.state === "READY") lifecycle.beginDrain();
  };

  return {
    http,
    database,
    lifecycle,
    beginDrain,
    close() {
      closePromise ??= (async () => {
        beginDrain();
        let failure: unknown;
        try {
          await http.close();
        } catch (error) {
          failure = error;
        }
        try {
          await database.destroy();
        } catch (error) {
          failure =
            failure === undefined
              ? error
              : new AggregateError(
                  [failure, error],
                  "HTTP and database shutdown both failed",
                );
        }
        if (failure !== undefined) {
          if (!["STOPPED", "FAILED"].includes(lifecycle.state)) {
            lifecycle.markFailed();
          }
          throw failure instanceof Error
            ? failure
            : new Error("Application shutdown failed", { cause: failure });
        }
        if (lifecycle.state === "DRAINING") lifecycle.markStopped();
      })();
      return closePromise;
    },
  };
}

function requireWebhookAuthToken(value: string | null): string {
  if (value === null) {
    throw applicationFailure({
      code: "CHANNEL_WEBHOOK_CONFIG_INVALID",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "The channel webhook credential is unavailable",
    });
  }
  return value;
}

function requireKnowledgeGenerationKey(value: string | null): string {
  if (value === null)
    throw applicationFailure({
      code: "KNOWLEDGE_QA_CONFIG_INVALID",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "The document generation credential is unavailable",
    });
  return value;
}
