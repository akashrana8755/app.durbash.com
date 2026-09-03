import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, {
  type FastifyInstance,
  type preHandlerHookHandler,
} from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import type { Phase1HttpService } from "../../phase1/index.js";
import { installErrorHandler } from "../error-handler.js";
import { registerPhase1Routes, registerProductV1Routes } from "./phase1.js";

const ID = "00000000-0000-7000-8000-000000000001";
const actor: ActorContext = Object.freeze({
  requestId: requestId("00000000-0000-7000-8000-000000000002"),
  traceId: traceId("00000000-0000-7000-8000-000000000003"),
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000004"),
  principalId: principalId("00000000-0000-7000-8000-000000000005"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: Object.freeze([
    "conversation:read",
    "conversation:write",
    "crm:read",
    "agent:execute",
    "agent:trace",
  ]),
  permissionsVersion: 1,
});

describe("Phase 6 product API routes", () => {
  let app: FastifyInstance;
  let service: Phase1HttpService;
  let listContacts: ReturnType<typeof vi.fn<Phase1HttpService["listContacts"]>>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);

    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected service call");
    };
    listContacts = vi.fn(async () => ({
      contacts: [],
      truncated: false,
      nextCursor: null,
    }));
    service = {
      listContacts,
      getContact: unavailable,
      listConversations: vi.fn(async () => ({
        conversations: [],
        truncated: false,
        nextCursor: null,
      })),
      getConversation: unavailable,
      createConversation: unavailable,
      acceptMessage: unavailable,
      listMessages: unavailable,
      getAgentRun: unavailable,
      getAgentRunTrace: unavailable,
    };
    const authenticate = async (
      request: Parameters<
        NonNullable<
          Parameters<typeof registerProductV1Routes>[1]["authenticate"]
        >
      >[0],
    ) => {
      request.actor = actor;
    };
    const allow: preHandlerHookHandler = (_request, _reply, done) => {
      done();
    };
    const businessDependencies = {
      authenticate,
      requireConversationRead: allow,
      requireConversationWrite: allow,
      requireCrmRead: allow,
      requireAgentExecute: allow,
      service,
    };
    registerProductV1Routes(app, businessDependencies);
    registerPhase1Routes(app, {
      ...businessDependencies,
      requireAgentTrace: allow,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("serves the same tenant-scoped business service through v1 and internal routes", async () => {
    const product = await app.inject({
      method: "GET",
      url: "/api/v1/contacts",
    });
    const internal = await app.inject({
      method: "GET",
      url: "/internal/contacts",
    });

    expect(product.statusCode).toBe(200);
    expect(product.json()).toEqual({
      contacts: [],
      truncated: false,
      nextCursor: null,
    });
    expect(internal.statusCode).toBe(200);
    expect(listContacts).toHaveBeenCalledTimes(2);
    expect(listContacts).toHaveBeenNthCalledWith(1, actor, { limit: 100 });
    expect(listContacts).toHaveBeenNthCalledWith(2, actor, undefined);
  });

  it("admits only bounded product pagination inputs", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/contacts?limit=25",
    });

    expect(response.statusCode).toBe(200);
    expect(listContacts).toHaveBeenCalledWith(actor, { limit: 25 });

    const internal = await app.inject({
      method: "GET",
      url: "/internal/contacts?limit=25",
    });
    expect(internal.statusCode).toBe(400);
  });

  it("rejects ambiguous duplicate pagination parameters", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/contacts?limit=10&limit=20",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: "QUERY_PARAMETERS_NOT_ALLOWED" },
    });
    expect(listContacts).not.toHaveBeenCalled();
  });

  it("rejects caller-supplied tenant selectors before invoking the service", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/contacts?workspaceId=${actor.workspaceId}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: "QUERY_PARAMETERS_NOT_ALLOWED",
        retryable: false,
      },
    });
    expect(listContacts).not.toHaveBeenCalled();
  });

  it("does not expose the raw trace endpoint on the product surface", async () => {
    expect(
      app.hasRoute({
        method: "GET",
        url: "/internal/agent-runs/:agentRunId/trace",
      }),
    ).toBe(true);
    expect(
      app.hasRoute({
        method: "GET",
        url: "/api/v1/agent-runs/:agentRunId/trace",
      }),
    ).toBe(false);

    const response = await app.inject({
      method: "GET",
      url: `/api/v1/agent-runs/${ID}/trace`,
    });
    expect(response.statusCode).toBe(404);
  });
});
