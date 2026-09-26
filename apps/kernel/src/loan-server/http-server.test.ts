import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyLoanWorkspaceData } from "@durbash/contracts";
import { ResolveActor, type ActiveMembership } from "@durbash/iam";
import {
  createTenantScope,
  principalId,
  workspaceId,
  SystemClock,
  UuidV7Generator,
  type TenantUnitOfWork,
} from "@durbash/shared";

import { RuntimeLifecycle } from "../runtime/index.js";
import type { KnowledgeCurationHttpService } from "../knowledge/curation-http-service.js";
import { LoanAccessKeyAuthenticator } from "./authenticator.js";
import { createLoanHttpServer } from "./http-server.js";

const token = randomBytes(32).toString("base64url");
const headers = { authorization: `Bearer ${token}` };
const workspace = workspaceId("00000000-0000-7000-8000-000000000001");
const principal = principalId("00000000-0000-7000-8000-000000000101");
const unexpectedKnowledgeOperation = async (): Promise<never> => {
  throw new Error("Unexpected knowledge operation");
};

describe("production loan API route isolation", () => {
  let app: FastifyInstance;
  let membership: ActiveMembership | null;
  let lifecycle: RuntimeLifecycle;
  const load = vi.fn(async () => ({
    revision: 0,
    data: createEmptyLoanWorkspaceData(),
    messageSummaries: [],
  }));
  const save = vi.fn(async () => ({
    revision: 1,
    data: createEmptyLoanWorkspaceData(),
    messageSummaries: [],
  }));
  const findActive = vi.fn(async () => membership);
  const listCollections = vi.fn(async () => []);
  const createCollection = vi.fn<
    KnowledgeCurationHttpService["createCollection"]
  >(async () => ({
    id: workspace,
    name: "Loan policies",
    description: "",
    documentCount: 0,
    createdAt: new Date().toISOString(),
  }));
  const knowledgeCurationService: KnowledgeCurationHttpService = {
    listCollections,
    createCollection,
    listDocuments: unexpectedKnowledgeOperation,
    submitDocument: unexpectedKnowledgeOperation,
    getDocument: unexpectedKnowledgeOperation,
    updateQa: unexpectedKnowledgeOperation,
    publish: unexpectedKnowledgeOperation,
    retryGeneration: unexpectedKnowledgeOperation,
    listAgents: unexpectedKnowledgeOperation,
    setAgentCollections: unexpectedKnowledgeOperation,
    testKnowledge: unexpectedKnowledgeOperation,
  };
  const readiness = vi.fn(async () => ({
    database: "up" as const,
    migrations: "current" as const,
    runtimeRoleSafe: true,
    databaseRole: "durbash_app",
    migrationVersion: 38,
  }));

  beforeEach(async () => {
    vi.clearAllMocks();
    membership = {
      workspaceId: workspace,
      principalId: principal,
      principalType: "HUMAN",
      role: "OWNER",
      permissions: ["loan:read", "loan:write"],
      permissionsVersion: 1,
    };
    const unitOfWork: TenantUnitOfWork = {
      withIdentity: async (identity, work) => work(createTenantScope(identity)),
      withActor: async (actor, work) => work(createTenantScope(actor)),
    };
    lifecycle = new RuntimeLifecycle();
    lifecycle.markReady();
    app = await createLoanHttpServer({
      authenticator: new LoanAccessKeyAuthenticator({
        host: "127.0.0.1",
        port: 3000,
        databaseUrl: "postgres://unused",
        workspaceId: workspace,
        principalId: principal,
        tokenSha256: createHash("sha256").update(token).digest("hex"),
        tokenExpiresAt: Date.now() + 60_000,
      }),
      resolveActor: new ResolveActor(unitOfWork, { findActive }),
      service: {
        load,
        save,
        importWorkspace: save,
        listMessages: async () => {
          throw new Error("Unexpected message operation");
        },
        appendMessage: async () => {
          throw new Error("Unexpected message operation");
        },
      },
      knowledgeCurationService,
      clock: new SystemClock(),
      ids: new UuidV7Generator(),
      database: { readiness },
      migrationCompatibility: { minimum: 38, maximum: 38 },
      lifecycle,
    });
  });
  afterEach(async () => {
    await app.close();
  });

  it("fails closed without a key and rechecks membership on every authenticated request", async () => {
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/loan-workspace" }))
        .statusCode,
    ).toBe(401);
    expect(findActive).not.toHaveBeenCalled();
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers,
        })
      ).statusCode,
    ).toBe(200);
    membership = null;
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers,
        })
      ).statusCode,
    ).toBe(401);
    expect(findActive).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("enforces write permissions and gives no cross-origin access", async () => {
    membership = { ...membership!, permissions: ["loan:read"] };
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/loan-workspace",
      headers: { ...headers, origin: "https://attacker.example" },
      payload: { expectedRevision: 0, data: createEmptyLoanWorkspaceData() },
    });
    expect(response.statusCode).toBe(403);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(save).not.toHaveBeenCalled();
  });

  it("registers no kernel or developer operations", async () => {
    for (const url of [
      "/internal/whoami",
      "/api/v1/operations/status",
      "/api/v1/contacts",
      "/api/v1/agents",
      "/metrics",
      "/developer",
    ]) {
      expect(
        (await app.inject({ method: "GET", url, headers })).statusCode,
      ).toBe(404);
    }
  });

  it("requires the same key and separate knowledge permissions for the new API", async () => {
    const url = "/api/v1/knowledge/collections";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(
      403,
    );
    expect(listCollections).not.toHaveBeenCalled();
    membership = { ...membership!, permissions: ["knowledge:read"] };
    const read = await app.inject({ method: "GET", url, headers });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ collections: [] });
    expect(read.headers["cache-control"]).toBe("no-store");
    const request = {
      method: "POST" as const,
      url,
      headers: { ...headers, "idempotency-key": "production-collection" },
      payload: { name: "Loan policies", description: "" },
    };
    expect((await app.inject(request)).statusCode).toBe(403);
    expect(createCollection).not.toHaveBeenCalled();
    membership = {
      ...membership,
      permissions: ["knowledge:read", "knowledge:write"],
    };
    expect((await app.inject(request)).statusCode).toBe(201);
    expect(createCollection).toHaveBeenCalledOnce();
    expect(createCollection.mock.calls[0]?.[0]).toMatchObject({
      workspaceId: workspace,
      principalId: principal,
      authenticationMethod: "API_KEY",
    });
  });

  it("bounds knowledge payloads independently from loan workspace snapshots", async () => {
    membership = {
      ...membership!,
      permissions: ["knowledge:read", "knowledge:write"],
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/knowledge/collections/${workspace}/documents`,
      headers: { ...headers, "idempotency-key": "production-upload" },
      payload: { padding: "x".repeat(1024 * 1024) },
    });
    expect(response.statusCode).toBe(413);
  });

  it("checks database readiness and refuses work while draining", async () => {
    expect(
      (await app.inject({ method: "GET", url: "/health/ready" })).statusCode,
    ).toBe(200);
    expect(readiness).toHaveBeenCalledWith({ minimum: 38, maximum: 38 });
    lifecycle.beginDrain();
    expect(
      (await app.inject({ method: "GET", url: "/health/ready" })).statusCode,
    ).toBe(503);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers,
        })
      ).statusCode,
    ).toBe(503);
    expect(load).not.toHaveBeenCalled();
  });
});
