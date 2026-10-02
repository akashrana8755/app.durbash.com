import { createHmac, createHash, randomBytes, randomUUID } from "node:crypto";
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
import { PostgresLoanWhatsappCloudService } from "./postgres-loan-whatsapp-cloud-service.js";
import { PostgresLoanWhatsappService } from "./postgres-loan-whatsapp-service.js";
import { PostgresLoanSimulatorService } from "./postgres-loan-simulator-service.js";
import { verifyCloudWhatsappWebhook } from "../loan-whatsapp-cloud/webhook.js";
import { PostgresLoanCloudInbox } from "./postgres-loan-cloud-inbox.js";
import { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import {
  assertCloudAdmissionEnabled,
  campaignMessagingAccount,
  cloudRoutingFailure,
} from "../loan-whatsapp-cloud/routing.js";
import type { LoanWhatsappCloudConfig } from "../loan-whatsapp-cloud/config.js";
import type { LoanWhatsappCloudProbeResult } from "../loan-whatsapp-cloud/contracts.js";
import type { LoanMessageTemplate } from "@durbash/contracts";
import { PostgresLoanTemplateStatusInbox } from "./postgres-loan-template-status-inbox.js";
const database = loadTestConfig();
const admin = new pg.Client({
  connectionString: database.database.migrationUrl!,
});
const config: LoanWhatsappCloudConfig = {
  encryptionKey: randomBytes(32),
  graphVersion: "v23.0",
  publicWebhookBaseUrl: "https://hooks.example.test",
  allowLive: true,
};
const candidate = {
  revision: 0,
  phoneNumberId: "123456789",
  wabaId: "234567890",
  appId: "345678901",
  accessToken: "test-only-private-access-token-1234",
  appSecret: "test-only-private-app-secret-5678",
};
let connection: PostgresConnection,
  uow: PostgresTenantUnitOfWork,
  resolver: ResolveActor,
  tenant: WorkspaceId,
  owner: ActorContext,
  manager: ActorContext,
  automation: ActorContext,
  service: PostgresLoanWhatsappCloudService;
let principalIds: string[] = [],
  campaignPosition = 0;
const provider = {
  validate: vi.fn<() => Promise<LoanWhatsappCloudProbeResult>>(),
  sendTest: vi.fn<() => Promise<LoanWhatsappCloudProbeResult>>(),
  templates: vi.fn(),
  catalog: vi.fn(),
  submitTemplate: vi.fn(),
  uploadTemplateSample: vi.fn(),
};
async function createActor(
  role: "OWNER" | "OPERATOR" | "SERVICE",
  permissions: string[],
  type: "HUMAN" | "SERVICE" = "HUMAN",
) {
  const id = principalId(randomUUID());
  principalIds.push(id);
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,$2,'cloud-settings-test',$1::text,'Cloud Owner')",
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
async function createCampaign(id = "campaign-a", contactId = `${id}-contact`) {
  const position = campaignPosition++;
  await admin.query(
    "INSERT INTO loan.contacts(workspace_id,id,position,payload) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO NOTHING",
    [
      tenant,
      contactId,
      position,
      JSON.stringify({
        id: contactId,
        name: "Customer",
        phone: `91990000000${position}`,
      }),
    ],
  );
  for (const table of ["agents", "templates", "funnels"])
    await admin.query(
      `INSERT INTO loan.${table}(workspace_id,id,position,payload) VALUES($1,'fixture',0,$2) ON CONFLICT(workspace_id,id) DO NOTHING`,
      [tenant, JSON.stringify({ id: "fixture", product: "Home loan" })],
    );
  await admin.query(
    "INSERT INTO loan.campaigns(workspace_id,id,position,payload) VALUES($1,$2,$3,$4)",
    [
      tenant,
      id,
      position,
      JSON.stringify({
        id,
        name: id,
        product: "Home loan",
        status: "Draft",
        agentId: "fixture",
        funnelId: "fixture",
        templateId: "fixture",
      }),
    ],
  );
  await admin.query(
    "INSERT INTO loan.campaign_leads(workspace_id,campaign_id,position,contact_id) VALUES($1,$2,0,$3)",
    [tenant, id, contactId],
  );
  return { id, contactId };
}
async function ready() {
  await service.save(owner, candidate);
  await service.validate(owner, { revision: 1 });
  const runtime = (await service.resolveForRuntime(automation))!;
  expect(
    await service.markWebhookVerified(automation, {
      connectionId: runtime.connectionId,
      revision: 1,
    }),
  ).toBe(true);
  return runtime;
}
describe("WhatsApp Cloud tenant settings and live activation fences", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    connection = new PostgresConnection({
      url: database.database.url,
      poolMin: 0,
      poolMax: 6,
      applicationName: "cloud-settings-integration",
      statementTimeoutMs: 10000,
      lockTimeoutMs: 5000,
    });
    uow = new PostgresTenantUnitOfWork(connection);
    resolver = new ResolveActor(uow, new PostgresMembershipRepository());
  });
  beforeEach(async () => {
    tenant = workspaceId(randomUUID());
    principalIds = [];
    campaignPosition = 0;
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Cloud settings test')",
      [tenant, `cloud-${tenant}`],
    );
    await admin.query("INSERT INTO loan.workspaces(workspace_id) VALUES($1)", [
      tenant,
    ]);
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
    automation = await createActor(
      "SERVICE",
      ["loan:read", "loan:write"],
      "SERVICE",
    );
    provider.validate
      .mockReset()
      .mockResolvedValue({ success: true, errorCode: null });
    provider.sendTest.mockReset().mockResolvedValue({
      success: true,
      errorCode: null,
      providerMessageId: "wamid.test",
    });
    provider.templates.mockReset().mockResolvedValue([]);
    provider.catalog.mockReset().mockResolvedValue([]);
    provider.submitTemplate.mockReset();
    provider.uploadTemplateSample
      .mockReset()
      .mockResolvedValue({ handle: "test-sample-handle" });
    service = new PostgresLoanWhatsappCloudService(uow, config, provider);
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
  it("allows only OIDC Owners, fencing both stale control-plane and runtime actors", async () => {
    for (const denied of [
      manager,
      automation,
      { ...owner, authenticationMethod: "DEV_JWT" as const },
      { ...owner, grantedPermissions: ["loan:read"] },
    ]) {
      await expect(service.get(denied)).rejects.toMatchObject({
        code: "WHATSAPP_CLOUD_FORBIDDEN",
      });
      await expect(service.save(denied, candidate)).rejects.toMatchObject({
        code: "WHATSAPP_CLOUD_FORBIDDEN",
      });
      await expect(service.revealVerifyToken(denied)).rejects.toMatchObject({
        code: "WHATSAPP_CLOUD_FORBIDDEN",
      });
    }
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1,permissions=ARRAY['loan:read'] WHERE workspace_id=$1 AND principal_id=$2",
      [tenant, owner.principalId],
    );
    await expect(service.get(owner)).rejects.toMatchObject({
      code: "WHATSAPP_CLOUD_FORBIDDEN",
    });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1,status='SUSPENDED' WHERE workspace_id=$1 AND principal_id=$2",
      [tenant, automation.principalId],
    );
    await expect(service.resolveForRuntime(automation)).rejects.toMatchObject({
      code: "WHATSAPP_CLOUD_FORBIDDEN",
    });
    expect(provider.validate).not.toHaveBeenCalled();
  });
  it("stores encrypted secrets with stable identity, masked responses, CAS and safe audits", async () => {
    const first = await service.save(owner, candidate);
    expect(first).toMatchObject({
      revision: 1,
      tokenLast4: "1234",
      hasAppSecret: true,
      enabled: false,
      validationStatus: "UNTESTED",
    });
    expect(first.accountId).toBe(`meta:${first.connectionId}`);
    expect(first.webhookUrl).toBe(
      `https://hooks.example.test/webhooks/loan-whatsapp/cloud/${first.connectionId}`,
    );
    const revealed = await service.revealVerifyToken(owner);
    expect(revealed.verifyToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const raw = await admin.query<{ encrypted_credentials: string }>(
      "SELECT * FROM loan.whatsapp_cloud_settings WHERE workspace_id=$1",
      [tenant],
    );
    expect(raw.rows[0]!.encrypted_credentials).toMatch(/^v1:/);
    const audited = await admin.query(
      "SELECT action,details FROM loan.staff_audit WHERE workspace_id=$1",
      [tenant],
    );
    for (const secret of [
      candidate.accessToken,
      candidate.appSecret,
      revealed.verifyToken,
    ]) {
      expect(JSON.stringify(first)).not.toContain(secret);
      expect(JSON.stringify(raw.rows)).not.toContain(secret);
      expect(JSON.stringify(audited.rows)).not.toContain(secret);
    }
    await expect(service.save(owner, candidate)).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
    });
    const second = await service.save(owner, {
      revision: 1,
      phoneNumberId: candidate.phoneNumberId,
      wabaId: candidate.wabaId,
      appId: candidate.appId,
    });
    expect(second.connectionId).toBe(first.connectionId);
    expect(second.accountId).toBe(first.accountId);
    expect((await service.resolveForRuntime(automation))?.accessToken).toBe(
      candidate.accessToken,
    );
    expect((await service.revealVerifyToken(owner)).verifyToken).not.toBe(
      revealed.verifyToken,
    );
  });
  it("keeps read-only status available without storage and fails closed on credentials", async () => {
    const unavailable = new PostgresLoanWhatsappCloudService(
      uow,
      { graphVersion: "v23.0", allowLive: true },
      provider,
    );
    expect(await unavailable.get(owner)).toMatchObject({
      storageAvailable: false,
      validationStatus: "NOT_CONFIGURED",
    });
    await expect(unavailable.save(owner, candidate)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    await service.save(owner, candidate);
    expect(await unavailable.get(owner)).toMatchObject({
      storageAvailable: false,
      enabled: false,
      tokenLast4: "1234",
    });
    await expect(
      unavailable.resolveForRuntime(automation),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    const wrong = new PostgresLoanWhatsappCloudService(
      uow,
      { ...config, encryptionKey: randomBytes(32) },
      provider,
    );
    expect(await wrong.get(owner)).toMatchObject({
      storageAvailable: false,
      enabled: false,
    });
  });
  it("enforces tenant RLS on credentials and metadata", async () => {
    await service.save(owner, candidate);
    const second = workspaceId(randomUUID());
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Other')",
      [second, `other-${second}`],
    );
    try {
      const rows = await uow.withIdentity(
        { ...owner, workspaceId: second },
        (scope) =>
          sql`SELECT * FROM loan.whatsapp_cloud_settings WHERE workspace_id=${tenant}::uuid`.execute(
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
  it("requires saved validation, exact webhook revision and explicit clean campaigns", async () => {
    await createCampaign();
    await service.save(owner, candidate);
    await expect(
      service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] }),
    ).rejects.toMatchObject({ code: "CONNECTION_NOT_READY" });
    const checked = await service.validate(owner, { revision: 1 });
    expect(checked).toMatchObject({
      success: true,
      persisted: true,
      settings: { validationStatus: "CONNECTED", enabled: false },
    });
    const current = (await service.resolveForRuntime(automation))!;
    expect(
      await service.markWebhookVerified(automation, {
        connectionId: current.connectionId,
        revision: 0,
      }),
    ).toBe(false);
    expect(
      await service.markWebhookVerified(automation, {
        connectionId: randomUUID(),
        revision: 1,
      }),
    ).toBe(false);
    await expect(
      service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] }),
    ).rejects.toMatchObject({ code: "CONNECTION_NOT_READY" });
    await service.markWebhookVerified(automation, {
      connectionId: current.connectionId,
      revision: 1,
    });
    await expect(
      service.activate(owner, { revision: 1, campaignIds: [] }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_INVALID" });
    await expect(
      service.activate(owner, { revision: 1, campaignIds: ["missing"] }),
    ).rejects.toMatchObject({ code: "CAMPAIGN_NOT_ELIGIBLE" });
    expect(
      await service.activate(owner, {
        revision: 1,
        campaignIds: ["campaign-a"],
      }),
    ).toMatchObject({
      revision: 2,
      enabled: true,
      campaignIds: ["campaign-a"],
    });
    expect((await service.resolveForRuntime(automation))?.enabled).toBe(true);
  });
  it("retains assignments on deactivate/save and prevents rerouting historical campaigns", async () => {
    await createCampaign();
    await createCampaign("campaign-b");
    const runtime = await ready();
    await service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] });
    expect(await service.deactivate(owner, { revision: 2 })).toMatchObject({
      revision: 3,
      enabled: false,
      campaignIds: ["campaign-a"],
    });
    await expect(
      service.activate(owner, { revision: 3, campaignIds: ["campaign-b"] }),
    ).rejects.toMatchObject({ code: "CAMPAIGN_ASSIGNMENT_LOCKED" });
    await expect(
      service.save(owner, { ...candidate, revision: 3, phoneNumberId: "999" }),
    ).rejects.toMatchObject({ code: "CONNECTION_IDENTITY_LOCKED" });
    expect(
      await service.save(owner, {
        ...candidate,
        revision: 3,
        accessToken: "replacement-private-secret-5555",
      }),
    ).toMatchObject({
      revision: 4,
      enabled: false,
      validationStatus: "UNTESTED",
      webhookVerifiedAt: null,
      campaignIds: ["campaign-a"],
      connectionId: runtime.connectionId,
    });
    expect(
      await service.markWebhookVerified(automation, {
        connectionId: runtime.connectionId,
        revision: 3,
      }),
    ).toBe(false);
  });
  it("replaces identity atomically while preserving archived credentials, assignments and receipts", async () => {
    await createCampaign();
    await createCampaign("campaign-b");
    const original = await ready();
    await service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] });
    const old = (await service.resolveForRuntime(automation))!;
    const inbox = new PostgresLoanCloudInbox(uow);
    await inbox.receipts(automation, [
      {
        accountId: old.accountId,
        providerMessageId: "wamid.old-test",
        status: "read",
        occurredAt: new Date().toISOString(),
      },
    ]);
    const replacement = {
      revision: 2,
      connectionId: old.connectionId,
      phoneNumberId: "987654321",
      wabaId: "876543210",
      appId: candidate.appId,
      accessToken: "new-production-fixture-token-1234",
    };
    const settings = await service.replace(owner, replacement);
    expect(settings).toMatchObject({
      revision: 3,
      enabled: false,
      campaignIds: [],
      validationStatus: "UNTESTED",
      webhookVerifiedAt: null,
      testedAt: null,
    });
    expect(settings.connectionId).not.toBe(old.connectionId);
    expect(settings.webhookUrl).toContain(settings.connectionId!);
    expect(settings.eligibleCampaigns.map((c) => c.id)).toEqual(["campaign-b"]);
    expect(JSON.stringify(settings)).not.toContain(replacement.accessToken);
    const simulator = new PostgresLoanSimulatorService(uow, {
      put: vi.fn(),
      read: vi.fn(),
    });
    expect((await simulator.state(owner)).campaigns.map((c) => c.id)).toEqual([
      "campaign-b",
    ]);
    await expect(
      simulator.enableCampaign(owner, "campaign-a"),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_META_CONFLICT" });
    const fresh = (await service.resolveForRuntime(automation))!;
    expect(fresh.appSecret).toBe(original.appSecret);
    expect(fresh.verifyToken).not.toBe(original.verifyToken);
    expect(fresh.accessToken).toBe(replacement.accessToken);
    const archived = (await service.resolveForWebhook(
      automation,
      old.connectionId,
    ))!;
    const rawBody = Buffer.from(
      JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: old.wabaId,
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { phone_number_id: old.phoneNumberId },
                  statuses: [
                    {
                      id: "wamid.historical",
                      recipient_id: "919900000000",
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      status: "delivered",
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    const signed = {
      rawBody,
      signature: `sha256=${createHmac("sha256", old.appSecret).update(rawBody).digest("hex")}`,
    };
    const historical = verifyCloudWhatsappWebhook({
      ...signed,
      connection: archived,
    });
    expect(historical.statuses[0]).toMatchObject({
      accountId: old.accountId,
      status: "delivered",
    });
    expect(() =>
      verifyCloudWhatsappWebhook({ ...signed, connection: fresh }),
    ).toThrow();
    expect(archived).toMatchObject({ ...old, enabled: false, enabledAt: null });
    expect(
      await service.markWebhookVerified(automation, {
        connectionId: old.connectionId,
        revision: 2,
      }),
    ).toBe(true);
    expect(
      await service.markWebhookVerified(automation, {
        connectionId: old.connectionId,
        revision: 3,
      }),
    ).toBe(false);
    expect(
      await service.resolveForWebhook(automation, randomUUID()),
    ).toBeUndefined();
    await expect(
      uow.withActor(automation, (scope) =>
        campaignMessagingAccount(scope, "campaign-a", "whap-fallback"),
      ),
    ).rejects.toMatchObject({
      code: "WHATSAPP_CLOUD_RETIRED",
      providerAttempted: false,
    });
    // A callback that resolved before retirement is still ignored atomically at enqueue.
    const message = {
      accountId: old.accountId,
      providerMessageId: "wamid.after-retirement",
      sender: "919900000000",
      text: "fixture",
      occurredAt: new Date().toISOString(),
      payloadHash: "a".repeat(64),
    };
    await inbox.enqueue(automation, [message], true);
    const recorded = await admin.query(
      "SELECT state FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND account_id=$2",
      [tenant, old.accountId],
    );
    expect(recorded.rows).toEqual([{ state: "IGNORED" }]);
    const receipts = await admin.query(
      "SELECT account_id,status FROM loan.whatsapp_cloud_receipts WHERE workspace_id=$1",
      [tenant],
    );
    expect(receipts.rows).toEqual([
      { account_id: old.accountId, status: "read" },
    ]);
    await service.validate(owner, { revision: 3 });
    await service.markWebhookVerified(automation, {
      connectionId: fresh.connectionId,
      revision: 3,
    });
    await expect(
      service.activate(owner, { revision: 3, campaignIds: ["campaign-a"] }),
    ).rejects.toMatchObject({ code: "CAMPAIGN_NOT_ELIGIBLE" });
    expect(
      await service.activate(owner, {
        revision: 3,
        campaignIds: ["campaign-b"],
      }),
    ).toMatchObject({ enabled: true, campaignIds: ["campaign-b"] });
    expect(
      await service.resolveForWebhook(automation, old.connectionId),
    ).toMatchObject({ enabled: false, accountId: old.accountId });
    const audits = await admin.query(
      "SELECT details FROM loan.staff_audit WHERE workspace_id=$1 AND action='WHATSAPP_CLOUD_REPLACED'",
      [tenant],
    );
    expect(audits.rows).toHaveLength(1);
    expect(JSON.stringify(audits.rows)).not.toContain(replacement.accessToken);
  });
  it("fences replacement by Owner, predecessor identity, revision and explicit credentials", async () => {
    const old = await ready();
    const replacement = {
      ...candidate,
      revision: 1,
      connectionId: old.connectionId,
      phoneNumberId: "987654321",
    };
    await expect(service.replace(manager, replacement)).rejects.toMatchObject({
      code: "WHATSAPP_CLOUD_FORBIDDEN",
    });
    await expect(
      service.replace(owner, { ...replacement, connectionId: randomUUID() }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(
      service.replace(owner, { ...replacement, revision: 0 }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(
      service.replace(owner, {
        ...replacement,
        phoneNumberId: candidate.phoneNumberId,
      }),
    ).rejects.toMatchObject({ code: "CONNECTION_IDENTITY_UNCHANGED" });
    await expect(
      service.replace(owner, { ...replacement, accessToken: "" }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_INVALID" });
    await expect(
      service.replace(owner, {
        revision: replacement.revision,
        connectionId: replacement.connectionId,
        phoneNumberId: replacement.phoneNumberId,
        wabaId: replacement.wabaId,
        accessToken: replacement.accessToken,
        appId: "999999999",
      }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_INVALID" });
    const outcomes = await Promise.allSettled([
      service.replace(owner, replacement),
      service.replace(owner, replacement),
    ]);
    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const archives = await admin.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM loan.whatsapp_cloud_retired_connections WHERE workspace_id=$1",
      [tenant],
    );
    expect(archives.rows[0]!.count).toBe(1);
  });
  it("recognizes completed legacy probe markers after activation increments the revision", async () => {
    await createCampaign();
    const old = await ready();
    await service.sendTest(owner, {
      revision: 1,
      recipient: "919900000000",
      templateName: "hello_world",
      language: "en_US",
    });
    await service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] });
    await admin.query(
      "UPDATE loan.whatsapp_cloud_settings SET validation_id=$2, test_message_id=$3, validation_started_at=tested_at-interval '1 second', test_message_started_at=test_message_started_at-interval '1 second' WHERE workspace_id=$1",
      [tenant, randomUUID(), randomUUID()],
    );
    expect(
      await service.replace(owner, {
        ...candidate,
        revision: 2,
        connectionId: old.connectionId,
        phoneNumberId: "987654321",
      }),
    ).toMatchObject({ revision: 3, enabled: false });
  });
  it("refuses replacement while inbound work, ambiguous sending or a provider probe is pending", async () => {
    await createCampaign();
    const old = await ready();
    const replacement = {
      ...candidate,
      revision: 1,
      connectionId: old.connectionId,
      phoneNumberId: "987654321",
    };
    const inbox = new PostgresLoanCloudInbox(uow);
    await inbox.enqueue(automation, [
      {
        accountId: old.accountId,
        providerMessageId: "wamid.pending",
        sender: "919900000000",
        text: "fixture",
        occurredAt: new Date().toISOString(),
        payloadHash: "a".repeat(64),
      },
    ]);
    await expect(service.replace(owner, replacement)).rejects.toMatchObject({
      code: "CONNECTION_HAS_PENDING_WORK",
    });
    expect((await service.get(owner)).connectionId).toBe(old.connectionId);
    await admin.query(
      "UPDATE loan.whatsapp_cloud_inbox SET state='DONE' WHERE workspace_id=$1",
      [tenant],
    );
    await admin.query(
      "INSERT INTO loan.outbound_commands(workspace_id,command_id,kind,contact_id,campaign_id,lead_id,binding_version,request_json,account_id,recipient,reply_text,outbound_message_id,status,processing_token,principal_id) VALUES($1,$2,'ADVISOR','campaign-a-contact','campaign-a','fixture-lead',1,'{}',$3,'919900000000','fixture','fixture-outbound','UNKNOWN',$4,$5)",
      [tenant, randomUUID(), old.accountId, randomUUID(), owner.principalId],
    );
    await expect(service.replace(owner, replacement)).rejects.toMatchObject({
      code: "CONNECTION_HAS_PENDING_WORK",
    });
    await admin.query(
      "UPDATE loan.outbound_commands SET status='CANCELLED' WHERE workspace_id=$1",
      [tenant],
    );
    let finish!: (value: LoanWhatsappCloudProbeResult) => void;
    provider.sendTest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const probe = service.sendTest(owner, {
      revision: 1,
      recipient: "919900000000",
      templateName: "hello_world",
      language: "en_US",
    });
    await vi.waitFor(() => expect(provider.sendTest).toHaveBeenCalled());
    await admin.query(
      "UPDATE loan.whatsapp_cloud_settings SET test_message_started_at=clock_timestamp()-interval '2 minutes' WHERE workspace_id=$1",
      [tenant],
    );
    await expect(service.replace(owner, replacement)).rejects.toMatchObject({
      code: "CONNECTION_HAS_PENDING_WORK",
    });
    await expect(
      service.sendTest(owner, {
        revision: 1,
        recipient: "919900000000",
        templateName: "hello_world",
        language: "en_US",
      }),
    ).rejects.toMatchObject({ code: "CONNECTION_HAS_PENDING_WORK" });
    await expect(
      service.save(owner, { ...candidate, revision: 1 }),
    ).rejects.toMatchObject({ code: "CONNECTION_HAS_PENDING_WORK" });
    expect(provider.sendTest).toHaveBeenCalledTimes(1);
    finish({ success: true, errorCode: null });
    await probe;
    expect(await service.replace(owner, replacement)).toMatchObject({
      revision: 2,
      enabled: false,
    });
  });
  it("admits queued campaign messages after extending a live connection but fences them after reactivation", async () => {
    const campaign = await createCampaign();
    await createCampaign("campaign-b");
    const runtime = await ready();
    await service.activate(owner, { revision: 1, campaignIds: [campaign.id] });
    // Distinct provider seconds make this independent of clock/scheduler timing.
    const started = new Date(Date.now() - 60_000).toISOString();
    const occurredAt = new Date(Date.now() - 30_000).toISOString();
    await admin.query(
      "UPDATE loan.whatsapp_cloud_settings SET enabled_at=$2 WHERE workspace_id=$1",
      [tenant, started],
    );
    await admin.query(
      'UPDATE loan.contacts SET payload=payload || \'{"consent":"Opted in"}\'::jsonb WHERE workspace_id=$1 AND id=$2',
      [tenant, campaign.contactId],
    );
    await admin.query(
      "UPDATE loan.agents SET payload=payload || '{\"active\":true}'::jsonb WHERE workspace_id=$1",
      [tenant],
    );
    await admin.query(
      "INSERT INTO loan.applications(workspace_id,id,position,payload) VALUES($1,'lead-a',0,$2)",
      [
        tenant,
        JSON.stringify({
          id: "lead-a",
          contactId: campaign.contactId,
          product: "Home loan",
          stage: "New lead",
          amount: 1000000,
        }),
      ],
    );
    await admin.query(
      "UPDATE loan.campaigns SET payload=payload || $3::jsonb WHERE workspace_id=$1 AND id=$2",
      [
        tenant,
        campaign.id,
        JSON.stringify({
          status: "Active",
          leads: [{ contactId: campaign.contactId, applicationId: "lead-a" }],
        }),
      ],
    );
    const whatsapp = new PostgresLoanWhatsappService(
      uow,
      async (scope, message, campaignId) => {
        assertCloudAdmissionEnabled(
          await service.resolveForRuntime(automation),
          message.occurredAt,
        );
        if (
          !campaignId ||
          (await campaignMessagingAccount(scope, campaignId)) !==
            message.accountId
        )
          throw cloudRoutingFailure("WHATSAPP_CONNECTION_MISMATCH");
      },
    );
    await whatsapp.activate(automation, {
      activationId: randomUUID(),
      contactId: campaign.contactId,
      campaignId: campaign.id,
      leadId: "lead-a",
      expectedBindingVersion: "0",
    });
    const consume = vi.fn().mockResolvedValue({ disposition: "READY" });
    const handler = new LoanWhatsappIncomingHandler(
      whatsapp,
      { build: consume },
      async () => automation,
    );
    const inbox = new PostgresLoanCloudInbox(uow);
    const fields = {
      accountId: runtime.accountId,
      providerMessageId: "wamid.before-extension",
      sender: "919900000000",
      text: "Please continue my application",
      occurredAt,
    };
    const first = {
      ...fields,
      payloadHash: createHash("sha256")
        .update(JSON.stringify(fields))
        .digest("hex"),
    };
    await inbox.enqueue(automation, [first]);
    const extended = await service.activate(owner, {
      revision: 2,
      campaignIds: [campaign.id, "campaign-b"],
    });
    expect(Date.parse(extended.enabledAt!)).toBe(Date.parse(started));
    await inbox.tick(automation, handler);
    expect(consume).toHaveBeenCalledOnce();
    expect(
      (
        await admin.query(
          "SELECT state FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$2",
          [tenant, first.providerMessageId],
        )
      ).rows,
    ).toEqual([{ state: "DONE" }]);
    expect(
      (
        await admin.query(
          "SELECT status,campaign_id FROM loan.whatsapp_admissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ status: "COMPLETED", campaign_id: campaign.id }]);

    const nextFields = {
      ...fields,
      providerMessageId: "wamid.before-reactivation",
    };
    const second = {
      ...nextFields,
      payloadHash: createHash("sha256")
        .update(JSON.stringify(nextFields))
        .digest("hex"),
    };
    await inbox.enqueue(automation, [second]);
    await service.deactivate(owner, { revision: 3 });
    const reactivated = await service.activate(owner, {
      revision: 4,
      campaignIds: [campaign.id, "campaign-b"],
    });
    expect(Date.parse(reactivated.enabledAt!)).toBeGreaterThan(
      Date.parse(occurredAt),
    );
    await inbox.tick(automation, handler);
    expect(consume).toHaveBeenCalledOnce();
    expect(
      (
        await admin.query(
          "SELECT state,last_error_code FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1 AND provider_message_id=$2",
          [tenant, second.providerMessageId],
        )
      ).rows,
    ).toEqual([
      { state: "IGNORED", last_error_code: "WHATSAPP_CLOUD_DISABLED" },
    ]);
    expect(
      (
        await admin.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM loan.whatsapp_admissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.count,
    ).toBe(1);
  });
  it("rejects simulator messages on shared contacts and pending campaign jobs", async () => {
    const dirty = await createCampaign("old-campaign");
    await createCampaign("fresh-name", dirty.contactId);
    await createCampaign("job-campaign");
    await createCampaign("clean-campaign");
    await admin.query(
      "INSERT INTO loan.messages(workspace_id,id,position,payload,occurred_at) VALUES($1,'old-message',0,$2,clock_timestamp())",
      [
        tenant,
        JSON.stringify({
          id: "old-message",
          contactId: dirty.contactId,
          direction: "inbound",
          text: "Simulator message",
          at: new Date().toISOString(),
        }),
      ],
    );
    await admin.query(
      "INSERT INTO infra.jobs(workspace_id,queue_name,job_type,payload) VALUES($1,'loan-test','loan-test',$2)",
      [tenant, JSON.stringify({ campaignId: "job-campaign" })],
    );
    await ready();
    expect(
      (await service.get(owner)).eligibleCampaigns.map((c) => c.id),
    ).toEqual(["clean-campaign"]);
    for (const campaign of ["old-campaign", "fresh-name", "job-campaign"])
      await expect(
        service.activate(owner, { revision: 1, campaignIds: [campaign] }),
      ).rejects.toMatchObject({ code: "CAMPAIGN_NOT_ELIGIBLE" });
  });
  it("blocks credential changes during validation and discards results invalidated by deactivation", async () => {
    await service.save(owner, candidate);
    let release!: (result: LoanWhatsappCloudProbeResult) => void,
      started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    provider.validate.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const old = service.validate(owner, { revision: 1 });
    await waiting;
    await expect(
      service.save(owner, {
        ...candidate,
        revision: 1,
        accessToken: "replacement-private-secret-9999",
      }),
    ).rejects.toMatchObject({ code: "CONNECTION_HAS_PENDING_WORK" });
    await service.deactivate(owner, { revision: 1 });
    release({ success: true, errorCode: null });
    expect(await old).toMatchObject({
      success: true,
      persisted: false,
      settings: {
        revision: 2,
        validationStatus: "UNTESTED",
        tokenLast4: "1234",
      },
    });
  });
  it("rate limits tests durably and never counts a test message as credential validation", async () => {
    await service.save(owner, candidate);
    const input = {
      revision: 1,
      recipient: "919999999999",
      templateName: "hello_world",
      language: "en_US",
    };
    expect(await service.sendTest(owner, input)).toMatchObject({
      success: true,
      providerMessageId: "wamid.test",
      settings: { validationStatus: "UNTESTED", enabled: false },
    });
    await expect(service.sendTest(owner, input)).rejects.toMatchObject({
      code: "TEST_RATE_LIMITED",
    });
    expect(provider.sendTest).toHaveBeenCalledTimes(1);
    provider.validate.mockRejectedValueOnce(new Error(candidate.accessToken));
    expect(await service.validate(owner, { revision: 1 })).toMatchObject({
      success: false,
      errorCode: "PROVIDER_UNAVAILABLE",
      settings: { validationStatus: "FAILED" },
    });
    await expect(
      service.validate(owner, { revision: 1 }),
    ).rejects.toMatchObject({ code: "TEST_RATE_LIMITED" });
  });
  it("imports only supported approved provider templates and increments workspace metadata revision", async () => {
    await createCampaign();
    await service.save(owner, candidate);
    const template = {
      id: "12345",
      name: "home_loan",
      language: "en_US",
      category: "MARKETING",
      body: "Hi {{name}}, ask about {{loan_type}}",
      parameters: ["name", "loan_type"],
    };
    provider.templates.mockResolvedValue([template]);
    const imported = await service.importTemplate(owner, {
      revision: 1,
      templateId: template.id,
    });
    expect(imported).toMatchObject({
      templateId: "meta_12345",
      settings: { revision: 1 },
    });
    expect(
      (
        await admin.query<{ payload: unknown }>(
          "SELECT payload FROM loan.templates WHERE workspace_id=$1 AND id='meta_12345'",
          [tenant],
        )
      ).rows[0]!.payload,
    ).toMatchObject({
      id: "meta_12345",
      name: "home_loan",
      language: "en_US",
      category: "Marketing",
      status: "Approved",
      body: template.body,
      meta: {
        id: template.id,
        wabaId: candidate.wabaId,
      },
    });
    expect(
      (
        await admin.query<{ revision: number }>(
          "SELECT revision::int FROM loan.workspaces WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.revision,
    ).toBe(2);
    provider.templates.mockResolvedValue([
      { ...template, body: "Updated {{name}}" },
    ]);
    await service.importTemplate(owner, {
      revision: 1,
      templateId: template.id,
    });
    expect(
      (
        await admin.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM loan.templates WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.count,
    ).toBe(2);
    expect(
      (
        await admin.query<{ template_id: string }>(
          "SELECT template_id FROM loan.campaigns WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.template_id,
    ).toBe("fixture");
    expect(
      (
        await admin.query<{ revision: number }>(
          "SELECT revision::int FROM loan.workspaces WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.revision,
    ).toBe(3);
  });
  it("rejects unavailable or unsupported templates and stale imports without mutating metadata", async () => {
    await service.save(owner, candidate);
    await expect(
      service.importTemplate(manager, { revision: 1, templateId: "12345" }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_FORBIDDEN" });
    await expect(
      service.importTemplate(owner, { revision: 0, templateId: "12345" }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(
      service.importTemplate(owner, { revision: 1, templateId: "12345" }),
    ).rejects.toMatchObject({ code: "TEMPLATE_UNSUPPORTED" });
    provider.templates.mockResolvedValue([
      {
        id: "12345",
        name: "authentication",
        language: "en_US",
        category: "AUTHENTICATION",
        body: "Code {{1}}",
        parameters: ["1"],
      },
    ]);
    await expect(
      service.importTemplate(owner, { revision: 1, templateId: "12345" }),
    ).rejects.toMatchObject({ code: "TEMPLATE_UNSUPPORTED" });
    expect(
      (
        await admin.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM loan.templates WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.count,
    ).toBe(0);
    expect(
      (
        await admin.query<{ revision: number }>(
          "SELECT revision::int FROM loan.workspaces WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.revision,
    ).toBe(1);
  });
  it("advances the workspace processing fence on configuration transitions but not probes", async () => {
    await createCampaign();
    const workspaceRevision = async () =>
      (
        await admin.query<{ revision: number }>(
          "SELECT revision::int FROM loan.workspaces WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.revision;
    expect(await workspaceRevision()).toBe(0);
    await ready();
    // ready saves, validates, and verifies the webhook; only the save changes processing state.
    expect(await workspaceRevision()).toBe(1);
    await service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] });
    expect(await workspaceRevision()).toBe(2);
    await service.deactivate(owner, { revision: 2 });
    expect(await workspaceRevision()).toBe(3);
    await service.save(owner, { ...candidate, revision: 3 });
    expect(await workspaceRevision()).toBe(4);
  });
  it("fails closed when the runtime or Graph version changes", async () => {
    await createCampaign();
    await ready();
    const noRuntime = new PostgresLoanWhatsappCloudService(
      uow,
      { ...config, runtimeAvailable: false },
      provider,
    );
    await expect(
      noRuntime.activate(owner, { revision: 1, campaignIds: ["campaign-a"] }),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await service.activate(owner, { revision: 1, campaignIds: ["campaign-a"] });
    const changed = new PostgresLoanWhatsappCloudService(
      uow,
      { ...config, graphVersion: "v24.0" },
      provider,
    );
    expect(await changed.get(owner)).toMatchObject({
      enabled: false,
      validationStatus: "UNTESTED",
    });
    expect((await changed.resolveForRuntime(automation))?.enabled).toBe(false);
    const disabled = new PostgresLoanWhatsappCloudService(
      uow,
      { ...config, allowLive: false },
      provider,
    );
    await expect(
      disabled.validate(owner, { revision: 2 }),
    ).rejects.toMatchObject({ code: "LIVE_DISABLED" });
    expect((await disabled.resolveForRuntime(automation))?.enabled).toBe(false);
  });
  async function savedDraft(overrides: Partial<LoanMessageTemplate> = {}) {
    const draft: LoanMessageTemplate = {
      id: "draft-template",
      name: "loan_update",
      language: "en_US",
      category: "Utility",
      status: "Draft",
      body: "Hello {{1}}",
      variableMappings: [
        {
          component: "BODY",
          parameter: "1",
          source: "contact.name",
          sample: "Sample Customer",
        },
      ],
      ...overrides,
    };
    await admin.query(
      "INSERT INTO loan.templates(workspace_id,id,position,payload) VALUES($1,$2,0,$3)",
      [tenant, draft.id, JSON.stringify(draft)],
    );
    return draft;
  }
  async function storedTemplate(id: string) {
    return (
      await admin.query<{ payload: LoanMessageTemplate }>(
        "SELECT payload FROM loan.templates WHERE workspace_id=$1 AND id=$2",
        [tenant, id],
      )
    ).rows[0]!.payload;
  }
  function canonicalTemplate(
    draft: LoanMessageTemplate,
    status: "Pending" | "Approved" | "Rejected" | "Paused" = "Pending",
  ) {
    return {
      id: "654321",
      name: draft.name,
      language: draft.language,
      category: draft.category.toUpperCase(),
      body: draft.body,
      parameters: ["1"],
      status,
      ...(draft.header ? { header: draft.header } : {}),
      ...(draft.footer ? { footer: draft.footer } : {}),
      ...(draft.buttons ? { buttons: draft.buttons } : {}),
    };
  }
  it("reserves one provider POST across concurrent submissions and reconciles timeout without another POST", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft();
    let release!: () => void, started!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const posted = new Promise<void>((resolve) => {
      started = resolve;
    });
    provider.submitTemplate.mockImplementationOnce(async () => {
      started();
      await pending;
      throw new Error("unknown private response");
    });
    const first = service
      .submitTemplate(owner, { templateId: draft.id })
      .catch((e: unknown) => e);
    await posted;
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_SUBMISSION_PENDING" });
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toMatchObject({ code: "TEMPLATE_SUBMISSION_PENDING" });
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_SUBMISSION_PENDING" });
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
    provider.catalog.mockResolvedValue([canonicalTemplate(draft, "Approved")]);
    expect(
      await service.submitTemplate(owner, { templateId: draft.id }),
    ).toEqual({ templateId: draft.id, updated: 1 });
    expect(await storedTemplate(draft.id)).toMatchObject({
      status: "Approved",
      variableMappings: draft.variableMappings,
      meta: { id: "654321", wabaId: candidate.wabaId },
    });
    expect(
      (
        await admin.query(
          "SELECT state FROM loan.whatsapp_template_submissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ state: "DONE" }]);
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
  });
  it("validates saved draft mappings and fresh Owner membership before any provider operation", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft({ variableMappings: [] });
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_VALIDATION_FAILED" });
    await expect(
      service.submitTemplate(manager, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_FORBIDDEN" });
    await expect(
      service.uploadTemplateSample(manager, {
        fileName: "sample.pdf",
        mimeType: "application/pdf",
        base64: "cGRm",
      }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_FORBIDDEN" });
    await expect(
      service.uploadTemplateSample(owner, {
        fileName: "../sample.pdf",
        mimeType: "application/pdf",
        base64: "cGRm",
      }),
    ).rejects.toMatchObject({ code: "TEMPLATE_VALIDATION_FAILED" });
    expect(provider.submitTemplate).not.toHaveBeenCalled();
    expect(provider.catalog).not.toHaveBeenCalled();
    expect(provider.uploadTemplateSample).not.toHaveBeenCalled();
  });
  it("refreshes all statuses, binds exact legacy IDs, and preserves local mappings and media", async () => {
    await service.save(owner, candidate);
    const runtime = (await service.resolveForRuntime(automation))!;
    const draft = await savedDraft({
      id: "meta_654321",
      status: "Approved",
      header: {
        format: "DOCUMENT",
        mediaUrl: "https://files.example.test/guide.pdf",
        filename: "guide.pdf",
      },
    });
    const other = {
      ...draft,
      id: "wrong-connection",
      meta: {
        id: "654321",
        wabaId: "111111",
        connectionId: runtime.connectionId,
        lastCheckedAt: new Date().toISOString(),
      },
    };
    await admin.query(
      "INSERT INTO loan.templates(workspace_id,id,position,payload) VALUES($1,$2,1,$3)",
      [tenant, other.id, JSON.stringify(other)],
    );
    provider.catalog.mockResolvedValue([
      {
        ...canonicalTemplate(draft, "Rejected"),
        header: { format: "DOCUMENT" },
        rejectionReason: "Review failed",
      },
    ]);
    expect(await service.refreshTemplates(owner, {})).toEqual({ updated: 1 });
    expect(await storedTemplate(draft.id)).toMatchObject({
      status: "Rejected",
      header: draft.header,
      variableMappings: draft.variableMappings,
      meta: {
        id: "654321",
        wabaId: candidate.wabaId,
        connectionId: runtime.connectionId,
        rejectionReason: "Review failed",
      },
    });
    expect(await storedTemplate(other.id)).toEqual(other);
    provider.catalog.mockResolvedValue([canonicalTemplate(draft, "Approved")]);
    await service.refreshTemplates(owner, { templateId: draft.id });
    expect((await storedTemplate(draft.id)).meta).not.toHaveProperty(
      "rejectionReason",
    );
    provider.catalog.mockResolvedValue([]);
    await service.refreshTemplates(owner, { templateId: draft.id });
    expect((await storedTemplate(draft.id)).status).toBe("Deleted");
  });
  it("fences connection replacement and concurrent template edits during canonical fetch", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft({ id: "meta_654321", status: "Approved" });
    provider.catalog.mockImplementationOnce(async () => {
      await admin.query(
        "UPDATE loan.templates SET payload=jsonb_set(payload,'{body}','\"Changed body\"'::jsonb) WHERE workspace_id=$1 AND id=$2",
        [tenant, draft.id],
      );
      return [canonicalTemplate(draft, "Paused")];
    });
    expect(await service.refreshTemplates(owner, {})).toEqual({ updated: 0 });
    expect((await storedTemplate(draft.id)).body).toBe("Changed body");
    provider.catalog.mockImplementationOnce(async () => {
      const settings = await service.get(owner);
      await service.replace(owner, {
        ...candidate,
        revision: settings.revision,
        connectionId: settings.connectionId!,
        phoneNumberId: "111111111",
        wabaId: "222222222",
        accessToken: "new-private-token-long-enough",
      });
      return [canonicalTemplate(draft, "Paused")];
    });
    await expect(service.refreshTemplates(owner, {})).rejects.toMatchObject({
      code: "TEMPLATE_CONFIGURATION_CHANGED",
    });
    expect((await storedTemplate(draft.id)).status).toBe("Approved");
  });
  it("durably deduplicates webhook updates and fetches canonical status with lease retries only when queued", async () => {
    await service.save(owner, candidate);
    const runtime = (await service.resolveForRuntime(automation))!;
    const draft = await savedDraft({ id: "meta_654321", status: "Approved" });
    const inbox = new PostgresLoanTemplateStatusInbox(uow);
    const callback = (
      actor: ActorContext,
      event: {
        connectionId: string;
        wabaId: string;
        providerTemplateId: string;
      },
    ) => service.syncTemplateStatus(actor, event);
    await inbox.tick(automation, callback);
    expect(provider.catalog).not.toHaveBeenCalled();
    const event = {
      connectionId: runtime.connectionId,
      wabaId: runtime.wabaId,
      providerTemplateId: "654321",
      event: "APPROVED",
      payloadHash: createHash("sha256").update("template-event").digest("hex"),
    };
    await inbox.enqueue(automation, [event, event]);
    expect(
      (
        await admin.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM loan.whatsapp_template_status_inbox WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.count,
    ).toBe(1);
    provider.catalog.mockRejectedValueOnce(
      new Error("private provider failure"),
    );
    await inbox.tick(automation, callback);
    expect(
      (
        await admin.query(
          "SELECT state,last_error_code FROM loan.whatsapp_template_status_inbox WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0],
    ).toEqual({ state: "PENDING", last_error_code: "PROVIDER_UNAVAILABLE" });
    await admin.query(
      "UPDATE loan.whatsapp_template_status_inbox SET available_at=clock_timestamp() WHERE workspace_id=$1",
      [tenant],
    );
    // Even an older APPROVED event loads Meta's current PAUSED state.
    provider.catalog.mockResolvedValue([canonicalTemplate(draft, "Paused")]);
    await Promise.all([
      inbox.tick(automation, callback),
      inbox.tick(automation, callback),
    ]);
    expect(provider.catalog).toHaveBeenCalledTimes(2);
    expect((await storedTemplate(draft.id)).status).toBe("Paused");
    expect(
      (
        await admin.query(
          "SELECT state,attempts FROM loan.whatsapp_template_status_inbox WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0],
    ).toEqual({ state: "DONE", attempts: 2 });
    await inbox.enqueue(automation, [
      {
        ...event,
        connectionId: randomUUID(),
        payloadHash: createHash("sha256").update("retired-event").digest("hex"),
      },
    ]);
    await inbox.tick(automation, callback);
    expect(provider.catalog).toHaveBeenCalledTimes(2);
  });
  it("allows corrected drafts to retry only after a definite provider creation rejection", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft();
    provider.submitTemplate.mockRejectedValueOnce({
      creationRejected: true,
      safeMessage: "Rejected",
      privateDetails: "do not expose",
    });
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_SUBMISSION_REJECTED" });
    expect(
      (
        await admin.query(
          "SELECT state FROM loan.whatsapp_template_submissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ state: "REJECTED" }]);
    const corrected = {
      ...draft,
      name: "corrected_loan_update",
      body: "Dear {{1}}, ask about your loan.",
    };
    await admin.query(
      "UPDATE loan.templates SET payload=$3::jsonb WHERE workspace_id=$1 AND id=$2",
      [tenant, draft.id, JSON.stringify(corrected)],
    );
    provider.submitTemplate.mockResolvedValueOnce(canonicalTemplate(corrected));
    expect(
      await service.submitTemplate(owner, { templateId: draft.id }),
    ).toEqual({ templateId: draft.id, updated: 1 });
    expect(provider.submitTemplate).toHaveBeenCalledTimes(2);
    expect(await storedTemplate(draft.id)).toMatchObject({
      name: corrected.name,
      body: corrected.body,
      status: "Pending",
    });
  });
  it("retries safe preflight failure but preserves unsupported linked provider IDs", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft();
    provider.catalog.mockRejectedValueOnce(new Error("preflight unavailable"));
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_SUBMISSION_PENDING" });
    expect(provider.submitTemplate).not.toHaveBeenCalled();
    expect(
      (
        await admin.query(
          "SELECT state FROM loan.whatsapp_template_submissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ state: "PREPARING" }]);
    provider.submitTemplate.mockResolvedValueOnce(
      canonicalTemplate(draft, "Approved"),
    );
    await service.submitTemplate(owner, { templateId: draft.id });
    const before = await storedTemplate(draft.id);
    provider.catalog.mockResolvedValue([
      {
        ...canonicalTemplate(draft),
        supported: false,
        body: "",
        parameters: [],
      },
    ]);
    expect(
      await service.refreshTemplates(owner, { templateId: draft.id }),
    ).toEqual({ templateId: draft.id, updated: 0 });
    expect(await storedTemplate(draft.id)).toEqual(before);
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
  });
  it("unlocks a preflight name conflict for correction without issuing a provider POST", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft();
    const conflict = {
      ...canonicalTemplate(draft, "Approved"),
      body: "Different existing message",
    };
    provider.catalog.mockResolvedValue([conflict]);
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_NAME_CONFLICT" });
    expect(provider.submitTemplate).not.toHaveBeenCalled();
    expect(
      (
        await admin.query(
          "SELECT state FROM loan.whatsapp_template_submissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ state: "REJECTED" }]);
    const corrected = { ...draft, name: "available_loan_update" };
    await admin.query(
      "UPDATE loan.templates SET payload=$3::jsonb WHERE workspace_id=$1 AND id=$2",
      [tenant, draft.id, JSON.stringify(corrected)],
    );
    provider.submitTemplate.mockResolvedValueOnce(canonicalTemplate(corrected));
    expect(
      await service.submitTemplate(owner, { templateId: draft.id }),
    ).toEqual({ templateId: draft.id, updated: 1 });
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
  });
  it("preserves a newer canonical webhook approval while the original Pending submission response completes", async () => {
    await service.save(owner, candidate);
    const runtime = (await service.resolveForRuntime(automation))!;
    const draft = await savedDraft();
    let reconciled: LoanMessageTemplate | undefined;
    provider.submitTemplate.mockImplementationOnce(async () => {
      const staleResponse = canonicalTemplate(draft, "Pending");
      provider.catalog.mockResolvedValue([
        canonicalTemplate(draft, "Approved"),
      ]);
      await service.syncTemplateStatus(automation, {
        connectionId: runtime.connectionId,
        wabaId: runtime.wabaId,
        providerTemplateId: staleResponse.id,
      });
      reconciled = await storedTemplate(draft.id);
      return staleResponse;
    });
    expect(
      await service.submitTemplate(owner, { templateId: draft.id }),
    ).toEqual({ templateId: draft.id, updated: 0 });
    expect(await storedTemplate(draft.id)).toEqual(reconciled);
    expect((await storedTemplate(draft.id)).status).toBe("Approved");
    expect(
      (
        await admin.query<{ revision: number }>(
          "SELECT revision::int AS revision FROM loan.workspaces WHERE workspace_id=$1",
          [tenant],
        )
      ).rows[0]!.revision,
    ).toBe(2);
    expect(
      (
        await admin.query(
          "SELECT state,provider_template_id FROM loan.whatsapp_template_submissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ state: "DONE", provider_template_id: "654321" }]);
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
  });
  it("rejects a conflicting canonical provider ID instead of overwriting its newer binding", async () => {
    await service.save(owner, candidate);
    const draft = await savedDraft();
    let reconciled: LoanMessageTemplate | undefined;
    provider.submitTemplate.mockImplementationOnce(async () => {
      const staleResponse = canonicalTemplate(draft, "Pending");
      provider.catalog.mockResolvedValue([
        { ...canonicalTemplate(draft, "Approved"), id: "999999" },
      ]);
      await service.refreshTemplates(owner, { templateId: draft.id });
      reconciled = await storedTemplate(draft.id);
      return staleResponse;
    });
    await expect(
      service.submitTemplate(owner, { templateId: draft.id }),
    ).rejects.toMatchObject({ code: "TEMPLATE_CONFIGURATION_CHANGED" });
    expect(await storedTemplate(draft.id)).toEqual(reconciled);
    expect((await storedTemplate(draft.id)).meta?.id).toBe("999999");
    expect(
      (
        await admin.query(
          "SELECT state,provider_template_id FROM loan.whatsapp_template_submissions WHERE workspace_id=$1",
          [tenant],
        )
      ).rows,
    ).toEqual([{ state: "DONE", provider_template_id: "999999" }]);
    expect(provider.submitTemplate).toHaveBeenCalledTimes(1);
  });
});
