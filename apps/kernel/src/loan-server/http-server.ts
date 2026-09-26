import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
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
import type { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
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
import { registerHumanReplyQueueRoutes } from "../loan-workspace/human-reply-queue-routes.js";

interface Dependencies {
  readonly authenticator: IdentityAuthenticator;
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
  readonly followUpsEnabled?: boolean;
  readonly whatsappService?: PostgresLoanWhatsappService;
  readonly whatsapp?: {
    readonly handler: LoanWhatsappIncomingHandler;
    readonly webhookSecret: string;
  };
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
  // A single API process sits behind one trusted ingress. Bound authentication
  // attempts even before identity resolution; ingress also enforces client limits.
  let attemptWindowStartedAt = Date.now();
  let authenticationAttempts = 0;
  const logger: FastifyBaseLogger = pino({
    level: "info",
    base: { service: "durbash-loan-server" },
    redact: [
      "req.headers.authorization",
      "req.headers.cookie",
      "authorization",
      "token",
      "password",
      "databaseUrl",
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
    // A verified local webhook can run two bounded 60-second model rounds.
    // Retain the normal short connection timeout for non-Whap deployments.
    connectionTimeout: dependencies.whatsapp === undefined ? 10_000 : 150_000,
    keepAliveTimeout: 5_000,
    maxRequestsPerSocket: 1000,
    trustProxy: false,
    return503OnClosing: true,
    forceCloseConnections: "idle",
  });
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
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
  const authenticate = authenticateRequest(
    dependencies.authenticator,
    dependencies.resolveActor,
    new PrincipalRateLimiter({
      windowMs: 60_000,
      readLimit: 600,
      writeLimit: 120,
      maxPrincipals: 1,
    }),
  );
  registerLoanWorkspaceRoutes(app, {
    authenticate,
    requireLoanWorkspaceRead: requirePermission("loan:read"),
    requireLoanWorkspaceWrite: requirePermission("loan:write"),
    service: dependencies.service,
  });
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
  if (dependencies.outboundService !== undefined)
    registerLoanOutboundRoutes(app, {
      service: dependencies.outboundService,
      followUps: dependencies.followUpsEnabled === true,
      authenticate,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
    });
  await app.ready();
  return app;
}
