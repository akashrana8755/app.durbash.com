import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";

import {
  AgentListResponseSchema,
  AgentSummarySchema,
  FoundationProbeRequestSchema,
  FoundationProbeResponseSchema,
  FoundationStatusResponseSchema,
  WhoAmIResponseSchema,
  type AgentListResponse,
  type AgentSummary,
  type FoundationProbeRequest,
  type FoundationProbeResponse,
  type FoundationStatusResponse,
  type WhoAmIResponse,
} from "@durbash/contracts";
import type { GetAgent, ListAgents } from "@durbash/agent";
import { Type } from "@sinclair/typebox";
import { agentId } from "@durbash/shared";
import type {
  ExecuteFoundationProbe,
  ReadFoundationStatus,
} from "@durbash/infra";

import type { KernelConfig } from "../../config/index.js";
import { requireActor } from "../request-context.js";

export function registerInternalRoutes(
  app: FastifyInstance,
  dependencies: {
    readonly config: KernelConfig;
    readonly authenticate: preHandlerAsyncHookHandler;
    readonly requireAgentRead: preHandlerHookHandler;
    readonly requireFoundationRead: preHandlerHookHandler;
    readonly requireFoundationProbe: preHandlerHookHandler;
    readonly listAgents: ListAgents;
    readonly getAgent: GetAgent;
    readonly readFoundationStatus: ReadFoundationStatus;
    readonly executeFoundationProbe: ExecuteFoundationProbe;
  },
): void {
  if (!dependencies.config.internalHarnessEnabled) return;

  app.get<{ Reply: WhoAmIResponse }>(
    "/internal/whoami",
    {
      preHandler: [dependencies.authenticate],
      schema: { response: { 200: WhoAmIResponseSchema } },
    },
    async (request) => {
      const actor = requireActor(request);
      return {
        requestId: actor.requestId,
        traceId: actor.traceId,
        workspaceId: actor.workspaceId,
        principalId: actor.principalId,
        principalType: actor.principalType,
        authenticationMethod: actor.authenticationMethod,
        membershipRole: actor.membershipRole,
        grantedPermissions: [...actor.grantedPermissions],
        permissionsVersion: actor.permissionsVersion,
      };
    },
  );

  app.get<{ Reply: AgentListResponse }>(
    "/internal/agents",
    {
      preHandler: [dependencies.authenticate, dependencies.requireAgentRead],
      schema: { response: { 200: AgentListResponseSchema } },
    },
    async (request) => {
      const agents = await dependencies.listAgents.execute(
        requireActor(request),
      );
      return {
        agents: agents.map((agent) => ({
          agentId: agent.agentId,
          displayName: agent.displayName,
          status: agent.status,
          currentConfigVersion: agent.currentConfigVersion,
          version: agent.version,
          createdAt: agent.createdAt.toISOString(),
          updatedAt: agent.updatedAt.toISOString(),
        })),
      };
    },
  );

  app.get<{
    Params: { agentId: string };
    Reply: AgentSummary;
  }>(
    "/internal/agents/:agentId",
    {
      preHandler: [dependencies.authenticate, dependencies.requireAgentRead],
      schema: {
        params: Type.Object(
          { agentId: Type.String({ format: "uuid" }) },
          { additionalProperties: false },
        ),
        response: { 200: AgentSummarySchema },
      },
    },
    async (request) => {
      const agent = await dependencies.getAgent.execute(
        requireActor(request),
        agentId(request.params.agentId),
      );
      return {
        agentId: agent.agentId,
        displayName: agent.displayName,
        status: agent.status,
        currentConfigVersion: agent.currentConfigVersion,
        version: agent.version,
        createdAt: agent.createdAt.toISOString(),
        updatedAt: agent.updatedAt.toISOString(),
      };
    },
  );

  app.get<{ Reply: FoundationStatusResponse }>(
    "/internal/foundation/status",
    {
      preHandler: [
        dependencies.authenticate,
        dependencies.requireFoundationRead,
      ],
      schema: { response: { 200: FoundationStatusResponseSchema } },
    },
    async (request) => {
      const status = await dependencies.readFoundationStatus.execute(
        requireActor(request),
      );
      return {
        ...status,
        workerEnabled:
          dependencies.config.processMode !== "api" &&
          dependencies.config.worker.enabled,
        outboxDispatcherEnabled:
          dependencies.config.processMode !== "api" &&
          dependencies.config.outbox.enabled,
      };
    },
  );

  app.post<{
    Body: FoundationProbeRequest;
    Reply: FoundationProbeResponse;
  }>(
    "/internal/foundation/probe",
    {
      preHandler: [
        dependencies.authenticate,
        dependencies.requireFoundationProbe,
      ],
      schema: {
        body: FoundationProbeRequestSchema,
        response: { 200: FoundationProbeResponseSchema },
      },
    },
    async (request) =>
      dependencies.executeFoundationProbe.execute(
        requireActor(request),
        request.body,
      ),
  );
}
