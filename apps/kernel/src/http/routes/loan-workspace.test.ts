import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createEmptyLoanWorkspaceData,
  LOAN_WORKSPACE_MAX_BYTES,
} from "@durbash/contracts";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import type { LoanWorkspaceHttpService } from "../../loan-workspace/http-service.js";
import { requirePermission } from "../authenticate.js";
import { installErrorHandler } from "../error-handler.js";
import { registerLoanWorkspaceRoutes } from "./loan-workspace.js";

const actor: ActorContext = {
  requestId: requestId("00000000-0000-7000-8000-000000000011"),
  traceId: traceId("00000000-0000-7000-8000-000000000012"),
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000013"),
  principalId: principalId("00000000-0000-7000-8000-000000000014"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: ["loan:read", "loan:write"],
  permissionsVersion: 1,
};

describe("loan workspace HTTP boundary", () => {
  let app: FastifyInstance;
  let load: ReturnType<typeof vi.fn<LoanWorkspaceHttpService["load"]>>;
  let save: ReturnType<typeof vi.fn<LoanWorkspaceHttpService["save"]>>;
  const headers = { authorization: "Bearer owner" };

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    load = vi.fn(async () => ({
      revision: 0,
      data: createEmptyLoanWorkspaceData(),
      messageSummaries: [],
    }));
    save = vi.fn(async (_actor, request) => ({
      revision: request.expectedRevision + 1,
      data: request.data,
      messageSummaries: [],
    }));
    registerLoanWorkspaceRoutes(app, {
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw applicationFailure({
            code: "AUTHENTICATION_REQUIRED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Authentication is required",
          });
        request.actor =
          request.headers.authorization === "Bearer reader"
            ? { ...actor, grantedPermissions: ["loan:read"] }
            : request.headers.authorization === "Bearer crm"
              ? { ...actor, grantedPermissions: ["crm:read", "crm:write"] }
              : actor;
      },
      requireLoanWorkspaceRead: requirePermission("loan:read"),
      requireLoanWorkspaceWrite: requirePermission("loan:write"),
      service: {
        load,
        save,
        importWorkspace: save,
        listMessages: async (_actor, query) => ({
          messages: [],
          nextCursor: null,
          summary: {
            contactId: query.contactId,
            humanTakeover: false,
            recentOutboundAt: [],
          },
        }),
        appendMessage: async (_actor, message) => ({
          message,
          summary: {
            contactId: message.contactId,
            humanTakeover: false,
            recentOutboundAt: [],
          },
        }),
      },
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it("serves bounded message pages and rejects unscoped or excessive queries", async () => {
    const page = await app.inject({
      method: "GET",
      url: "/api/v1/loan-workspace/messages?contactId=customer-1&limit=50",
      headers,
    });
    expect(page.statusCode).toBe(200);
    expect(page.json()).toEqual({
      messages: [],
      nextCursor: null,
      summary: {
        contactId: "customer-1",
        humanTakeover: false,
        recentOutboundAt: [],
      },
    });
    expect(page.headers["cache-control"]).toBe("no-store");
    for (const query of [
      "",
      "?contactId=c&limit=0",
      "?contactId=c&limit=101",
      "?contactId=c&limit=1.5",
      "?contactId=c&workspaceId=other",
      "?contactId=c&before=bad!",
    ]) {
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/loan-workspace/messages${query}`,
            headers,
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace/messages?contactId=c",
        })
      ).statusCode,
    ).toBe(401);
  });

  it("appends individual messages with write permission and blocks history replacement", async () => {
    const message = {
      id: "m1",
      contactId: "c1",
      text: "Hello",
      direction: "outbound",
      sender: "Advisor",
      at: "2026-09-22T10:00:00.000Z",
    };
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace/messages",
      headers,
      payload: message,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ message: unknown }>().message).toEqual(message);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace/messages",
          headers: { authorization: "Bearer reader" },
          payload: message,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace/messages?workspaceId=x",
          headers,
          payload: message,
        })
      ).statusCode,
    ).toBe(400);
    const snapshot = {
      expectedRevision: 0,
      data: { ...createEmptyLoanWorkspaceData(), messages: [message] },
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace",
          headers,
          payload: snapshot,
        })
      ).statusCode,
    ).toBe(400);
    expect(save).not.toHaveBeenCalled();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace/import",
          headers,
          payload: {
            expectedRevision: 0,
            data: createEmptyLoanWorkspaceData(),
          },
        })
      ).statusCode,
    ).toBe(200);
  });

  it("reads and saves only in the authenticated actor workspace without caching PII", async () => {
    const get = await app.inject({
      method: "GET",
      url: "/api/v1/loan-workspace",
      headers,
    });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({
      revision: 0,
      data: createEmptyLoanWorkspaceData(),
      messageSummaries: [],
    });
    expect(get.headers["cache-control"]).toBe("no-store");
    expect(load).toHaveBeenCalledWith(actor);
    const request = {
      expectedRevision: 0,
      data: createEmptyLoanWorkspaceData(),
    };
    const post = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace",
      headers,
      payload: request,
    });
    expect(post.statusCode).toBe(200);
    expect(post.json()).toEqual({
      revision: 1,
      data: request.data,
      messageSummaries: [],
    });
    expect(post.headers["cache-control"]).toBe("no-store");
    expect(save).toHaveBeenCalledWith(actor, request);
  });

  it("requires authentication and separate aggregate permissions", async () => {
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/loan-workspace" }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers: { authorization: "Bearer crm" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace",
          headers: { authorization: "Bearer reader" },
          payload: {
            expectedRevision: 0,
            data: createEmptyLoanWorkspaceData(),
          },
        })
      ).statusCode,
    ).toBe(403);
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers: { authorization: "Bearer reader" },
        })
      ).statusCode,
    ).toBe(200);
  });

  it("rejects tenant selection in either query or request body", async () => {
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace?workspaceId=other",
          headers,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-workspace",
          headers,
          payload: {
            expectedRevision: 0,
            data: createEmptyLoanWorkspaceData(),
            workspaceId: actor.workspaceId,
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects dangling references before invoking the storage service", async () => {
    const data = createEmptyLoanWorkspaceData();
    data.tasks.push({
      id: "task1",
      contactId: "other",
      applicationId: "missing",
      title: "Follow up",
      kind: "Follow-up",
      due: "2026-09-20T12:00:00Z",
      completed: false,
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace",
      headers,
      payload: { expectedRevision: 0, data },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: "INVALID_LOAN_WORKSPACE", retryable: false },
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("preserves all uploaded agent JSON metadata in responses", async () => {
    const data = createEmptyLoanWorkspaceData();
    data.agents.push({
      id: "agent1",
      name: "Assistant",
      role: "Loan enquiries",
      initials: "AS",
      active: true,
      languages: ["English"],
      handoff: "Advisor",
      configuration: {
        fileName: "agent.json",
        importedAt: "2026-09-20T12:00:00Z",
        revision: 1,
        document: {
          id: "doc1",
          title: "Assistant",
          ai_name: "Assistant",
          type: "voice",
          lang: "en",
          version: 1,
          custom: { nested: [42, null, "kept"] },
          advanced_settings: { advanced_prompt: "Greet customer", extra: true },
          flow: {
            id: "flow1",
            version: 1,
            variables: [],
            functions: [],
            nodes: [
              {
                id: "n1",
                type: "end",
                position: { x: 10 },
                data: {
                  step: 0,
                  type: "end",
                  segment_type: "end",
                  title: "End",
                  outcomes: [],
                  extra: "kept",
                },
              },
            ],
            edges: [],
            extra: "kept",
          },
        },
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace",
      headers,
      payload: { expectedRevision: 0, data },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      revision: 1,
      data,
      messageSummaries: [],
    });
  });

  it("reports stale revisions as a conflict without disguising them as a successful save", async () => {
    save.mockRejectedValueOnce(
      applicationFailure({
        code: "LOAN_WORKSPACE_REVISION_CONFLICT",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "Reload before saving again",
      }),
    );
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace",
      headers,
      payload: { expectedRevision: 0, data: createEmptyLoanWorkspaceData() },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { code: "LOAN_WORKSPACE_REVISION_CONFLICT", retryable: false },
    });
  });

  it("enforces the aggregate byte bound before accepting large request bodies", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace",
      headers,
      payload: { padding: "x".repeat(LOAN_WORKSPACE_MAX_BYTES) },
    });
    expect(response.statusCode).toBe(413);
    expect(save).not.toHaveBeenCalled();
  });
});
