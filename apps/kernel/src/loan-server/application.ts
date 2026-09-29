import { PostgresLoanSimulatorService } from "../composition/postgres-loan-simulator-service.js";
import { withHostedSimulatorTransport } from "./simulator-transport.js";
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
  type TenantScope,
} from "@durbash/shared";

import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanHumanReplyQueueService } from "../composition/postgres-loan-human-reply-queue-service.js";
import { PostgresLoanAdvisorQueueService } from "../composition/postgres-loan-advisor-queue-service.js";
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
import type { LoanStaffConfig } from "../loan-staff/config.js";
import { PostgresLoanStaffService } from "../composition/postgres-loan-staff-service.js";
import { LoanStaffAuthService } from "../loan-staff/service.js";
import { PostgresLoanStaffAccessService } from "../composition/postgres-loan-staff-access-service.js";
import { resolveLoanAutomationActor } from "./automation-identity.js";
import type { LoanAiProviderConfig } from "../loan-ai-provider/config.js";
import { PostgresLoanAiProviderService } from "../composition/postgres-loan-ai-provider-service.js";
import { PostgresLoanWhatsappCloudService } from "../composition/postgres-loan-whatsapp-cloud-service.js";
import { PostgresLoanCloudInbox } from "../composition/postgres-loan-cloud-inbox.js";
import type { LoanWhatsappCloudConfig } from "../loan-whatsapp-cloud/config.js";
import type {
  CloudWebhookConnection,
  CloudWhatsappStatus,
} from "../loan-whatsapp-cloud/webhook.js";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanMediaProvider } from "../loan-documents/contracts.js";
import type { LoanWhatsappCloudRuntime } from "../loan-whatsapp-cloud/contracts.js";
import {
  CloudWhatsappTemplateUnavailableError,
  createCloudWhatsappAdapter,
} from "../loan-whatsapp-cloud/adapter.js";
import { createManagedWhatsappTransport } from "../loan-whatsapp-cloud/managed-transport.js";
import {
  assertCloudAdmissionEnabled,
  campaignMessagingAccount,
  cloudRoutingFailure,
} from "../loan-whatsapp-cloud/routing.js";
import {
  createManagedLoanDocumentExtractor,
  createManagedLoanResponseModel,
} from "../loan-ai-provider/runtime.js";

export async function createLoanApplication(
  config: LoanServerConfig,
  whatsapp?: LoanWhatsappConfig,
  options: {
    response?: LoanResponseModelConfig;
    documents?: { storageDirectory: string; mediaBaseUrl?: string };
    extraction?: LoanDocumentExtractionConfig;
    modelOverride?: LoanResponseModel;
    staff?: LoanStaffConfig;
    aiProvider?: LoanAiProviderConfig;
    whatsappCloud?: LoanWhatsappCloudConfig;
    simulator?: boolean;
  } = {},
) {
  if (Boolean(config.staffEnabled) !== Boolean(options.staff))
    throw new Error(
      "Staff authentication configuration must be explicitly complete",
    );
  if (
    options.simulator &&
    (!options.staff ||
      !config.automationPrincipalId ||
      !options.response ||
      !options.documents ||
      whatsapp)
  )
    throw new Error(
      "Hosted simulation requires staff, independent automation, response model and private files without the local Whap proxy",
    );
  if (options.aiProvider && !options.staff)
    throw new Error("AI provider settings require staff authentication");
  if (
    (options.response?.provider === "managed-openai" ||
      options.extraction?.managedOpenai) &&
    !options.aiProvider
  )
    throw new Error("Managed OpenAI requires AI provider settings");
  if (config.staffEnabled && whatsapp && !config.automationPrincipalId)
    throw new Error(
      "Staff-enabled messaging requires an independent automation identity",
    );
  if (
    (options.response !== undefined ||
      options.documents !== undefined ||
      options.extraction !== undefined ||
      options.modelOverride !== undefined) &&
    whatsapp === undefined &&
    !options.whatsappCloud &&
    !options.simulator
  )
    throw new Error(
      "Loan responses and chat files require a configured messaging runtime",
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
    const workspaceService = new PostgresLoanWorkspaceService(unitOfWork);
    const staffRepository = options.staff
      ? new PostgresLoanStaffService(unitOfWork, options.staff, config)
      : undefined;
    const staffService =
      options.staff && staffRepository
        ? new LoanStaffAuthService(
            staffRepository,
            options.staff,
            config.workspaceId,
          )
        : undefined;
    const staffAccessService = staffService
      ? new PostgresLoanStaffAccessService(unitOfWork, workspaceService)
      : undefined;
    const aiProviderService = options.aiProvider
      ? new PostgresLoanAiProviderService(unitOfWork, options.aiProvider)
      : undefined;
    const automationActor = () =>
      resolveLoanAutomationActor(
        config,
        resolveActor,
        requestId(ids.next()),
        traceId(ids.next()),
        "API_KEY",
      );
    const cloudService =
      options.whatsappCloud && options.staff
        ? new PostgresLoanWhatsappCloudService(
            unitOfWork,
            {
              ...options.whatsappCloud,
              runtimeAvailable: Boolean(
                config.automationPrincipalId &&
                options.response &&
                options.documents,
              ),
            },
            {
              validate: async (credentials) => {
                try {
                  await createCloudWhatsappAdapter(
                    credentials,
                  ).validateConnection();
                  return { success: true, errorCode: null };
                } catch {
                  return { success: false, errorCode: "INVALID_CREDENTIALS" };
                }
              },
              templates: async (credentials) => {
                const templates =
                  await createCloudWhatsappAdapter(
                    credentials,
                  ).listApprovedTemplates();
                return templates
                  .filter(
                    (t) =>
                      t.components.length === 1 &&
                      t.components[0]?.["type"] === "BODY" &&
                      typeof t.components[0]?.["text"] === "string",
                  )
                  .map((t) => ({
                    id: t.id,
                    name: t.name,
                    language: t.language,
                    category: t.category,
                    body: t.components[0]!["text"] as string,
                    parameters: [
                      ...new Set(
                        [
                          ...(t.components[0]!["text"] as string).matchAll(
                            /\{\{\s*([^{}]+?)\s*\}\}/g,
                          ),
                        ].map((m) => m[1]!),
                      ),
                    ],
                  }));
              },
              sendTest: async (credentials, message) => {
                try {
                  const adapter = createCloudWhatsappAdapter(credentials);
                  const result = await adapter.sendTemplate({
                    recipient: message.recipient,
                    template: {
                      name: message.templateName,
                      language: message.language,
                    },
                    requireStaticBody: true,
                  });
                  return { success: true, errorCode: null, ...result };
                } catch (error) {
                  return {
                    success: false,
                    errorCode:
                      error instanceof CloudWhatsappTemplateUnavailableError
                        ? "TEMPLATE_UNAVAILABLE"
                        : "PROVIDER_UNAVAILABLE",
                  };
                }
              },
            },
          )
        : undefined;
    const cloudConnection = async () =>
      cloudService?.resolveForRuntime(await automationActor());
    const cloudInbox = cloudService
      ? new PostgresLoanCloudInbox(unitOfWork)
      : undefined;
    const whapMedia =
      whatsapp && options.documents?.mediaBaseUrl
        ? new LocalWhapMediaProvider(
            options.documents.mediaBaseUrl,
            whatsapp.accounts.map((a) => a.accountId),
          )
        : undefined;
    const documentFileStore =
      options.documents === undefined
        ? undefined
        : new LocalLoanPrivateFileStore(options.documents.storageDirectory);
    const simulatorService = options.simulator
      ? new PostgresLoanSimulatorService(unitOfWork, documentFileStore!)
      : undefined;
    const baseMessagingSender = cloudService
      ? createManagedWhatsappTransport({
          unitOfWork,
          actor: automationActor,
          connection: cloudConnection,
          allowLive: options.whatsappCloud!.allowLive,
          ...(whatsapp
            ? {
                whap: {
                  accountId: whatsapp.accounts[0]!.accountId,
                  sender: createWhapAdapter(whatsapp),
                  ...(whapMedia ? { media: whapMedia } : {}),
                },
              }
            : {}),
        })
      : whatsapp
        ? createWhapAdapter(whatsapp)
        : undefined;
    const messagingSender = simulatorService
      ? withHostedSimulatorTransport(
          simulatorService.transport(automationActor),
          baseMessagingSender as typeof baseMessagingSender & LoanMediaProvider,
        )
      : baseMessagingSender;
    const resolveAiCredentials = async () =>
      aiProviderService!.resolveForRuntime(
        await resolveLoanAutomationActor(
          config,
          resolveActor,
          requestId(ids.next()),
          traceId(ids.next()),
          "API_KEY",
        ),
      );
    if (
      config.automationPrincipalId &&
      (whatsapp || options.extraction || options.simulator)
    )
      await resolveLoanAutomationActor(
        config,
        resolveActor,
        requestId(ids.next()),
        traceId(ids.next()),
        "API_KEY",
      );
    const contextService = new PostgresLoanContextService(
      unitOfWork,
      new PostgresLoanContextKnowledgeProvider(unitOfWork),
      clock,
      ids,
      {
        // Conservative UTF-8 byte budget includes the uploaded agent and tool registry.
        // Leave room for the optional tool-result continuation in a normal campaign.
        inputTokenLimit: 128_000,
        knowledgeTokenLimit: 2_500,
        enableTools: options.response !== undefined,
      },
    );
    const routing =
      cloudService || simulatorService
        ? {
            accountForCampaign: async (
              scope: TenantScope,
              campaignId: string,
            ) =>
              (await simulatorService?.accountForCampaign(scope, campaignId)) ??
              (await campaignMessagingAccount(
                scope,
                campaignId,
                whatsapp?.accounts[0]?.accountId,
              )),
          }
        : undefined;
    const whatsappService = new PostgresLoanWhatsappService(
      unitOfWork,
      routing
        ? async (scope, message, campaignId) => {
            if (
              !campaignId &&
              whatsapp?.accounts.some(
                (account) => account.accountId === message.accountId,
              )
            )
              return;
            if (message.accountId.startsWith("simulator:")) {
              if (!simulatorService || !campaignId)
                throw cloudRoutingFailure("WHATSAPP_CONNECTION_MISMATCH");
              await simulatorService.assertAdmission(
                scope,
                message,
                campaignId,
              );
            }
            if (message.accountId.startsWith("meta:")) {
              const current = await cloudConnection();
              assertCloudAdmissionEnabled(current, message.occurredAt);
            }
            if (
              !campaignId ||
              (await routing.accountForCampaign(scope, campaignId)) !==
                message.accountId
            )
              throw cloudRoutingFailure("WHATSAPP_CONNECTION_MISMATCH");
          }
        : undefined,
    );
    const libraryService =
      documentFileStore === undefined
        ? undefined
        : new PostgresLoanLibraryService(unitOfWork, documentFileStore, clock);
    const outboundService =
      messagingSender === undefined
        ? undefined
        : new PostgresLoanOutboundService(
            unitOfWork,
            whatsappService,
            messagingSender,
            whatsapp?.accounts[0]?.accountId ?? "cloud-unassigned",
            clock,
            libraryService,
            routing,
          );
    const followUpService =
      outboundService === undefined
        ? undefined
        : new PostgresLoanFollowUpService(unitOfWork, outboundService, clock);
    const documentService =
      options.documents === undefined || messagingSender === undefined
        ? undefined
        : new PostgresLoanDocumentService(
            unitOfWork,
            documentFileStore!,
            cloudService || simulatorService
              ? (messagingSender as LoanMediaProvider)
              : whapMedia!,
          );
    const documentExtractionService =
      options.extraction === undefined || documentFileStore === undefined
        ? undefined
        : new PostgresLoanDocumentExtractionService(
            unitOfWork,
            documentFileStore,
            createLoanDocumentExtractor(
              options.extraction.managedOpenai ? {} : options.extraction,
            ),
            clock,
            aiProviderService &&
              (options.extraction.openai || options.extraction.managedOpenai)
              ? {
                  resolveExtractor: async (actor) =>
                    createManagedLoanDocumentExtractor(
                      await aiProviderService.resolveForRuntime(actor),
                      options.extraction!.managedOpenai?.timeoutMs ??
                        options.extraction!.openai!.timeoutMs,
                    ),
                }
              : {},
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
      options.response === undefined || messagingSender === undefined
        ? undefined
        : new PostgresLoanResponseService(
            unitOfWork,
            contextService,
            toolService,
            options.modelOverride ??
              (aiProviderService && options.response.provider !== "local"
                ? createManagedLoanResponseModel(
                    resolveAiCredentials,
                    options.response.timeoutMs,
                  )
                : createLoanResponseModel(options.response)),
            messagingSender,
            clock,
            ids,
            verifyKnowledge,
            libraryService,
          );
    const whatsappHandler =
      messagingSender === undefined
        ? undefined
        : new LoanWhatsappIncomingHandler(
            whatsappService,
            responseService ?? contextService,
            async (accountId, requestId, traceId) => {
              const cloud = accountId.startsWith("meta:")
                ? await cloudConnection()
                : undefined;
              if (accountId.startsWith("meta:") && !cloud?.enabled)
                throw cloudRoutingFailure("WHATSAPP_CLOUD_DISABLED");
              if (
                !whatsapp?.accounts.some(
                  (account) =>
                    account.accountId === accountId &&
                    account.workspaceId === config.workspaceId,
                ) &&
                cloud?.accountId !== accountId &&
                !(simulatorService && accountId.startsWith("simulator:"))
              ) {
                throw applicationFailure({
                  code: "WHAP_ACCOUNT_UNKNOWN",
                  category: "AUTHORIZATION",
                  retryable: false,
                  safeMessage: "Unknown receiving account",
                });
              }
              return resolveLoanAutomationActor(
                config,
                resolveActor,
                requestId,
                traceId,
                "WEBHOOK",
              );
            },
            documentService,
          );
    const http = await createLoanHttpServer({
      ...(staffService && staffRepository && staffAccessService
        ? { staffService, staffRepository, staffAccessService }
        : { authenticator: new LoanAccessKeyAuthenticator(config) }),
      resolveActor,
      ...(aiProviderService ? { aiProviderService } : {}),
      ...(cloudService ? { whatsappCloudService: cloudService } : {}),
      ...(cloudService && cloudInbox
        ? {
            cloudWebhook: {
              resolveConnection: async (connectionId: string) => {
                return (
                  (await cloudService.resolveForWebhook(
                    await automationActor(),
                    connectionId,
                  )) ?? null
                );
              },
              onVerified: async (connection: CloudWebhookConnection) => {
                const confirmed = await cloudService.markWebhookVerified(
                  await automationActor(),
                  {
                    connectionId: connection.connectionId,
                    revision: (connection as LoanWhatsappCloudRuntime).revision,
                  },
                );
                if (!confirmed)
                  throw cloudRoutingFailure("WHATSAPP_CONFIGURATION_CHANGED");
              },
              onMessages: async (
                messages: readonly VerifiedWhatsappMessage[],
                connection: CloudWebhookConnection,
              ) => {
                await cloudInbox.enqueue(
                  await automationActor(),
                  messages,
                  (connection as LoanWhatsappCloudRuntime).enabled,
                );
              },
              onStatuses: async (statuses: readonly CloudWhatsappStatus[]) => {
                await cloudInbox.receipts(
                  await automationActor(),
                  statuses.map((s) => ({
                    ...s,
                    errorCode: s.errorCodes[0]?.toString() ?? null,
                  })),
                );
              },
            },
          }
        : {}),
      outboundChannel:
        whatsapp || (simulatorService && !options.whatsappCloud?.allowLive)
          ? "whap"
          : "whatsapp-cloud",
      ...(simulatorService ? { simulatorService } : {}),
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
      service: workspaceService,
      humanReplyQueueService: new PostgresLoanHumanReplyQueueService(
        unitOfWork,
        clock,
      ),
      advisorQueueService: new PostgresLoanAdvisorQueueService(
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
    let launchRun: Promise<void> | undefined;
    const launchTimer = outboundService
      ? setInterval(() => {
          if (launchRun || !lifecycle.readiness().acceptingRequests) return;
          launchRun = (async () => {
            await outboundService.tickLaunches(await automationActor());
          })()
            .catch(() =>
              http.log.warn(
                { code: "LOAN_LAUNCH_TICK_FAILED" },
                "Campaign launch processing will retry",
              ),
            )
            .finally(() => {
              launchRun = undefined;
            });
        }, 2000)
      : undefined;
    launchTimer?.unref();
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
              const actor = await resolveLoanAutomationActor(
                config,
                resolveActor,
                requestId(ids.next()),
                traceId(ids.next()),
                "API_KEY",
              );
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
              const actor = await resolveLoanAutomationActor(
                config,
                resolveActor,
                requestId(ids.next()),
                traceId(ids.next()),
                "API_KEY",
              );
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
    let cloudRun: Promise<void> | undefined;
    const cloudTimer =
      cloudInbox && whatsappHandler && config.automationPrincipalId
        ? setInterval(() => {
            if (cloudRun || !lifecycle.readiness().acceptingRequests) return;
            cloudRun = (async () => {
              await cloudInbox.tick(await automationActor(), whatsappHandler);
            })()
              .catch(() => {
                http.log.warn(
                  { code: "WHATSAPP_CLOUD_WORKER_FAILED" },
                  "WhatsApp processing will retry",
                );
              })
              .finally(() => {
                cloudRun = undefined;
              });
          }, 2000)
        : undefined;
    cloudTimer?.unref();
    let simulatorRun: Promise<void> | undefined;
    const simulatorTimer =
      simulatorService && whatsappHandler
        ? setInterval(() => {
            if (simulatorRun || !lifecycle.readiness().acceptingRequests)
              return;
            simulatorRun = (async () => {
              await simulatorService.tick(
                await automationActor(),
                whatsappHandler,
              );
            })()
              .catch(() => {
                http.log.warn(
                  { code: "LOAN_SIMULATOR_WORKER_FAILED" },
                  "Simulator processing will retry",
                );
              })
              .finally(() => {
                simulatorRun = undefined;
              });
          }, 2000)
        : undefined;
    simulatorTimer?.unref();
    let closing: Promise<void> | undefined;
    return {
      http,
      async close(): Promise<void> {
        closing ??= (async () => {
          lifecycle.beginDrain();
          if (launchTimer !== undefined) clearInterval(launchTimer);
          if (followUpTimer !== undefined) clearInterval(followUpTimer);
          if (extractionTimer !== undefined) clearInterval(extractionTimer);
          if (cloudTimer !== undefined) clearInterval(cloudTimer);
          if (simulatorTimer !== undefined) clearInterval(simulatorTimer);
          try {
            await http.close();
            await launchRun;
            await followUpRun;
            await extractionRun;
            await cloudRun;
            await simulatorRun;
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
