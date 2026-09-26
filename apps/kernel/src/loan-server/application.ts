import { ResolveActor } from "@durbash/iam";
import { PostgresMembershipRepository } from "@durbash/iam/postgres";
import {
  PostgresConnection,
  PostgresIdempotencyStore,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  DeterministicKnowledgeEmbeddingProvider,
  GroundedKnowledgeQaGenerator,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
} from "@durbash/knowledge";
import { PostgresKnowledgeIngestionRepository } from "@durbash/knowledge/postgres";
import {
  applicationFailure,
  requestId,
  traceId,
  SystemClock,
  UuidV7Generator,
} from "@durbash/shared";

import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanHumanReplyQueueService } from "../composition/postgres-loan-human-reply-queue-service.js";
import { PostgresKnowledgeCurationService } from "../composition/postgres-knowledge-curation-service.js";
import { PostgresLoanContextService } from "../composition/postgres-loan-context-service.js";
import { PostgresLoanContextKnowledgeProvider } from "../composition/postgres-loan-context-knowledge.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import type { LoanWhatsappConfig } from "../loan-whatsapp/config.js";
import { createWhapAdapter } from "../loan-whatsapp/whap-adapter.js";
import { PostgresLoanToolService } from "../composition/postgres-loan-tool-service.js";
import { PostgresLoanResponseService } from "../composition/postgres-loan-response-service.js";
import { PostgresLoanDocumentService } from "../composition/postgres-loan-document-service.js";
import { PostgresLoanLibraryService } from "../composition/postgres-loan-library-service.js";
import { PostgresLoanDocumentExtractionService } from "../composition/postgres-loan-document-extraction-service.js";
import { createLoanDocumentExtractor } from "../loan-documents/extraction.js";
import type { LoanDocumentExtractionConfig } from "../loan-documents/extraction-config.js";
import { PostgresLoanOutboundService } from "../composition/postgres-loan-outbound-service.js";
import { PostgresLoanFollowUpService } from "../composition/postgres-loan-followup-service.js";
import { LocalLoanPrivateFileStore } from "../loan-documents/private-file-store.js";
import { LocalWhapMediaProvider } from "../loan-documents/local-media-provider.js";
import {
  createLoanResponseModel,
  type LoanResponseModelConfig,
} from "../loan-response/model.js";
import type { LoanResponseModel } from "../loan-response/contracts.js";
import { KERNEL_MIGRATION_VERSION } from "../composition/schema-version.js";
import { RuntimeLifecycle } from "../runtime/index.js";
import { LoanAccessKeyAuthenticator } from "./authenticator.js";
import type { LoanServerConfig } from "./config.js";
import { createLoanHttpServer } from "./http-server.js";

export async function createLoanApplication(
  config: LoanServerConfig,
  whatsapp?: LoanWhatsappConfig,
  options: {
    response?: LoanResponseModelConfig;
    documents?: { storageDirectory: string; mediaBaseUrl: string };
    extraction?: LoanDocumentExtractionConfig;
    modelOverride?: LoanResponseModel;
  } = {},
) {
  if (
    (options.response !== undefined ||
      options.documents !== undefined ||
      options.extraction !== undefined ||
      options.modelOverride !== undefined) &&
    whatsapp === undefined
  )
    throw new Error(
      "Loan responses and chat files currently require the explicit local Whap environment",
    );
  if (options.modelOverride !== undefined && process.env["NODE_ENV"] !== "test")
    throw new Error("Model overrides are restricted to tests");
  if (options.extraction !== undefined && options.documents === undefined)
    throw new Error("Document extraction requires private document storage");
  if (
    whatsapp !== undefined &&
    (process.env["NODE_ENV"] === "production" ||
      !["127.0.0.1", "::1"].includes(config.host) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(
        new URL(config.databaseUrl).hostname,
      ) ||
      whatsapp.accounts.some(
        (account) => account.workspaceId !== config.workspaceId,
      ))
  ) {
    throw new Error(
      "Whap is restricted to an explicitly configured local workspace",
    );
  }
  const database = new PostgresConnection({
    url: config.databaseUrl,
    poolMin: 0,
    poolMax: 10,
    applicationName: "durbash-loan-server",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 2000,
  });
  const migrationCompatibility = {
    minimum: KERNEL_MIGRATION_VERSION,
    maximum: KERNEL_MIGRATION_VERSION,
  };
  const lifecycle = new RuntimeLifecycle();
  try {
    await database.assertRuntimeRole("durbash_app");
    await database.assertMigrationCompatibility(migrationCompatibility);
    const unitOfWork = new PostgresTenantUnitOfWork(database);
    const clock = new SystemClock();
    const ids = new UuidV7Generator();
    const resolveActor = new ResolveActor(
      unitOfWork,
      new PostgresMembershipRepository(),
    );
    const contextService = new PostgresLoanContextService(
      unitOfWork,
      new PostgresLoanContextKnowledgeProvider(unitOfWork),
      clock,
      ids,
      {
        // Conservative UTF-8 byte budget includes the uploaded agent and tool registry.
        // Leave room for the optional tool-result continuation in a normal campaign.
        inputTokenLimit: 64_000,
        knowledgeTokenLimit: 2_500,
        enableTools: options.response !== undefined,
      },
    );
    const whatsappService = new PostgresLoanWhatsappService(unitOfWork);
    const documentFileStore =
      options.documents === undefined
        ? undefined
        : new LocalLoanPrivateFileStore(options.documents.storageDirectory);
    const libraryService =
      documentFileStore === undefined
        ? undefined
        : new PostgresLoanLibraryService(unitOfWork, documentFileStore, clock);
    const outboundService =
      whatsapp === undefined
        ? undefined
        : new PostgresLoanOutboundService(
            unitOfWork,
            whatsappService,
            createWhapAdapter(whatsapp),
            whatsapp.accounts[0]!.accountId,
            clock,
            libraryService,
          );
    const followUpService =
      outboundService === undefined
        ? undefined
        : new PostgresLoanFollowUpService(unitOfWork, outboundService, clock);
    const documentService =
      options.documents === undefined || whatsapp === undefined
        ? undefined
        : new PostgresLoanDocumentService(
            unitOfWork,
            documentFileStore!,
            new LocalWhapMediaProvider(
              options.documents.mediaBaseUrl,
              whatsapp.accounts.map((account) => account.accountId),
            ),
          );
    const documentExtractionService =
      options.extraction === undefined || documentFileStore === undefined
        ? undefined
        : new PostgresLoanDocumentExtractionService(
            unitOfWork,
            documentFileStore,
            createLoanDocumentExtractor(options.extraction),
            clock,
          );
    const verifyKnowledge =
      contextService.verifyKnowledgeInScope.bind(contextService);
    const toolService = new PostgresLoanToolService(
      unitOfWork,
      clock,
      ids,
      verifyKnowledge,
    );
    const responseService =
      options.response === undefined || whatsapp === undefined
        ? undefined
        : new PostgresLoanResponseService(
            unitOfWork,
            contextService,
            toolService,
            options.modelOverride ?? createLoanResponseModel(options.response),
            createWhapAdapter(whatsapp),
            clock,
            ids,
            verifyKnowledge,
            libraryService,
          );
    const whatsappHandler =
      whatsapp === undefined
        ? undefined
        : new LoanWhatsappIncomingHandler(
            whatsappService,
            responseService ?? contextService,
            async (accountId, requestId, traceId) => {
              if (
                !whatsapp.accounts.some(
                  (account) =>
                    account.accountId === accountId &&
                    account.workspaceId === config.workspaceId,
                )
              ) {
                throw applicationFailure({
                  code: "WHAP_ACCOUNT_UNKNOWN",
                  category: "AUTHORIZATION",
                  retryable: false,
                  safeMessage: "Unknown receiving account",
                });
              }
              return resolveActor.execute({
                requestId,
                traceId,
                workspaceId: config.workspaceId,
                principalId: config.principalId,
                principalType: "HUMAN",
                authenticationMethod: "WEBHOOK",
              });
            },
            documentService,
          );
    const http = await createLoanHttpServer({
      authenticator: new LoanAccessKeyAuthenticator(config),
      resolveActor,
      contextService,
      whatsappService,
      ...(documentService === undefined ? {} : { documentService }),
      ...(libraryService === undefined ? {} : { libraryService }),
      ...(documentExtractionService === undefined
        ? {}
        : { documentExtractionService }),
      ...(responseService === undefined ? {} : { responseService }),
      ...(outboundService === undefined ? {} : { outboundService }),
      followUpsEnabled: followUpService !== undefined,
      ...(whatsappHandler === undefined || whatsapp === undefined
        ? {}
        : {
            whatsapp: {
              handler: whatsappHandler,
              webhookSecret: whatsapp.webhookSecret,
            },
          }),
      service: new PostgresLoanWorkspaceService(unitOfWork),
      humanReplyQueueService: new PostgresLoanHumanReplyQueueService(
        unitOfWork,
        clock,
      ),
      knowledgeCurationService: new PostgresKnowledgeCurationService(
        unitOfWork,
        new PostgresIdempotencyStore(),
        new PostgresKnowledgeIngestionRepository(ids),
        // Local drafts retain source passages. Public deployment does not infer
        // authorization to transmit customer documents to a model provider.
        new GroundedKnowledgeQaGenerator({
          processor: new KnowledgeArtifactProcessor({
            embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
            extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
          }),
          timeoutMs: 120_000,
        }),
        clock,
        ids,
        { jobMaxAttempts: 5, outboxMaxAttempts: 5 },
      ),
      clock,
      ids,
      database,
      migrationCompatibility,
      lifecycle,
    });
    lifecycle.markReady();
    let followUpRun: Promise<void> | undefined;
    const followUpTimer =
      followUpService === undefined
        ? undefined
        : setInterval(() => {
            if (
              followUpRun !== undefined ||
              !lifecycle.readiness().acceptingRequests
            )
              return;
            followUpRun = (async () => {
              const actor = await resolveActor.execute({
                requestId: requestId(ids.next()),
                traceId: traceId(ids.next()),
                workspaceId: config.workspaceId,
                principalId: config.principalId,
                principalType: "HUMAN",
                authenticationMethod: "API_KEY",
              });
              await followUpService.tick(actor);
            })()
              .catch(() => {
                http.log.warn(
                  { code: "LOAN_FOLLOWUP_TICK_FAILED" },
                  "Local follow-up processing will retry",
                );
              })
              .finally(() => {
                followUpRun = undefined;
              });
          }, 10_000);
    followUpTimer?.unref();
    let extractionRun: Promise<void> | undefined;
    const extractionTimer =
      documentExtractionService === undefined
        ? undefined
        : setInterval(() => {
            if (
              extractionRun !== undefined ||
              !lifecycle.readiness().acceptingRequests
            )
              return;
            extractionRun = (async () => {
              const actor = await resolveActor.execute({
                requestId: requestId(ids.next()),
                traceId: traceId(ids.next()),
                workspaceId: config.workspaceId,
                principalId: config.principalId,
                principalType: "HUMAN",
                authenticationMethod: "API_KEY",
              });
              await documentExtractionService.tick(actor, { limit: 5 });
            })()
              .catch(() => {
                http.log.warn(
                  { code: "LOAN_DOCUMENT_EXTRACTION_TICK_FAILED" },
                  "Private document extraction will retry",
                );
              })
              .finally(() => {
                extractionRun = undefined;
              });
          }, 5_000);
    extractionTimer?.unref();
    let closing: Promise<void> | undefined;
    return {
      http,
      async close(): Promise<void> {
        closing ??= (async () => {
          lifecycle.beginDrain();
          if (followUpTimer !== undefined) clearInterval(followUpTimer);
          if (extractionTimer !== undefined) clearInterval(extractionTimer);
          try {
            await http.close();
            await followUpRun;
            await extractionRun;
          } finally {
            await database.destroy();
          }
          lifecycle.markStopped();
        })();
        await closing;
      },
    };
  } catch (error) {
    await database.destroy();
    throw error;
  }
}
