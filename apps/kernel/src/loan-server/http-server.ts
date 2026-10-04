import { registerLoanSimulatorRoutes } from "../loan-simulator/routes.js";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type preHandlerAsyncHookHandler,
} from "fastify";
import pino from "pino";

import { LOAN_WORKSPACE_MAX_BYTES } from "@durbash/contracts";
import type { ResolveActor } from "@durbash/iam";
import type {
  DatabaseReadinessProbe,
  MigrationCompatibility,
} from "@durbash/infra";
import {
  requestId,
  traceId,
  type Clock,
  type IdGenerator,
} from "@durbash/shared";

import type { IdentityAuthenticator } from "../auth/identity-authenticator.js";
import {
  authenticateRequest,
  requirePermission,
} from "../http/authenticate.js";
import { installErrorHandler } from "../http/error-handler.js";
import {
  ConcurrentRequestAdmission,
  createAdmissionHooks,
  createSecurityHeadersHook,
} from "../http/hardening/index.js";
import { PrincipalRateLimiter } from "../http/principal-rate-limiter.js";
import { attachRequestContext } from "../http/request-context.js";
import { registerHealthRoutes } from "../http/routes/health.js";
import { registerLoanWorkspaceRoutes } from "../http/routes/loan-workspace.js";
import { registerKnowledgeCurationRoutes } from "../http/routes/knowledge-curation.js";
import type { KnowledgeCurationHttpService } from "../knowledge/curation-http-service.js";
import type { LoanWorkspaceHttpService } from "../loan-workspace/http-service.js";
import type { RuntimeLifecycle } from "../runtime/index.js";
import type { LoanContextHttpService } from "../loan-context/http-service.js";
import { registerLoanContextRoutes } from "../loan-context/routes.js";
import {
  registerLoanWhatsappBindingRoutes,
  registerLoanWhatsappWebhookRoutes,
} from "../loan-whatsapp/routes.js";
import type { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import type {
  LoanDocumentHttpService,
  LoanDocumentExtractionHttpService,
} from "../loan-documents/contracts.js";
import { registerLoanDocumentRoutes } from "../loan-documents/routes.js";
import { registerLoanLibraryRoutes } from "../loan-library/routes.js";
import type { LoanLibraryHttpService } from "../loan-library/contracts.js";
import type { LoanResponseHttpService } from "../loan-response/http-service.js";
import { registerLoanResponseRoutes } from "../loan-response/routes.js";
import type { LoanOutboundHttpService } from "../loan-outbound/contracts.js";
import { registerLoanOutboundRoutes } from "../loan-outbound/routes.js";
import type { HumanReplyQueueService } from "../loan-workspace/human-reply-queue.js";
import type { AdvisorQueueService } from "../loan-workspace/advisor-queue.js";
import { registerHumanReplyQueueRoutes } from "../loan-workspace/human-reply-queue-routes.js";
import { registerAdvisorQueueRoutes } from "../loan-workspace/advisor-queue-routes.js";
import type { LoanStaffAuthService } from "../loan-staff/service.js";
import type { LoanStaffRepository } from "../loan-staff/contracts.js";
import { registerLoanStaffRoutes } from "../loan-staff/routes.js";
import type { PostgresLoanStaffAccessService } from "../composition/postgres-loan-staff-access-service.js";
import { registerLoanStaffAccessRoutes } from "../loan-staff/access-routes.js";
import type { LoanAiProviderService } from "../loan-ai-provider/contracts.js";
import { registerLoanAiProviderRoutes } from "../loan-ai-provider/routes.js";
import { registerLoanWhatsappCloudRoutes } from "../loan-whatsapp-cloud/routes.js";
import type { LoanWhatsappCloudService } from "../loan-whatsapp-cloud/contracts.js";
import { registerCloudWebhookRoutes } from "../loan-whatsapp-cloud/webhook.js";
import { registerLoanMessagingQueueRoutes } from "../loan-whatsapp/queue-routes.js";
import { registerLoanMessagingMetricsRoutes } from "../loan-messaging/metrics-routes.js";
import { registerLoanObservabilityRoutes } from "../loan-observability/routes.js";
import { registerLoanOperationalRoutes } from "../loan-observability/operational-routes.js";
import {
  HttpMetricsCollector,
  createHttpMetricsHooks,
} from "../http/hardening/http-metrics.js";

interface Dependencies {
  readonly observabilityService?: Parameters<
    typeof registerLoanObservabilityRoutes
  >[1]["service"];
  readonly operationalMetrics?: {
    token: string;
    snapshot: () => Promise<string> | string;
  };
  readonly runtimeRole?: string;
  readonly simulatorService?: Parameters<
    typeof registerLoanSimulatorRoutes
  >[1]["service"];
  readonly authenticator?: IdentityAuthenticator;
  readonly staffService?: LoanStaffAuthService;
  readonly staffRepository?: LoanStaffRepository;
  readonly staffAccessService?: PostgresLoanStaffAccessService;
  readonly aiProviderService?: LoanAiProviderService;
  readonly whatsappCloudService?: LoanWhatsappCloudService;
  readonly cloudWebhook?: Parameters<typeof registerCloudWebhookRoutes>[1];
  readonly outboundChannel?: "whap" | "whatsapp-cloud";
  readonly messagingMetricsService?: Parameters<
    typeof registerLoanMessagingMetricsRoutes
  >[1]["service"];
  readonly resolveActor: ResolveActor;
  readonly service: LoanWorkspaceHttpService;
  readonly knowledgeCurationService?: KnowledgeCurationHttpService;
  readonly contextService?: LoanContextHttpService;
  readonly documentService?: LoanDocumentHttpService;
  readonly libraryService?: LoanLibraryHttpService;
  readonly documentExtractionService?: LoanDocumentExtractionHttpService;
  readonly responseService?: LoanResponseHttpService;
  readonly outboundService?: LoanOutboundHttpService;
  readonly humanReplyQueueService?: HumanReplyQueueService;
  readonly advisorQueueService?: AdvisorQueueService;
  readonly followUpsEnabled?: boolean;
  readonly whatsappService?: PostgresLoanWhatsappService;
  readonly whatsapp?: Parameters<typeof registerLoanWhatsappWebhookRoutes>[1];
  readonly inboundQueue?: Parameters<
    typeof registerLoanMessagingQueueRoutes
  >[1]["service"];
  readonly workerLimits?: Parameters<
    typeof registerLoanMessagingQueueRoutes
  >[1]["limits"];
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly database: DatabaseReadinessProbe;
  readonly migrationCompatibility: MigrationCompatibility;
  readonly lifecycle: RuntimeLifecycle;
}

/** Exposes workspace persistence, reviewed knowledge, and private health probes. */
export async function createLoanHttpServer(
  dependencies: Dependencies,
): Promise<FastifyInstance> {
  if (!dependencies.authenticator && !dependencies.staffService)
    throw new Error("An authentication mode is required");
  if (
    dependencies.staffService &&
    (!dependencies.staffRepository ||
      !dependencies.staffAccessService ||
      dependencies.authenticator)
  )
    throw new Error(
      "Staff authentication must be complete and cannot fall back to an access key",
    );
  // A single API process sits behind one trusted ingress. Bound authentication
  // attempts even before identity resolution; ingress also enforces client limits.
  let attemptWindowStartedAt = Date.now();
  let authenticationAttempts = 0;
  const logger: FastifyBaseLogger = pino({
    level: "info",
    base: {
      service: "durbash-loan-server",
      runtimeRole: dependencies.runtimeRole ?? "combined",
    },
    redact: [
      "req.headers.authorization",
      "req.headers.cookie",
      "authorization",
      "token",
      "password",
      "databaseUrl",
      "apiKey",
      "clientSecret",
      "encryptionKey",
      "req.body.apiKey",
      "accessToken",
      "appSecret",
      "verifyToken",
      "req.body.accessToken",
      "req.body.appSecret",
      "metricsToken",
    ],
    serializers: {
      err: (error: { name?: string; code?: string }) => ({
        type: error.name,
        code: error.code,
      }),
      req: (request: {
        id?: string;
        method?: string;
        routeOptions?: { url?: string };
      }) => ({
        requestId: request.id,
        method: request.method,
        route: request.routeOptions?.url,
      }),
    },
  });
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => dependencies.ids.next(),
    bodyLimit: LOAN_WORKSPACE_MAX_BYTES,
    requestTimeout: 15_000,
    // Production and queued Whap acknowledge after a short durable write.
    // The legacy synchronous adapter remains available to unit test callers.
    connectionTimeout:
      dependencies.whatsapp && !dependencies.whatsapp.enqueue
        ? 150_000
        : 10_000,
    keepAliveTimeout: 5_000,
    maxRequestsPerSocket: 1000,
    trustProxy: false,
    return503OnClosing: true,
    forceCloseConnections: "idle",
  });
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
  const httpMetrics = new HttpMetricsCollector();
  const metricHooks = createHttpMetricsHooks(httpMetrics);
  app.addHook("onRoute", metricHooks.onRoute);
  app.addHook("onRequest", metricHooks.onRequest);
  app.addHook("onResponse", metricHooks.onResponse);
  app.addHook("onTimeout", metricHooks.onTimeout);
  app.addHook("onRequestAbort", metricHooks.onRequestAbort);
  app.decorateRequest("actor", null);
  app.decorateRequest(
    "durbashRequestId",
    requestId("00000000-0000-7000-8000-000000000000"),
  );
  app.decorateRequest(
    "durbashTraceId",
    traceId("00000000-0000-7000-8000-000000000000"),
  );
  app.addHook("onRequest", createSecurityHeadersHook());
  app.addHook("onRequest", async (request, reply) => {
    attachRequestContext(request);
    reply.header("x-request-id", request.durbashRequestId);
    const route = request.routeOptions.url;
    if (route?.startsWith("/api/v1/") === true) {
      const now = Date.now();
      if (now - attemptWindowStartedAt >= 60_000) {
        attemptWindowStartedAt = now;
        authenticationAttempts = 0;
      }
      if (authenticationAttempts >= 1200) {
        return reply
          .status(429)
          .header(
            "retry-after",
            String(
              Math.max(
                1,
                Math.ceil((60_000 - now + attemptWindowStartedAt) / 1000),
              ),
            ),
          )
          .send({
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Request rate limit exceeded",
              retryable: true,
              requestId: request.durbashRequestId,
            },
          });
      }
      authenticationAttempts += 1;
    }
    if (
      !dependencies.lifecycle.readiness().acceptingRequests &&
      route !== "/health/live" &&
      route !== "/health/ready"
    ) {
      return reply.status(503).send({
        error: {
          code: "SERVICE_DRAINING",
          message: "The service is not accepting new requests",
          retryable: true,
          requestId: request.durbashRequestId,
        },
      });
    }
  });
  const admission = createAdmissionHooks(
    new ConcurrentRequestAdmission(50),
    (request) => request.routeOptions.url !== "/health/live",
  );
  app.addHook("onRequest", admission.onRequest);
  app.addHook("onResponse", admission.onResponse);
  app.addHook("onTimeout", admission.onTimeout);
  app.addHook("onRequestAbort", admission.onRequestAbort);
  // Source extraction is bounded separately so uploads cannot consume every
  // HTTP slot while advisers save CRM changes or review existing knowledge.
  const generationAdmission = createAdmissionHooks(
    new ConcurrentRequestAdmission(2),
    (request) =>
      request.method === "POST" &&
      (request.routeOptions.url ===
        "/api/v1/knowledge/collections/:collectionId/documents" ||
        request.routeOptions.url ===
          "/api/v1/knowledge/documents/:documentId/versions" ||
        request.routeOptions.url ===
          "/api/v1/knowledge/documents/:documentId/versions/:versionId/retry"),
  );
  app.addHook("onRequest", generationAdmission.onRequest);
  app.addHook("onResponse", generationAdmission.onResponse);
  app.addHook("onTimeout", generationAdmission.onTimeout);
  app.addHook("onRequestAbort", generationAdmission.onRequestAbort);
  installErrorHandler(app);
  registerHealthRoutes(app, dependencies);
  registerLoanOperationalRoutes(app, {
    ...dependencies,
    httpMetrics,
    ...(dependencies.operationalMetrics
      ? { metrics: dependencies.operationalMetrics }
      : {}),
  });
  const rateLimiter = new PrincipalRateLimiter({
    windowMs: 60_000,
    readLimit: 600,
    writeLimit: 120,
    maxPrincipals: 1000,
  });
  const legacyAuthenticate = dependencies.authenticator
    ? authenticateRequest(
        dependencies.authenticator,
        dependencies.resolveActor,
        rateLimiter,
      )
    : undefined;
  const authenticate: preHandlerAsyncHookHandler = async (request, reply) => {
    if (dependencies.staffService) {
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method))
        dependencies.staffService.assertCsrf(
          request.headers.origin,
          typeof request.headers["x-durbash-csrf"] === "string"
            ? request.headers["x-durbash-csrf"]
            : undefined,
        );
      const identity = await dependencies.staffService.authenticateCookie(
        request.headers.cookie,
        request.durbashRequestId,
        request.durbashTraceId,
      );
      request.actor = await dependencies.resolveActor.execute(identity);
      rateLimiter.consume(request.actor, request.method);
      await dependencies.staffAccessService!.authorizeRequest(request.actor, {
        method: request.method,
        route: request.routeOptions.url ?? "",
        params: request.params,
        query: request.query,
        body: request.body,
      });
    } else {
      await legacyAuthenticate!.call(app, request, reply);
    }
  };
  if (
    dependencies.staffService &&
    dependencies.staffRepository &&
    dependencies.staffAccessService
  ) {
    registerLoanStaffRoutes(app, {
      service: dependencies.staffService,
      repository: dependencies.staffRepository,
      authenticate,
    });
    registerLoanStaffAccessRoutes(app, {
      service: dependencies.staffAccessService,
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
    if (dependencies.aiProviderService)
      registerLoanAiProviderRoutes(app, {
        service: dependencies.aiProviderService,
        authenticate,
      });
    if (dependencies.whatsappCloudService)
      registerLoanWhatsappCloudRoutes(app, {
        service: dependencies.whatsappCloudService,
        authenticate,
      });
  } else {
    app.get("/api/v1/loan-auth/config", async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { enabled: false };
    });
  }
  registerLoanWorkspaceRoutes(app, {
    authenticate,
    requireLoanWorkspaceRead: requirePermission("loan:read"),
    requireLoanWorkspaceWrite: requirePermission("loan:write"),
    service: dependencies.service,
  });
  if (dependencies.advisorQueueService) {
    registerAdvisorQueueRoutes(app, {
      authenticate,
      requireRead: requirePermission("loan:read"),
      service: dependencies.advisorQueueService,
    });
  }
  if (dependencies.humanReplyQueueService !== undefined)
    registerHumanReplyQueueRoutes(app, {
      authenticate,
      requireRead: requirePermission("loan:read"),
      service: dependencies.humanReplyQueueService,
    });
  if (dependencies.knowledgeCurationService !== undefined) {
    registerKnowledgeCurationRoutes(app, {
      authenticate,
      requireKnowledgeRead: requirePermission("knowledge:read"),
      requireKnowledgeWrite: requirePermission("knowledge:write"),
      service: dependencies.knowledgeCurationService,
    });
  }
  if (dependencies.contextService !== undefined)
    registerLoanContextRoutes(app, {
      service: dependencies.contextService,
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  if (dependencies.whatsappService !== undefined)
    registerLoanWhatsappBindingRoutes(app, {
      service: dependencies.whatsappService,
      authenticate,
      requireLoanWorkspaceWrite: requirePermission("loan:write"),
    });
  if (dependencies.whatsapp !== undefined)
    registerLoanWhatsappWebhookRoutes(app, dependencies.whatsapp);
  if (dependencies.inboundQueue && dependencies.workerLimits)
    registerLoanMessagingQueueRoutes(app, {
      service: dependencies.inboundQueue,
      limits: dependencies.workerLimits,
      authenticate,
    });
  if (dependencies.messagingMetricsService)
    registerLoanMessagingMetricsRoutes(app, {
      service: dependencies.messagingMetricsService,
      authenticate,
    });
  if (dependencies.observabilityService)
    registerLoanObservabilityRoutes(app, {
      service: dependencies.observabilityService,
      authenticate,
    });
  if (dependencies.cloudWebhook)
    registerCloudWebhookRoutes(app, dependencies.cloudWebhook);
  if (dependencies.documentService !== undefined)
    registerLoanDocumentRoutes(app, {
      service: dependencies.documentService,
      ...(dependencies.documentExtractionService === undefined
        ? {}
        : { extractionService: dependencies.documentExtractionService }),
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  if (dependencies.responseService !== undefined)
    registerLoanResponseRoutes(app, {
      service: dependencies.responseService,
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  if (dependencies.libraryService !== undefined)
    registerLoanLibraryRoutes(app, {
      service: dependencies.libraryService,
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  if (dependencies.simulatorService !== undefined)
    registerLoanSimulatorRoutes(app, {
      service: dependencies.simulatorService,
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  if (dependencies.outboundService !== undefined)
    registerLoanOutboundRoutes(app, {
      service: dependencies.outboundService,
      followUps: dependencies.followUpsEnabled === true,
      hostedSimulator: dependencies.simulatorService !== undefined,
      channel: dependencies.outboundChannel ?? "whap",
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  await app.ready();
  return app;
}
