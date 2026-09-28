import cors from "@fastify/cors";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
} from "fastify";

import type { GetAgent, ListAgents } from "@durbash/agent";
import type { ResolveActor } from "@durbash/iam";
import type {
  DatabaseReadinessProbe,
  ExecuteFoundationProbe,
  MigrationCompatibility,
  ReadFoundationStatus,
} from "@durbash/infra";
import {
  requestId,
  traceId,
  type Clock,
  type IdGenerator,
} from "@durbash/shared";

import type { IdentityAuthenticator } from "../auth/index.js";
import type { SignedTwilioWebhookService } from "../channel/index.js";
import type { KernelConfig } from "../config/index.js";
import type {
  KnowledgeHttpService,
  KnowledgeCurationHttpService,
} from "../knowledge/index.js";
import { createLogger } from "../observability/index.js";
import type { Phase1HttpService } from "../phase1/index.js";
import type { LoanWorkspaceHttpService } from "../loan-workspace/http-service.js";
import type { HumanReplyQueueService } from "../loan-workspace/human-reply-queue.js";
import type { AdvisorQueueService } from "../loan-workspace/advisor-queue.js";
import { registerHumanReplyQueueRoutes } from "../loan-workspace/human-reply-queue-routes.js";
import { registerAdvisorQueueRoutes } from "../loan-workspace/advisor-queue-routes.js";
import type { RuntimeLifecycle } from "../runtime/index.js";
import { authenticateRequest, requirePermission } from "./authenticate.js";
import { installErrorHandler } from "./error-handler.js";
import {
  ConcurrentRequestAdmission,
  createAdmissionHooks,
  createHttpMetricsHooks,
  createSecurityHeadersHook,
  HttpMetricsCollector,
  normalizeHttpRouteTemplate,
} from "./hardening/index.js";
import { PrincipalRateLimiter } from "./principal-rate-limiter.js";
import { attachRequestContext } from "./request-context.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerInternalRoutes } from "./routes/internal.js";
import { registerKnowledgeV1Routes } from "./routes/knowledge.js";
import { registerKnowledgeCurationRoutes } from "./routes/knowledge-curation.js";
import { registerChannelWebhookRoutes } from "./routes/channel-webhooks.js";
import { registerLoanWorkspaceRoutes } from "./routes/loan-workspace.js";
import { registerOperationalRoutes } from "./routes/operations.js";
import {
  registerPhase1Routes,
  registerProductV1Routes,
} from "./routes/phase1.js";

export interface HttpDependencies {
  readonly config: KernelConfig;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly database: DatabaseReadinessProbe;
  readonly migrationCompatibility: MigrationCompatibility;
  readonly lifecycle: RuntimeLifecycle;
  readonly authenticator: IdentityAuthenticator;
  readonly resolveActor: ResolveActor;
  readonly listAgents: ListAgents;
  readonly getAgent: GetAgent;
  readonly readFoundationStatus: ReadFoundationStatus;
  readonly executeFoundationProbe: ExecuteFoundationProbe;
  readonly phase1Service?: Phase1HttpService;
  readonly loanWorkspaceService?: LoanWorkspaceHttpService;
  readonly humanReplyQueueService?: HumanReplyQueueService;
  readonly advisorQueueService?: AdvisorQueueService;
  readonly knowledgeService?: KnowledgeHttpService;
  readonly knowledgeCurationService?: KnowledgeCurationHttpService;
  readonly channelWebhookService?: SignedTwilioWebhookService;
}

export async function createHttpServer(
  dependencies: HttpDependencies,
): Promise<FastifyInstance> {
  const logger: FastifyBaseLogger = createLogger(dependencies.config);
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    genReqId: () => dependencies.ids.next(),
    bodyLimit: dependencies.config.http.bodyLimitBytes,
    requestTimeout: dependencies.config.http.requestTimeoutMs,
    connectionTimeout: dependencies.config.http.connectionTimeoutMs,
    keepAliveTimeout: dependencies.config.http.keepAliveTimeoutMs,
    maxRequestsPerSocket: dependencies.config.http.maxRequestsPerSocket,
    trustProxy: false,
    return503OnClosing: true,
    forceCloseConnections: "idle",
    logController: new LogController({ disableRequestLogging: true }),
  });

  const metrics = new HttpMetricsCollector();
  const metricsHooks = createHttpMetricsHooks(metrics);
  const admission = new ConcurrentRequestAdmission(
    dependencies.config.http.maxConcurrentRequests,
  );
  const admissionHooks = createAdmissionHooks(
    admission,
    (request) => request.routeOptions.url !== "/health/live",
  );
  const principalRateLimiter = new PrincipalRateLimiter({
    windowMs: dependencies.config.http.rateLimitWindowMs,
    readLimit: dependencies.config.http.readRequestsPerWindow,
    writeLimit: dependencies.config.http.writeRequestsPerWindow,
    maxPrincipals: dependencies.config.http.rateLimitMaxPrincipals,
  });
  const authenticate = authenticateRequest(
    dependencies.authenticator,
    dependencies.resolveActor,
    principalRateLimiter,
  );
  const requestStartedAt = new WeakMap<object, number>();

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
  app.addHook("onRoute", metricsHooks.onRoute);
  app.addHook("onRequest", createSecurityHeadersHook());
  app.addHook("onRequest", metricsHooks.onRequest);
  app.addHook("onRequest", async (request, reply) => {
    const routeTemplate = request.routeOptions.url ?? "unmatched";
    attachRequestContext(request);
    requestStartedAt.set(request, performance.now());
    reply.header("x-request-id", request.durbashRequestId);
    reply.header("x-trace-id", request.durbashTraceId);
    if (routeTemplate.startsWith("/api/v1/")) {
      reply.header("x-durbash-api-version", "1");
    }
    if (
      !dependencies.lifecycle.readiness().acceptingRequests &&
      !["/health/live", "/health/ready"].includes(routeTemplate)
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
  app.addHook("onRequest", admissionHooks.onRequest);
  app.addHook("onResponse", metricsHooks.onResponse);
  app.addHook("onResponse", admissionHooks.onResponse);
  app.addHook("onTimeout", metricsHooks.onTimeout);
  app.addHook("onTimeout", admissionHooks.onTimeout);
  app.addHook("onRequestAbort", metricsHooks.onRequestAbort);
  app.addHook("onRequestAbort", admissionHooks.onRequestAbort);
  app.addHook("onResponse", (request, reply, done) => {
    const startedAt = requestStartedAt.get(request);
    requestStartedAt.delete(request);
    request.log.info(
      {
        event_name: "http.request_completed",
        request_id: request.durbashRequestId,
        trace_id: request.durbashTraceId,
        workspace_id: request.actor?.workspaceId,
        principal_id: request.actor?.principalId,
        method: request.method,
        route: normalizeHttpRouteTemplate(
          request.routeOptions.url ?? "unmatched",
        ),
        status_code: reply.statusCode,
        duration_ms:
          startedAt === undefined
            ? undefined
            : Math.max(0, Math.round(performance.now() - startedAt)),
      },
      "request completed",
    );
    done();
  });

  if (dependencies.config.internalHarnessEnabled) {
    await app.register(cors, {
      origin: /^http:\/\/(localhost|127\.0\.0\.1):\d+$/,
      methods: ["GET", "POST", "PATCH", "PUT"],
      allowedHeaders: ["authorization", "content-type", "idempotency-key"],
    });
  }

  installErrorHandler(app);
  if (dependencies.loanWorkspaceService) {
    registerLoanWorkspaceRoutes(app, {
      authenticate,
      requireLoanWorkspaceRead: requirePermission("loan:read"),
      requireLoanWorkspaceWrite: requirePermission("loan:write"),
      service: dependencies.loanWorkspaceService,
    });
  }
  if (dependencies.advisorQueueService) {
    registerAdvisorQueueRoutes(app, {
      authenticate,
      requireRead: requirePermission("loan:read"),
      service: dependencies.advisorQueueService,
    });
  }
  if (dependencies.humanReplyQueueService) {
    registerHumanReplyQueueRoutes(app, {
      authenticate,
      requireRead: requirePermission("loan:read"),
      service: dependencies.humanReplyQueueService,
    });
  }
  registerHealthRoutes(app, dependencies);
  if (dependencies.config.channel.provider === "twilio_sms") {
    if (dependencies.channelWebhookService === undefined) {
      throw new Error(
        "The Twilio channel is enabled but its webhook service is absent",
      );
    }
    registerChannelWebhookRoutes(app, {
      service: dependencies.channelWebhookService,
      bodyLimitBytes: Math.min(dependencies.config.http.bodyLimitBytes, 65_536),
    });
  } else if (dependencies.channelWebhookService !== undefined) {
    throw new Error(
      "A channel webhook service was supplied while the channel is disabled",
    );
  }
  registerInternalRoutes(app, {
    config: dependencies.config,
    authenticate,
    requireAgentRead: requirePermission("agent:read"),
    requireFoundationRead: requirePermission("foundation:read"),
    requireFoundationProbe: requirePermission("foundation:probe"),
    listAgents: dependencies.listAgents,
    getAgent: dependencies.getAgent,
    readFoundationStatus: dependencies.readFoundationStatus,
    executeFoundationProbe: dependencies.executeFoundationProbe,
  });
  registerOperationalRoutes(app, {
    config: dependencies.config,
    lifecycle: dependencies.lifecycle,
    metrics,
    authenticate,
    requireFoundationRead: requirePermission("foundation:read"),
    readFoundationStatus: dependencies.readFoundationStatus,
  });
  if (dependencies.config.phase1Enabled) {
    if (dependencies.phase1Service === undefined) {
      throw new Error(
        "Phase 1 is enabled but its application service is absent",
      );
    }
    const phase1Routes = {
      authenticate,
      requireConversationRead: requirePermission("conversation:read"),
      requireConversationWrite: requirePermission("conversation:write"),
      requireCrmRead: requirePermission("crm:read"),
      requireAgentExecute: requirePermission("agent:execute"),
      service: dependencies.phase1Service,
    };
    registerProductV1Routes(app, phase1Routes);
    if (dependencies.knowledgeService === undefined) {
      throw new Error(
        "Phase 1 is enabled but the Knowledge application service is absent",
      );
    }
    registerKnowledgeV1Routes(app, {
      authenticate,
      requireKnowledgeRead: requirePermission("knowledge:read"),
      requireKnowledgeWrite: requirePermission("knowledge:write"),
      service: dependencies.knowledgeService,
    });
    if (dependencies.knowledgeCurationService !== undefined) {
      registerKnowledgeCurationRoutes(app, {
        authenticate,
        requireKnowledgeRead: requirePermission("knowledge:read"),
        requireKnowledgeWrite: requirePermission("knowledge:write"),
        service: dependencies.knowledgeCurationService,
      });
    }
    if (dependencies.config.internalHarnessEnabled) {
      registerPhase1Routes(app, {
        ...phase1Routes,
        requireAgentTrace: requirePermission("agent:trace"),
      });
    }
  }

  await app.ready();
  return app;
}
