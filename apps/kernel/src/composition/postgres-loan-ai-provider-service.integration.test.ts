import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "kysely";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import { ResolveActor } from "@durbash/iam";
import { PostgresMembershipRepository } from "@durbash/iam/postgres";
import {
  principalId,
  workspaceId,
  requestId,
  traceId,
  type ActorContext,
  type WorkspaceId,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanAiProviderService } from "./postgres-loan-ai-provider-service.js";
import type { LoanAiProviderConfig } from "../loan-ai-provider/config.js";
import type { LoanAiProviderProbeResult } from "../loan-ai-provider/probe.js";
const database = loadTestConfig();
const admin = new pg.Client({
  connectionString: database.database.migrationUrl!,
});
const config: LoanAiProviderConfig = {
  encryptionKey: randomBytes(32),
  fallbackApiKey: "test-only-environment-key-9876",
  fallbackConversationModel: "gpt-4.1-mini-2025-04-14",
  fallbackDocumentModel: "gpt-4.1-mini-2025-04-14",
  allowLive: true,
};
const key = "test-only-replacement-secret-1234";
const candidate = {
  revision: 0,
  conversationModel: config.fallbackConversationModel,
  documentModel: config.fallbackDocumentModel,
};
let connection: PostgresConnection,
  uow: PostgresTenantUnitOfWork,
  resolver: ResolveActor,
  tenant: WorkspaceId,
  owner: ActorContext,
  manager: ActorContext,
  advisor: ActorContext,
  automation: ActorContext,
  service: PostgresLoanAiProviderService;
let principalIds: string[] = [];
const probe = { test: vi.fn<() => Promise<LoanAiProviderProbeResult>>() };
async function createActor(
  role: "OWNER" | "OPERATOR" | "SERVICE",
  permissions: string[],
  type: "HUMAN" | "SERVICE" = "HUMAN",
) {
  const id = principalId(randomUUID());
  principalIds.push(id);
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,$2,'ai-provider-test',$1::text,'Test owner')",
    [id, type],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,$3,$4)",
    [tenant, id, role, permissions],
  );
  return resolver.execute({
    workspaceId: tenant,
    principalId: id,
    principalType: type,
    authenticationMethod: type === "HUMAN" ? "OIDC" : "API_KEY",
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  });
}
describe("Workspace OpenAI settings authorization, storage and testing", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    connection = new PostgresConnection({
      url: database.database.url,
      poolMin: 0,
      poolMax: 6,
      applicationName: "ai-provider-integration",
      statementTimeoutMs: 10000,
      lockTimeoutMs: 5000,
    });
    uow = new PostgresTenantUnitOfWork(connection);
    resolver = new ResolveActor(uow, new PostgresMembershipRepository());
  });
  beforeEach(async () => {
    tenant = workspaceId(randomUUID());
    principalIds = [];
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'AI provider test')",
      [tenant, `provider-${tenant}`],
    );
    owner = await createActor("OWNER", [
      "loan:read",
      "loan:write",
      "staff:owner",
    ]);
    manager = await createActor("OPERATOR", [
      "loan:read",
      "loan:write",
      "staff:manager",
    ]);
    advisor = await createActor("OPERATOR", [
      "loan:read",
      "loan:write",
      "staff:advisor",
    ]);
    automation = await createActor(
      "SERVICE",
      ["loan:read", "loan:write", "knowledge:read"],
      "SERVICE",
    );
    probe.test
      .mockReset()
      .mockResolvedValue({ success: true, errorCode: null });
    service = new PostgresLoanAiProviderService(uow, config, probe);
  });
  afterEach(async () => {
    await admin.query("DELETE FROM platform.workspaces WHERE workspace_id=$1", [
      tenant,
    ]);
    await admin.query(
      "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
      [principalIds],
    );
  });
  afterAll(async () => {
    await connection?.destroy();
    await admin.end();
  });
  it("exposes masked environment state only to the OIDC owner", async () => {
    const settings = await service.get(owner);
    expect(settings).toMatchObject({
      revision: 0,
      source: "environment",
      keyLast4: "9876",
      storageAvailable: true,
      connectionStatus: "UNTESTED",
    });
    expect(JSON.stringify(settings)).not.toContain(config.fallbackApiKey);
    for (const denied of [
      manager,
      advisor,
      automation,
      { ...owner, authenticationMethod: "API_KEY" as const },
      { ...owner, grantedPermissions: ["loan:read"] },
    ]) {
      await expect(service.get(denied)).rejects.toMatchObject({
        code: "AI_PROVIDER_FORBIDDEN",
      });
      await expect(service.save(denied, candidate)).rejects.toMatchObject({
        code: "AI_PROVIDER_FORBIDDEN",
      });
      await expect(service.test(denied, candidate)).rejects.toMatchObject({
        code: "AI_PROVIDER_FORBIDDEN",
      });
    }
    expect(probe.test).not.toHaveBeenCalled();
  });
  it("saves ciphertext with CAS and an audit record, never returning the full key", async () => {
    const result = await service.save(owner, { ...candidate, apiKey: key });
    expect(result).toMatchObject({
      revision: 1,
      source: "workspace",
      keyLast4: "1234",
      updatedBy: { principalId: owner.principalId, displayName: "Test owner" },
      connectionStatus: "UNTESTED",
    });
    expect(JSON.stringify(result)).not.toContain(key);
    const row = await admin.query<{ encrypted_api_key: string }>(
      "SELECT * FROM loan.ai_provider_settings WHERE workspace_id=$1",
      [tenant],
    );
    expect(JSON.stringify(row.rows)).not.toContain(key);
    expect(row.rows[0]!.encrypted_api_key).toMatch(/^v1:/);
    const audits = await admin.query(
      "SELECT action,details FROM loan.staff_audit WHERE workspace_id=$1",
      [tenant],
    );
    expect(audits.rows).toEqual([
      {
        action: "AI_PROVIDER_UPDATED",
        details: {
          revision: 1,
          keyReplaced: true,
          conversationModel: candidate.conversationModel,
          documentModel: candidate.documentModel,
        },
      },
    ]);
    await expect(service.save(owner, candidate)).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
    });
  });
  it("uses the updater's preferred workspace name rather than their global identity name", async () => {
    await admin.query(
      "INSERT INTO loan.staff_bindings(workspace_id,principal_id,issuer,subject,email,display_name) VALUES($1,$2::uuid,'https://staff.example.test',$2::text,$3,'Preferred Owner')",
      [tenant, owner.principalId, `${owner.principalId}@example.test`],
    );
    expect(await service.save(owner, candidate)).toMatchObject({
      updatedBy: {
        principalId: owner.principalId,
        displayName: "Preferred Owner",
      },
    });
  });
  it("preserves the existing key for model-only edits and resolves fresh credentials for automation", async () => {
    await service.save(owner, { ...candidate, apiKey: key });
    await service.save(owner, {
      ...candidate,
      revision: 1,
      documentModel: "gpt-4.1-2025-04-14",
    });
    expect(await service.resolveForRuntime(automation)).toEqual({
      apiKey: key,
      conversationModel: candidate.conversationModel,
      documentModel: "gpt-4.1-2025-04-14",
    });
    await service.save(owner, {
      ...candidate,
      revision: 2,
      apiKey: "test-only-another-replacement-5678",
    });
    expect((await service.resolveForRuntime(automation))?.apiKey).toBe(
      "test-only-another-replacement-5678",
    );
  });
  it("refuses stale owner and automation permission snapshots inside the transaction", async () => {
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions=ARRAY['loan:read'],permissions_version=permissions_version+1 WHERE workspace_id=$1 AND principal_id=$2",
      [tenant, owner.principalId],
    );
    await expect(service.get(owner)).rejects.toMatchObject({
      code: "AI_PROVIDER_FORBIDDEN",
    });
    await expect(service.save(owner, candidate)).rejects.toMatchObject({
      code: "AI_PROVIDER_FORBIDDEN",
    });
    await admin.query(
      "UPDATE iam.workspace_memberships SET status='SUSPENDED',permissions_version=permissions_version+1 WHERE workspace_id=$1 AND principal_id=$2",
      [tenant, automation.principalId],
    );
    await expect(service.resolveForRuntime(automation)).rejects.toMatchObject({
      code: "AI_PROVIDER_FORBIDDEN",
    });
  });
  it("does not expose writes/tests without encryption storage, and fails closed if a stored key cannot decrypt", async () => {
    const unconfigured: LoanAiProviderConfig = {
      fallbackApiKey: config.fallbackApiKey!,
      fallbackConversationModel: config.fallbackConversationModel,
      fallbackDocumentModel: config.fallbackDocumentModel,
      allowLive: true,
    };
    const disabled = new PostgresLoanAiProviderService(
      uow,
      unconfigured,
      probe,
    );
    expect(await disabled.get(owner)).toMatchObject({
      storageAvailable: false,
      keyLast4: "9876",
    });
    await expect(disabled.save(owner, candidate)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    await expect(disabled.test(owner, candidate)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    await service.save(owner, { ...candidate, apiKey: key });
    await expect(disabled.resolveForRuntime(automation)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    const wrong = new PostgresLoanAiProviderService(
      uow,
      { ...config, encryptionKey: randomBytes(32) },
      probe,
    );
    await expect(wrong.get(owner)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
  });
  it("fences ciphertext and metadata by tenant RLS", async () => {
    await service.save(owner, { ...candidate, apiKey: key });
    const second = workspaceId(randomUUID());
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Other')",
      [second, `provider-${second}`],
    );
    try {
      const rows = await uow.withIdentity(
        { ...owner, workspaceId: second },
        (scope) =>
          sql`SELECT * FROM loan.ai_provider_settings WHERE workspace_id=${tenant}::uuid`.execute(
            tenantDatabase(scope),
          ),
      );
      expect(rows.rows).toEqual([]);
    } finally {
      await admin.query(
        "DELETE FROM platform.workspaces WHERE workspace_id=$1",
        [second],
      );
    }
  });
  it("records successful tests only for matching saved settings and invalidates status on edit", async () => {
    await service.save(owner, { ...candidate, apiKey: key });
    const tested = await service.test(owner, { ...candidate, revision: 1 });
    expect(tested).toMatchObject({
      success: true,
      persisted: true,
      settings: { revision: 1, connectionStatus: "CONNECTED" },
    });
    expect(probe.test).toHaveBeenCalledWith({
      apiKey: key,
      conversationModel: candidate.conversationModel,
      documentModel: candidate.documentModel,
    });
    expect((await service.get(owner)).testedAt).not.toBeNull();
    expect(
      await service.save(owner, {
        ...candidate,
        revision: 1,
        conversationModel: "gpt-4.1-2025-04-14",
      }),
    ).toMatchObject({
      revision: 2,
      connectionStatus: "UNTESTED",
      testedAt: null,
    });
  });
  it("never persists a draft test against the saved configuration", async () => {
    const result = await service.test(owner, { ...candidate, apiKey: key });
    expect(result).toMatchObject({
      success: true,
      persisted: false,
      settings: {
        revision: 0,
        source: "environment",
        keyLast4: "9876",
        connectionStatus: "UNTESTED",
      },
    });
    expect(JSON.stringify(result)).not.toContain(key);
  });
  it("invalidates environment test status when the external fallback key changes", async () => {
    expect(await service.test(owner, candidate)).toMatchObject({
      persisted: true,
      settings: { connectionStatus: "CONNECTED" },
    });
    const rotated = new PostgresLoanAiProviderService(
      uow,
      { ...config, fallbackApiKey: key },
      probe,
    );
    expect(await rotated.get(owner)).toMatchObject({
      connectionStatus: "UNTESTED",
      testedAt: null,
      keyLast4: "1234",
    });
  });
  it("does not mark a concurrent replacement connected when an older test finishes", async () => {
    let release!: (value: LoanAiProviderProbeResult) => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    probe.test.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const test = service.test(owner, candidate);
    await waiting;
    await service.save(owner, { ...candidate, apiKey: key });
    release({ success: true, errorCode: null });
    expect(await test).toMatchObject({
      success: true,
      persisted: false,
      settings: { revision: 1, connectionStatus: "UNTESTED", keyLast4: "1234" },
    });
  });
  it("sanitizes test failures, enforces durable rate limit and never logs test secrets", async () => {
    probe.test.mockResolvedValue({ success: false, errorCode: "INVALID_KEY" });
    expect(await service.test(owner, candidate)).toMatchObject({
      success: false,
      errorCode: "INVALID_KEY",
      persisted: true,
      settings: { connectionStatus: "FAILED", lastErrorCode: "INVALID_KEY" },
    });
    await expect(service.test(owner, candidate)).rejects.toMatchObject({
      code: "TEST_RATE_LIMITED",
    });
    expect(probe.test).toHaveBeenCalledTimes(1);
    const audits = await admin.query(
      "SELECT details FROM loan.staff_audit WHERE workspace_id=$1",
      [tenant],
    );
    expect(JSON.stringify(audits.rows)).not.toContain(config.fallbackApiKey);
  });
  it("never calls OpenAI unless live processing is explicitly enabled", async () => {
    const disabled = new PostgresLoanAiProviderService(
      uow,
      { ...config, allowLive: false },
      probe,
    );
    await expect(disabled.test(owner, candidate)).rejects.toMatchObject({
      code: "LIVE_DISABLED",
    });
    expect(probe.test).not.toHaveBeenCalled();
  });
  it("allows configuring models before adding a key and reports absent credentials", async () => {
    const empty: LoanAiProviderConfig = {
      encryptionKey: config.encryptionKey!,
      fallbackConversationModel: config.fallbackConversationModel,
      fallbackDocumentModel: config.fallbackDocumentModel,
      allowLive: true,
    };
    const unconfigured = new PostgresLoanAiProviderService(uow, empty, probe);
    expect(await unconfigured.get(owner)).toMatchObject({
      source: "none",
      connectionStatus: "NOT_CONFIGURED",
      keyLast4: null,
    });
    expect(await unconfigured.resolveForRuntime(automation)).toBeUndefined();
    expect(await unconfigured.test(owner, candidate)).toMatchObject({
      success: false,
      errorCode: "NOT_CONFIGURED",
      persisted: false,
    });
    expect(probe.test).not.toHaveBeenCalled();
    expect(await unconfigured.save(owner, candidate)).toMatchObject({
      revision: 1,
      connectionStatus: "NOT_CONFIGURED",
    });
  });
  it("validates model/key inputs in the service, independently of HTTP schemas", async () => {
    for (const input of [
      { ...candidate, conversationModel: "not-approved" },
      { ...candidate, apiKey: "private-short" },
      { ...candidate, revision: -1 },
    ]) {
      await expect(service.save(owner, input)).rejects.toMatchObject({
        code: "AI_PROVIDER_INVALID",
      });
      await expect(service.test(owner, input)).rejects.toMatchObject({
        code: "AI_PROVIDER_INVALID",
      });
    }
    expect(probe.test).not.toHaveBeenCalled();
  });
});
