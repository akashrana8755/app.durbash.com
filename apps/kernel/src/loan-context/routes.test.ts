import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import { requirePermission } from "../http/authenticate.js";
import { installErrorHandler } from "../http/error-handler.js";
import type {
  LoanContextHttpService,
  SaveLoanContextSummary,
} from "./http-service.js";
import { registerLoanContextRoutes } from "./routes.js";
import type { LoanContextPackage } from "./types.js";

const actor: ActorContext = {
  requestId: requestId("00000000-0000-7000-8000-000000000011"),
  traceId: traceId("00000000-0000-7000-8000-000000000012"),
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000013"),
  principalId: principalId("00000000-0000-7000-8000-000000000014"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: [
    "loan:read",
    "loan:write",
    "knowledge:read",
    "knowledge:write",
  ],
  permissionsVersion: 1,
};
const admissionId = "00000000-0000-7000-8000-000000000021";
const buildId = "00000000-0000-7000-8000-000000000022";
const knowledgeDocumentId = "00000000-0000-7000-8000-000000000023";
const headers = { authorization: "Bearer owner" };
const savedSummary: SaveLoanContextSummary = {
  contactId: "contact-1",
  expectedVersion: 0,
  throughPosition: "0",
  segments: [
    {
      scope: "LEAD",
      campaignId: "campaign-1",
      leadId: "lead-1",
      text: "Asked about document requirements.",
      evidenceMessageIds: ["message-0"],
    },
  ],
};
const built: LoanContextPackage = {
  version: 1,
  buildId,
  identity: {
    admissionId,
    workspaceId: actor.workspaceId,
    contactId: "contact-1",
    campaignId: "campaign-1",
    leadId: "lead-1",
    agentId: "agent-1",
    bindingVersion: "2",
    inboundMessageId: "message-0",
    admittedThroughPosition: "0",
  },
  disposition: "BLOCKED",
  reasons: ["AGENT_CONFIGURATION_MISSING"],
  sources: {
    workspaceRevision: "1",
    sourceFingerprint: "snapshot",
    summaryVersion: null,
    summaryThroughPosition: null,
    knowledgeFingerprint: "knowledge",
  },
  llmRequest: { messages: [], availableTools: [], responseFormat: {} },
  trace: {
    policyVersion: "loan-context-v1",
    includedMessageIds: [],
    excludedMessageIds: [],
    knowledgeEvidenceIds: [],
    crmFields: [],
    estimatedInputTokens: 0,
    inputTokenLimit: 12000,
    summaryCoverageComplete: false,
    knowledgeStatus: "EMPTY",
  },
};

describe("loan context HTTP boundary", () => {
  let app: FastifyInstance;
  let buildAdmission: ReturnType<
    typeof vi.fn<LoanContextHttpService["buildAdmission"]>
  >;
  let getTrace: ReturnType<typeof vi.fn<LoanContextHttpService["getTrace"]>>;
  let saveSummary: ReturnType<
    typeof vi.fn<LoanContextHttpService["saveSummary"]>
  >;
  let linkDocument: ReturnType<
    typeof vi.fn<LoanContextHttpService["linkDocument"]>
  >;
  let assignAgentCollections: ReturnType<
    typeof vi.fn<LoanContextHttpService["assignAgentCollections"]>
  >;
  let getCampaignKnowledgeLinks: ReturnType<
    typeof vi.fn<LoanContextHttpService["getCampaignKnowledgeLinks"]>
  >;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    buildAdmission = vi.fn(async () => built);
    getTrace = vi.fn(async () => ({
      buildId,
      disposition: built.disposition,
      trace: built.trace,
    }));
    saveSummary = vi.fn(async (_actor, input) => ({
      version: input.expectedVersion + 1,
      throughPosition: input.throughPosition,
      segments: input.segments,
    }));
    linkDocument = vi.fn(async () => undefined);
    assignAgentCollections = vi.fn(async () => undefined);
    getCampaignKnowledgeLinks = vi.fn(async (_actor, campaignId) => ({
      campaignId,
      agentId: "agent-1",
      assignedDocumentCount: 0,
      linkedDocumentCount: 0,
      readyDocumentCount: 0,
      collections: [],
      documents: [],
    }));
    registerLoanContextRoutes(app, {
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
            : request.headers.authorization === "Bearer unrelated"
              ? { ...actor, grantedPermissions: ["crm:read", "crm:write"] }
              : actor;
      },
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
      service: {
        buildAdmission,
        getTrace,
        saveSummary,
        linkDocument,
        assignAgentCollections,
        getCampaignKnowledgeLinks,
      },
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it("reads bounded campaign links with both permissions, no-store and no caller-selected tenant", async () => {
    const url = "/api/v1/loan-context/campaigns/campaign-1/knowledge-links";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    for (const authorization of ["Bearer reader", "Bearer unrelated"])
      expect(
        (await app.inject({ method: "GET", url, headers: { authorization } }))
          .statusCode,
      ).toBe(403);
    for (const [invalidUrl, status] of [
      [`${url}?workspaceId=other`, 400],
      [
        `/api/v1/loan-context/campaigns/${"a".repeat(129)}/knowledge-links`,
        414,
      ],
    ] as const)
      expect(
        (await app.inject({ method: "GET", url: invalidUrl, headers }))
          .statusCode,
      ).toBe(status);
    expect(getCampaignKnowledgeLinks).not.toHaveBeenCalled();
    const response = await app.inject({ method: "GET", url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      campaignId: "campaign-1",
      collections: [],
      documents: [],
    });
    expect(getCampaignKnowledgeLinks).toHaveBeenCalledExactlyOnceWith(
      actor,
      "campaign-1",
    );
  });

  it("builds only the persisted admission selected by the server and disables response caching", async () => {
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/loan-context/builds",
      headers: { authorization: "Bearer reader" },
      payload: { admissionId },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(built);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(buildAdmission).toHaveBeenCalledExactlyOnceWith(
      { ...actor, grantedPermissions: ["loan:read"] },
      admissionId,
    );
    expect(saveSummary).not.toHaveBeenCalled();
  });

  it("requires authentication and loan permissions on every endpoint", async () => {
    const requests = [
      {
        method: "POST",
        url: "/api/v1/loan-context/builds",
        payload: { admissionId },
      },
      { method: "GET", url: `/api/v1/loan-context/builds/${buildId}` },
      {
        method: "POST",
        url: "/api/v1/loan-context/summaries",
        payload: savedSummary,
      },
      {
        method: "PUT",
        url: "/api/v1/loan-context/document-links/document-1",
        payload: { knowledgeDocumentId },
      },
      {
        method: "PUT",
        url: "/api/v1/loan-context/agents/agent-1/collections",
        payload: { collectionIds: [knowledgeDocumentId] },
      },
    ] as const;
    for (const request of requests) {
      expect((await app.inject(request)).statusCode).toBe(401);
      expect(
        (
          await app.inject({
            ...request,
            headers: { authorization: "Bearer unrelated" },
          })
        ).statusCode,
      ).toBe(403);
    }
    for (const request of requests.slice(2))
      expect(
        (
          await app.inject({
            ...request,
            headers: { authorization: "Bearer reader" },
          })
        ).statusCode,
      ).toBe(403);
    for (const method of [
      buildAdmission,
      getTrace,
      saveSummary,
      linkDocument,
      assignAgentCollections,
    ])
      expect(method).not.toHaveBeenCalled();
  });

  it("rejects caller-selected campaign, contact, input, tenant, unknown fields and malformed identifiers", async () => {
    for (const payload of [
      {},
      { admissionId: "not-a-uuid" },
      { admissionId: 123 },
      { admissionId, workspaceId: "other-workspace" },
      { admissionId, campaignId: "other-campaign" },
      { admissionId, contactId: "other-contact" },
      { admissionId, input: { text: "Override saved input" } },
    ])
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/loan-context/builds",
            headers,
            payload,
          })
        ).statusCode,
      ).toBe(400);
    for (const url of [
      "/api/v1/loan-context/builds/not-a-uuid",
      `/api/v1/loan-context/builds/${buildId}?workspaceId=other`,
    ])
      expect(
        (await app.inject({ method: "GET", url, headers })).statusCode,
      ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-context/builds?workspaceId=other",
          headers,
          payload: { admissionId },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/loan-context/document-links/document-1",
          headers,
          payload: { knowledgeDocumentId: "not-a-uuid" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/loan-context/agents/agent-1/collections",
          headers,
          payload: {
            collectionIds: [knowledgeDocumentId, knowledgeDocumentId],
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/loan-context/summaries",
          headers,
          payload: {
            ...savedSummary,
            segments: [{ ...savedSummary.segments[0], action: "update_crm" }],
          },
        })
      ).statusCode,
    ).toBe(400);
    for (const method of [
      buildAdmission,
      getTrace,
      saveSummary,
      linkDocument,
      assignAgentCollections,
    ])
      expect(method).not.toHaveBeenCalled();
  });

  it("serves only the tenant-scoped trace delegated to the service with no-store", async () => {
    const result = await app.inject({
      method: "GET",
      url: `/api/v1/loan-context/builds/${buildId}`,
      headers,
    });
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(getTrace).toHaveBeenCalledExactlyOnceWith(actor, buildId);
    expect(result.json()).not.toHaveProperty("llmRequest");
  });

  it("delegates summary versions, evidence, document links and agent collection assignments unchanged", async () => {
    const summary = await app.inject({
      method: "POST",
      url: "/api/v1/loan-context/summaries",
      headers,
      payload: savedSummary,
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.headers["cache-control"]).toBe("no-store");
    expect(saveSummary).toHaveBeenCalledExactlyOnceWith(actor, savedSummary);
    expect(summary.json()).toEqual({
      version: 1,
      throughPosition: "0",
      segments: savedSummary.segments,
    });
    const link = await app.inject({
      method: "PUT",
      url: "/api/v1/loan-context/document-links/document-1",
      headers,
      payload: { knowledgeDocumentId },
    });
    expect(link.statusCode).toBe(204);
    expect(linkDocument).toHaveBeenCalledExactlyOnceWith(actor, {
      loanDocumentId: "document-1",
      knowledgeDocumentId,
    });
    const collection = await app.inject({
      method: "PUT",
      url: "/api/v1/loan-context/agents/agent-1/collections",
      headers,
      payload: { collectionIds: [knowledgeDocumentId] },
    });
    expect(collection.statusCode).toBe(204);
    expect(assignAgentCollections).toHaveBeenCalledExactlyOnceWith(actor, {
      agentId: "agent-1",
      collectionIds: [knowledgeDocumentId],
    });
    expect(buildAdmission).not.toHaveBeenCalled();
  });

  it("preserves stale-admission service failures and never substitutes a caller-supplied scope", async () => {
    buildAdmission.mockRejectedValueOnce(
      applicationFailure({
        code: "LOAN_CONTEXT_STALE_SCOPE",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "The active campaign changed",
      }),
    );
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/loan-context/builds",
      headers,
      payload: { admissionId },
    });
    expect(result.statusCode).toBe(409);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.json<{ error: { code: string } }>().error.code).toBe(
      "LOAN_CONTEXT_STALE_SCOPE",
    );
    expect(buildAdmission).toHaveBeenCalledTimes(1);
  });
});
