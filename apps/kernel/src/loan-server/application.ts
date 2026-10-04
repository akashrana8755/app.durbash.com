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
import { PostgresLoanTemplateStatusInbox } from "../composition/postgres-loan-template-status-inbox.js";
import { createLoanWhatsappCloudProvider } from "../loan-whatsapp-cloud/provider.js";
import type { LoanWhatsappCloudConfig } from "../loan-whatsapp-cloud/config.js";
import type {
  CloudWebhookConnection,
  CloudWhatsappStatus,
  CloudTemplateStatusEvent,
} from "../loan-whatsapp-cloud/webhook.js";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanMediaProvider } from "../loan-documents/contracts.js";
import type { LoanWhatsappCloudRuntime } from "../loan-whatsapp-cloud/contracts.js";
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
import { LoanJobWorker } from "./job-worker.js";
import {
  loadLoanWorkerConfig,
  type LoanWorkerConfig,
} from "./worker-config.js";
import { listenForLoanWork } from "./queue-notifications.js";
import { PostgresLoanProviderBudget } from "../composition/postgres-loan-provider-budget.js";
import { PostgresLoanMessagingMetricsService } from "../composition/postgres-loan-messaging-metrics-service.js";
import { PostgresLoanObservabilityService } from "../composition/postgres-loan-observability-service.js";
import {
  loadLoanObservabilityConfig,
  type LoanObservabilityConfig,
} from "../loan-observability/config.js";
import {
  createLoanTelemetry,
  type LoanTelemetryRuntime,
} from "../loan-observability/telemetry.js";
import { telemetryPrometheus } from "../loan-observability/metrics.js";
import {
  createBudgetedOpenAiFetch,
  withLoanSendBudget,
} from "./provider-limits.js";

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
    workers?: LoanWorkerConfig;
    observability?: LoanObservabilityConfig;
  } = {},
) {
  const workers = options.workers ?? loadLoanWorkerConfig({});
  const runMessaging =
    workers.role === "combined" || workers.role === "messaging-worker";
  const runDocuments =
    workers.role === "combined" || workers.role === "document-worker";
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
  let observabilityRuntime: LoanTelemetryRuntime | undefined;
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
    const observability =
      options.observability ?? loadLoanObservabilityConfig({});
    let telemetryWarnings = 0;
    let telemetryWarningsSinceLog = 0;
    let lastTelemetryWarningAt = 0;
    let telemetryWarning: (code: string) => void = () => {};
    const observabilityService = observability.enabled
      ? new PostgresLoanObservabilityService(unitOfWork, automationActor, {
          onError: (code) => telemetryWarning(code),
        })
      : undefined;
    const telemetry = observabilityService
      ? createLoanTelemetry({
          sink: observabilityService,
          serviceRole: workers.role,
          pricing: observability.pricing,
          ...(observability.endpoint
            ? { endpoint: observability.endpoint }
            : {}),
        })
      : undefined;
    observabilityRuntime = telemetry;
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
            createLoanWhatsappCloudProvider({
              allowLive: options.whatsappCloud.allowLive,
            }),
          )
        : undefined;
    const cloudConnection = async () =>
      cloudService?.resolveForRuntime(await automationActor());
    const cloudInbox =
      cloudService || whatsapp
        ? new PostgresLoanCloudInbox(unitOfWork, {
            ...(telemetry ? { telemetry } : {}),
            admit: (scope, actor, message) =>
              whatsappService.admitInScope(scope, actor, message),
          })
        : undefined;
    const templateStatusInbox = cloudService
      ? new PostgresLoanTemplateStatusInbox(unitOfWork)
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
    const rawMessagingSender = simulatorService
      ? withHostedSimulatorTransport(
          simulatorService.transport(automationActor),
          baseMessagingSender as typeof baseMessagingSender & LoanMediaProvider,
        )
      : baseMessagingSender;
    const providerBudget = new PostgresLoanProviderBudget(
      unitOfWork,
      automationActor,
    );
    const providerFetch = createBudgetedOpenAiFetch(providerBudget, workers);
    const messagingSender = rawMessagingSender
      ? withLoanSendBudget(rawMessagingSender, providerBudget, workers)
      : undefined;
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
      telemetry,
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
            telemetry,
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
              { fetch: providerFetch, ...(telemetry ? { telemetry } : {}) },
            ),
            clock,
            aiProviderService &&
              (options.extraction.openai || options.extraction.managedOpenai)
              ? {
                  ...(telemetry ? { telemetry } : {}),
                  resolveExtractor: async (actor) =>
                    createManagedLoanDocumentExtractor(
                      await aiProviderService.resolveForRuntime(actor),
                      options.extraction!.managedOpenai?.timeoutMs ??
                        options.extraction!.openai!.timeoutMs,
                      {
                        fetch: providerFetch,
                        ...(telemetry ? { telemetry } : {}),
                      },
                    ),
                }
              : { ...(telemetry ? { telemetry } : {}) },
          );
    const verifyKnowledge =
      contextService.verifyKnowledgeInScope.bind(contextService);
    const toolService = new PostgresLoanToolService(
      unitOfWork,
      clock,
      ids,
      verifyKnowledge,
      telemetry,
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
                    {
                      fetch: providerFetch,
                      ...(telemetry ? { telemetry } : {}),
                    },
                  )
                : createLoanResponseModel(options.response, {
                    fetch: providerFetch,
                    ...(telemetry ? { telemetry } : {}),
                  })),
            messagingSender,
            clock,
            ids,
            verifyKnowledge,
            libraryService,
            telemetry,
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
            telemetry,
          );
    const outboundChannel =
      whatsapp || (simulatorService && !options.whatsappCloud?.allowLive)
        ? "whap"
        : "whatsapp-cloud";
    const messagingMetricsService = new PostgresLoanMessagingMetricsService(
      unitOfWork,
      outboundChannel,
      clock,
    );
    const http = await createLoanHttpServer({
      runtimeRole: workers.role,
      ...(observabilityService ? { observabilityService } : {}),
      ...(observability.metricsToken
        ? {
            operationalMetrics: {
              token: observability.metricsToken,
              snapshot: async () => {
                let snapshot = telemetry
                  ? telemetryPrometheus(telemetry.snapshot())
                  : "";
                snapshot += `# TYPE durbash_telemetry_warnings_total counter\ndurbash_telemetry_warnings_total ${telemetryWarnings}\n`;
                if (cloudInbox) {
                  const queue = await cloudInbox.readMetrics(
                    await automationActor(),
                  );
                  for (const [name, value] of Object.entries(queue)) {
                    const names: Record<string, string> = {
                      pending: "pending",
                      processing: "processing",
                      deadLetter: "dead_letter",
                      unknown: "unknown",
                      oldestPendingAgeSeconds: "oldest_pending_age_seconds",
                      activePartitions: "active_partitions",
                    };
                    if (
                      names[name] &&
                      typeof value === "number" &&
                      Number.isFinite(value)
                    )
                      snapshot += `# TYPE durbash_queue_${names[name]} gauge\ndurbash_queue_${names[name]} ${Math.max(0, value)}\n`;
                  }
                }
                if (inboundWorker)
                  snapshot += `# TYPE durbash_worker_active gauge\ndurbash_worker_active ${inboundWorker.snapshot().active}\n# TYPE durbash_worker_concurrency gauge\ndurbash_worker_concurrency ${workers.responseConcurrency}\n`;
                return snapshot;
              },
            },
          }
        : {}),
      ...(staffService && staffRepository && staffAccessService
        ? { staffService, staffRepository, staffAccessService }
        : { authenticator: new LoanAccessKeyAuthenticator(config) }),
      resolveActor,
      ...(aiProviderService ? { aiProviderService } : {}),
      ...(cloudService ? { whatsappCloudService: cloudService } : {}),
      ...(cloudService && cloudInbox && templateStatusInbox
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
              onTemplateStatuses: async (
                events: readonly CloudTemplateStatusEvent[],
              ) => {
                await templateStatusInbox.enqueue(
                  await automationActor(),
                  events,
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
      outboundChannel,
      messagingMetricsService,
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
              enqueue: async (messages: readonly VerifiedWhatsappMessage[]) => {
                await cloudInbox!.enqueue(await automationActor(), messages);
                inboundWorker?.wake();
              },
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
      ...(cloudInbox
        ? { inboundQueue: cloudInbox, workerLimits: workers }
        : {}),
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
    telemetryWarning = (code) => {
      telemetryWarnings++;
      telemetryWarningsSinceLog++;
      if (Date.now() - lastTelemetryWarningAt < 30_000) return;
      http.log.warn(
        {
          code,
          warnings: telemetryWarningsSinceLog,
          event_name: "loan.telemetry.unavailable",
        },
        "Monitoring observations need attention; message processing continues",
      );
      lastTelemetryWarningAt = Date.now();
      telemetryWarningsSinceLog = 0;
    };
    let retentionRun: Promise<unknown> | undefined;
    const retentionTimer =
      observabilityService && ["api", "combined"].includes(workers.role)
        ? setInterval(() => {
            if (retentionRun || !lifecycle.readiness().acceptingRequests)
              return;
            retentionRun = observabilityService.prune().finally(() => {
              retentionRun = undefined;
            });
          }, 600_000)
        : undefined;
    retentionTimer?.unref();
    lifecycle.markReady();
    let launchRun: Promise<void> | undefined;
    const launchTimer =
      outboundService && runMessaging
        ? setInterval(() => {
            if (launchRun || !lifecycle.readiness().acceptingRequests) return;
            launchRun = (async () => {
              await outboundService.tickLaunches(await automationActor(), {
                limit: workers.launchBatchSize,
              });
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
      followUpService === undefined || !runMessaging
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
      documentExtractionService === undefined || !runDocuments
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
    const inboundWorker =
      cloudInbox && whatsappHandler && runMessaging
        ? new LoanJobWorker({
            concurrency: workers.responseConcurrency,
            pollMs: workers.pollMs,
            runOne: async () =>
              lifecycle.readiness().acceptingRequests &&
              (await cloudInbox.tick(await automationActor(), whatsappHandler))
                .claimed,
            onError: () =>
              http.log.warn(
                { code: "LOAN_INBOUND_WORKER_FAILED" },
                "Queued processing will retry",
              ),
          })
        : undefined;
    inboundWorker?.start();
    const closeNotifications = inboundWorker
      ? await listenForLoanWork(
          config.databaseUrl,
          config.workspaceId,
          () => inboundWorker.wake(),
          () =>
            http.log.warn(
              { code: "LOAN_QUEUE_NOTIFICATIONS_UNAVAILABLE" },
              "Queue polling remains active",
            ),
        )
      : undefined;
    let receiptRun: Promise<void> | undefined;
    const receiptTimer =
      cloudInbox && runMessaging
        ? setInterval(() => {
            if (receiptRun || !lifecycle.readiness().acceptingRequests) return;
            receiptRun = automationActor()
              .then((actor) => cloudInbox.applyReceipts(actor))
              .catch(() =>
                http.log.warn(
                  { code: "LOAN_RECEIPT_WORKER_FAILED" },
                  "Delivery receipts will retry",
                ),
              )
              .finally(() => {
                receiptRun = undefined;
              });
          }, 2000)
        : undefined;
    receiptTimer?.unref();
    let metricsRun: Promise<void> | undefined;
    const metricsTimer =
      cloudInbox && runMessaging
        ? setInterval(() => {
            if (metricsRun || !lifecycle.readiness().acceptingRequests) return;
            metricsRun = automationActor()
              .then((actor) => cloudInbox.readMetrics(actor))
              .then((queue) => {
                const fields = {
                  event_name: "loan.messaging.queue",
                  ...queue,
                  worker: inboundWorker?.snapshot(),
                };
                if (
                  queue.deadLetter ||
                  queue.unknown ||
                  queue.oldestPendingAgeSeconds > 60
                )
                  http.log.warn(fields, "Message processing needs attention");
                else http.log.info(fields, "Message queue health");
              })
              .catch(() =>
                http.log.warn(
                  { code: "LOAN_QUEUE_METRICS_FAILED" },
                  "Queue health could not be read",
                ),
              )
              .finally(() => {
                metricsRun = undefined;
              });
          }, 30000)
        : undefined;
    metricsTimer?.unref();
    let templateStatusRun: Promise<void> | undefined;
    const templateStatusTimer =
      templateStatusInbox &&
      cloudService &&
      config.automationPrincipalId &&
      runMessaging
        ? setInterval(() => {
            if (templateStatusRun || !lifecycle.readiness().acceptingRequests)
              return;
            templateStatusRun = automationActor()
              .then((actor) =>
                templateStatusInbox.tick(actor, async (currentActor, event) =>
                  cloudService.syncTemplateStatus(currentActor, event),
                ),
              )
              .catch(() => {
                http.log.warn(
                  { code: "WHATSAPP_TEMPLATE_SYNC_WORKER_FAILED" },
                  "Template status processing will retry",
                );
              })
              .finally(() => {
                templateStatusRun = undefined;
              });
          }, 2000)
        : undefined;
    templateStatusTimer?.unref();
    let simulatorRun: Promise<void> | undefined;
    const simulatorTimer =
      simulatorService && whatsappHandler && runMessaging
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
          if (receiptTimer !== undefined) clearInterval(receiptTimer);
          if (metricsTimer !== undefined) clearInterval(metricsTimer);
          if (templateStatusTimer !== undefined)
            clearInterval(templateStatusTimer);
          if (simulatorTimer !== undefined) clearInterval(simulatorTimer);
          if (retentionTimer !== undefined) clearInterval(retentionTimer);
          try {
            await http.close();
            await launchRun;
            await followUpRun;
            await extractionRun;
            await inboundWorker?.close();
            await closeNotifications?.();
            await receiptRun;
            await metricsRun;
            await templateStatusRun;
            await simulatorRun;
            await retentionRun;
          } finally {
            await telemetry?.shutdown();
            await database.destroy();
          }
          lifecycle.markStopped();
        })();
        await closing;
      },
    };
  } catch (error) {
    await observabilityRuntime?.shutdown();
    await database.destroy();
    throw error;
  }
}
