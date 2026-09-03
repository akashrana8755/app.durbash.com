import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import Fastify, {
  type FastifyInstance,
  type preHandlerHookHandler,
} from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  KnowledgeIngestionStatus,
  SubmitKnowledgeSourceRequest,
} from "@durbash/contracts";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import type { KnowledgeHttpService } from "../../knowledge/index.js";
import { installErrorHandler } from "../error-handler.js";
import { registerKnowledgeV1Routes } from "./knowledge.js";

const INGESTION_ID = "00000000-0000-7000-8000-000000000001";
const SOURCE_ID = "00000000-0000-7000-8000-000000000002";
const VERSION_ID = "00000000-0000-7000-8000-000000000003";
const KNOWLEDGE_BASE_ID = "00000000-0000-7000-8000-000000000004";
const TIMESTAMP = "2026-09-02T12:34:56.789Z";

const actor: ActorContext = Object.freeze({
  requestId: requestId("00000000-0000-7000-8000-000000000011"),
  traceId: traceId("00000000-0000-7000-8000-000000000012"),
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000013"),
  principalId: principalId("00000000-0000-7000-8000-000000000014"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: Object.freeze(["knowledge:read", "knowledge:write"]),
  permissionsVersion: 1,
});

const queued: KnowledgeIngestionStatus = {
  ingestionId: INGESTION_ID,
  knowledgeBaseId: KNOWLEDGE_BASE_ID,
  sourceId: SOURCE_ID,
  versionId: VERSION_ID,
  sourceType: "TEXT",
  pipelineVersion: "phase10-governed-ingestion-v1",
  status: "QUEUED",
  chunkCount: 0,
  instructionLikePatternCount: 0,
  failureCode: null,
  submittedAt: TIMESTAMP,
  startedAt: null,
  completedAt: null,
  updatedAt: TIMESTAMP,
  corpusGeneration: null,
};

const sourceRequest: SubmitKnowledgeSourceRequest = {
  knowledgeBaseId: KNOWLEDGE_BASE_ID,
  title: "Approved leasing policy",
  authority: "APPROVED",
  sensitivity: "INTERNAL",
  audience: ["leasing-agents"],
  content: {
    sourceType: "TEXT",
    text: "The leasing office is open from nine to five.",
  },
};

describe("Phase 10 knowledge routes", () => {
  let app: FastifyInstance;
  let service: KnowledgeHttpService;
  let submitSource: ReturnType<
    typeof vi.fn<KnowledgeHttpService["submitSource"]>
  >;
  let submitVersion: ReturnType<
    typeof vi.fn<KnowledgeHttpService["submitVersion"]>
  >;
  let getIngestion: ReturnType<
    typeof vi.fn<KnowledgeHttpService["getIngestion"]>
  >;
  let readChecks: number;
  let writeChecks: number;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", actor.requestId);
    app.decorateRequest("durbashTraceId", actor.traceId);
    installErrorHandler(app);

    submitSource = vi.fn(async () => ({ ingestion: queued, replayed: false }));
    submitVersion = vi.fn(async () => ({ ingestion: queued, replayed: true }));
    getIngestion = vi.fn(async () => queued);
    service = { submitSource, submitVersion, getIngestion };

    readChecks = 0;
    writeChecks = 0;
    const requireKnowledgeRead: preHandlerHookHandler = (
      _request,
      _reply,
      done,
    ) => {
      readChecks += 1;
      done();
    };
    const requireKnowledgeWrite: preHandlerHookHandler = (
      _request,
      _reply,
      done,
    ) => {
      writeChecks += 1;
      done();
    };

    registerKnowledgeV1Routes(app, {
      authenticate: async (request) => {
        request.actor = actor;
      },
      requireKnowledgeRead,
      requireKnowledgeWrite,
      service,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("submits a governed source asynchronously using the actor tenant", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/knowledge/sources",
      headers: { "idempotency-key": "source-request-1" },
      payload: sourceRequest,
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ ingestion: queued, replayed: false });
    expect(submitSource).toHaveBeenCalledWith(
      actor,
      "source-request-1",
      sourceRequest,
    );
    expect(writeChecks).toBe(1);
    expect(readChecks).toBe(0);
  });

  it("submits a replacement PDF version with a branded path identifier", async () => {
    const request = {
      content: {
        sourceType: "PDF" as const,
        mediaType: "application/pdf" as const,
        artifactBase64: "JVBERi0xLjQK",
        fileName: "replacement.pdf",
      },
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/knowledge/sources/${SOURCE_ID}/versions`,
      headers: { "idempotency-key": "version-request-1" },
      payload: request,
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ ingestion: queued, replayed: true });
    expect(submitVersion).toHaveBeenCalledWith(
      actor,
      SOURCE_ID,
      "version-request-1",
      request,
    );
    expect(writeChecks).toBe(1);
    expect(readChecks).toBe(0);
  });

  it("polls only the safe ingestion projection with read authorization", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/knowledge/ingestions/${INGESTION_ID}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(queued);
    expect(getIngestion).toHaveBeenCalledWith(actor, INGESTION_ID);
    expect(readChecks).toBe(1);
    expect(writeChecks).toBe(0);
  });

  it("requires an idempotency key before invoking a mutation", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/knowledge/sources",
      payload: sourceRequest,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: "VALIDATION_FAILED", retryable: false },
    });
    expect(submitSource).not.toHaveBeenCalled();
  });

  it("rejects caller-supplied workspace scope in body or query", async () => {
    const bodyResponse = await app.inject({
      method: "POST",
      url: "/api/v1/knowledge/sources",
      headers: { "idempotency-key": "source-request-2" },
      payload: { ...sourceRequest, workspaceId: actor.workspaceId },
    });
    const queryResponse = await app.inject({
      method: "GET",
      url: `/api/v1/knowledge/ingestions/${INGESTION_ID}?workspaceId=${actor.workspaceId}`,
    });

    expect(bodyResponse.statusCode).toBe(400);
    expect(bodyResponse.json()).toMatchObject({
      error: { code: "VALIDATION_FAILED" },
    });
    expect(queryResponse.statusCode).toBe(400);
    expect(queryResponse.json()).toMatchObject({
      error: { code: "QUERY_PARAMETERS_NOT_ALLOWED" },
    });
    expect(submitSource).not.toHaveBeenCalled();
    expect(getIngestion).not.toHaveBeenCalled();
  });

  it("rejects malformed source discriminants and identifiers", async () => {
    const contentResponse = await app.inject({
      method: "POST",
      url: "/api/v1/knowledge/sources",
      headers: { "idempotency-key": "source-request-3" },
      payload: {
        ...sourceRequest,
        content: { sourceType: "PDF", text: "ambiguous" },
      },
    });
    const identifierResponse = await app.inject({
      method: "GET",
      url: "/api/v1/knowledge/ingestions/not-a-uuid",
    });

    expect(contentResponse.statusCode).toBe(400);
    expect(identifierResponse.statusCode).toBe(400);
    expect(submitSource).not.toHaveBeenCalled();
    expect(getIngestion).not.toHaveBeenCalled();
  });
});
