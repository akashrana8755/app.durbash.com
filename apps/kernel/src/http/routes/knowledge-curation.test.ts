import Fastify, { type FastifyInstance } from "fastify";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import type { KnowledgeCurationHttpService } from "../../knowledge/index.js";
import { installErrorHandler } from "../error-handler.js";
import { registerKnowledgeCurationRoutes } from "./knowledge-curation.js";

const id = "00000000-0000-7000-8000-000000000001";
const actor: ActorContext = {
  requestId: requestId(id),
  traceId: traceId(id),
  workspaceId: workspaceId(id),
  principalId: principalId(id),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: ["knowledge:read", "knowledge:write"],
  permissionsVersion: 1,
};
const collection = {
  id,
  name: "Loan policies",
  description: "",
  documentCount: 0,
  createdAt: "2026-09-20T00:00:00.000Z",
};
const document = {
  id,
  collectionId: id,
  title: "Policy",
  currentVersionId: id,
  publishedVersionId: null,
  versions: [],
  createdAt: collection.createdAt,
};
const upload = {
  title: "Policy",
  metadata: {
    loanProduct: "Home loan",
    lender: "",
    language: "en",
    effectiveFrom: null,
    effectiveUntil: null,
  },
  content: { sourceType: "TEXT", text: "Minimum age is 21 years." },
};
const key = { "idempotency-key": "curation-test-request" };

describe("curated knowledge HTTP boundary", () => {
  let app: FastifyInstance;
  let service: {
    [K in keyof KnowledgeCurationHttpService]: ReturnType<
      typeof vi.fn<KnowledgeCurationHttpService[K]>
    >;
  };
  let writes: number;
  let reads: number;
  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);
    service = {
      listCollections: vi.fn(async () => [collection]),
      createCollection: vi.fn(async () => collection),
      listDocuments: vi.fn(async () => [document]),
      submitDocument: vi.fn(async () => document),
      getDocument: vi.fn(async () => document),
      updateQa: vi.fn(async () => document),
      publish: vi.fn(async () => document),
      retryGeneration: vi.fn(async () => document),
      listAgents: vi.fn(async () => []),
      setAgentCollections: vi.fn(async () => ({
        id,
        name: "Agent",
        status: "ACTIVE",
        collectionIds: [id],
      })),
      testKnowledge: vi.fn(async () => ({
        kind: "NO_RELIABLE_EVIDENCE" as const,
        answer: null,
        matches: [],
      })),
    };
    writes = 0;
    reads = 0;
    registerKnowledgeCurationRoutes(app, {
      authenticate: async (request) => {
        request.actor = actor;
      },
      requireKnowledgeRead: (_request, _reply, done) => {
        reads++;
        done();
      },
      requireKnowledgeWrite: (_request, _reply, done) => {
        writes++;
        done();
      },
      service,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it("passes authenticated tenant and real artifact content to submission", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/knowledge/collections/${id}/documents`,
      headers: key,
      payload: upload,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ document });
    expect(service.submitDocument).toHaveBeenCalledWith(
      actor,
      key["idempotency-key"],
      { ...upload, collectionId: id },
    );
    expect(writes).toBe(1);
  });

  it.each([
    { ...upload, workspaceId: id },
    { ...upload, metadata: { ...upload.metadata, tenantId: id } },
    {
      ...upload,
      content: {
        sourceType: "PDF",
        mediaType: "application/pdf",
        artifactBase64: "invalid bytes",
      },
    },
    { ...upload, title: " " },
  ])(
    "rejects malformed or tenant-controlled upload fields",
    async (payload) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/knowledge/collections/${id}/documents`,
        headers: key,
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(service.submitDocument).not.toHaveBeenCalled();
    },
  );

  it("rejects query tenant selectors and writes without idempotency key", async () => {
    expect(
      (
        await app.inject({
          url: `/api/v1/knowledge/collections?workspaceId=${id}`,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/knowledge/collections",
          payload: { name: "Policies", description: "" },
        })
      ).statusCode,
    ).toBe(400);
    expect(service.createCollection).not.toHaveBeenCalled();
  });

  it("requires optimistic revision on review and returns accepted publication", async () => {
    const url = `/api/v1/knowledge/documents/${id}/versions/${id}`;
    const body = {
      question: "What age?",
      answer: "21 years",
      status: "APPROVED",
      expectedRevision: 1,
    };
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `${url}/qas/${id}`,
          headers: key,
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    expect(service.updateQa).toHaveBeenCalledWith(actor, id, id, id, body);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `${url}/qas/${id}`,
          headers: key,
          payload: { ...body, expectedRevision: 0 },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${url}/publish`,
          headers: key,
          payload: {},
        })
      ).statusCode,
    ).toBe(202);
    expect(service.publish).toHaveBeenCalledWith(
      actor,
      key["idempotency-key"],
      id,
      id,
    );
  });

  it("derives replacement collection from the authenticated document", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/knowledge/documents/${id}/versions`,
      headers: key,
      payload: upload,
    });
    expect(response.statusCode).toBe(201);
    expect(service.getDocument).toHaveBeenCalledWith(actor, id);
    expect(service.submitDocument).toHaveBeenCalledWith(
      actor,
      key["idempotency-key"],
      { ...upload, collectionId: id },
      id,
    );
  });

  it("keeps knowledge testing read-only and scoped to the chosen collection", async () => {
    const payload = {
      query: "Age requirement",
      loanProduct: "Home loan",
      language: "en",
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/knowledge/collections/${id}/test`,
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      kind: "NO_RELIABLE_EVIDENCE" as const,
      answer: null,
      matches: [],
    });
    expect(service.testKnowledge).toHaveBeenCalledWith(actor, id, payload);
    expect(reads).toBe(1);
    expect(writes).toBe(0);
  });
});
