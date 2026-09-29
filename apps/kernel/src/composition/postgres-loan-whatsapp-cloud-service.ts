import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  LoanWhatsappCloudActivation,
  LoanWhatsappCloudCandidate,
  LoanWhatsappCloudErrorCode,
  LoanWhatsappCloudProvider,
  LoanWhatsappCloudProbeResult,
  LoanWhatsappCloudRevision,
  LoanWhatsappCloudReplacement,
  LoanWhatsappCloudRuntime,
  LoanWhatsappCloudService,
  LoanWhatsappCloudSettings,
  LoanWhatsappCloudTestMessage,
  LoanWhatsappCloudTestResult,
} from "../loan-whatsapp-cloud/contracts.js";
import {
  LOAN_WHATSAPP_CLOUD_WEBHOOK_PATH,
  validCloudSecret,
  validMetaId,
  type LoanWhatsappCloudConfig,
} from "../loan-whatsapp-cloud/config.js";
import {
  cloudConfigurationFingerprint,
  decryptCloudSecrets,
  encryptCloudSecrets,
} from "../loan-whatsapp-cloud/crypto.js";
interface SettingsRow {
  connection_id: string;
  revision: number;
  phone_number_id: string;
  waba_id: string;
  app_id: string;
  encrypted_credentials: string;
  token_last4: string;
  enabled: boolean;
  enabled_at: string | null;
  campaign_ids: string[];
  tested_at: string | null;
  tested_fingerprint: string | null;
  validation_success: boolean | null;
  validation_error_code: LoanWhatsappCloudErrorCode | null;
  webhook_verified_at: string | null;
  validation_id: string | null;
  test_message_id: string | null;
  updated_at: string;
  updated_by_principal_id: string;
  display_name: string | null;
}
export class PostgresLoanWhatsappCloudService implements LoanWhatsappCloudService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly config: LoanWhatsappCloudConfig,
    private readonly provider: LoanWhatsappCloudProvider,
  ) {}
  async get(actor: ActorContext): Promise<LoanWhatsappCloudSettings> {
    requireOwner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      return this.sanitize(scope, await read(scope));
    });
  }
  async save(
    actor: ActorContext,
    candidate: LoanWhatsappCloudCandidate,
  ): Promise<LoanWhatsappCloudSettings> {
    requireOwner(actor);
    validateCandidate(candidate);
    const key = this.requireStorage();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      const row = await read(scope);
      checkRevision(row, candidate.revision);
      await assertNoPendingProbe(scope);
      if (
        row?.campaign_ids.length &&
        (row.phone_number_id !== candidate.phoneNumberId ||
          row.waba_id !== candidate.wabaId ||
          row.app_id !== candidate.appId)
      )
        throw failure(
          "CONNECTION_IDENTITY_LOCKED",
          "CONFLICT",
          "This connection has assigned campaigns. Its phone, business and app IDs cannot be changed.",
        );
      const previous = row ? this.credentials(scope, row) : undefined;
      const accessToken = candidate.accessToken ?? previous?.accessToken;
      const appSecret = candidate.appSecret ?? previous?.appSecret;
      if (!accessToken || !appSecret)
        throw failure(
          "WHATSAPP_CLOUD_INVALID",
          "VALIDATION",
          "Save an access token and app secret for the first connection.",
        );
      const connectionId = row?.connection_id ?? randomUUID();
      const encrypted = encryptCloudSecrets(
        key,
        scope.workspaceId,
        connectionId,
        {
          accessToken,
          appSecret,
          verifyToken: randomBytes(32).toString("base64url"),
        },
      );
      await sql`INSERT INTO loan.whatsapp_cloud_settings(workspace_id,connection_id,revision,phone_number_id,waba_id,app_id,encrypted_credentials,token_last4,updated_by_principal_id)
        VALUES(${scope.workspaceId}::uuid,${connectionId}::uuid,${candidate.revision + 1},${candidate.phoneNumberId},${candidate.wabaId},${candidate.appId},${encrypted},${accessToken.slice(-4)},${actor.principalId}::uuid)
        ON CONFLICT(workspace_id) DO UPDATE SET revision=excluded.revision,phone_number_id=excluded.phone_number_id,waba_id=excluded.waba_id,app_id=excluded.app_id,encrypted_credentials=excluded.encrypted_credentials,token_last4=excluded.token_last4,
        updated_at=clock_timestamp(),updated_by_principal_id=excluded.updated_by_principal_id,enabled=false,enabled_at=NULL,validation_id=NULL,tested_at=NULL,tested_fingerprint=NULL,validation_success=NULL,validation_error_code=NULL,webhook_verified_at=NULL,test_message_id=NULL`.execute(
        tenantDatabase(scope),
      );
      await advanceWorkspaceRevision(scope, actor);
      await audit(scope, actor, "WHATSAPP_CLOUD_UPDATED", {
        revision: candidate.revision + 1,
        tokenReplaced: !!candidate.accessToken,
        appSecretReplaced: !!candidate.appSecret,
      });
      return this.sanitize(scope, await read(scope));
    });
  }
  async replace(
    actor: ActorContext,
    candidate: LoanWhatsappCloudReplacement,
  ): Promise<LoanWhatsappCloudSettings> {
    requireOwner(actor);
    validateCandidate(candidate);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
        candidate.connectionId,
      ) ||
      !validCloudSecret(candidate.accessToken)
    )
      throw failure(
        "WHATSAPP_CLOUD_INVALID",
        "VALIDATION",
        "Use the current connection and enter a fresh access token.",
      );
    const key = this.requireStorage();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      const row = await read(scope);
      checkRevision(row, candidate.revision);
      if (!row || row.connection_id !== candidate.connectionId)
        throw failure(
          "REVISION_CONFLICT",
          "CONFLICT",
          "WhatsApp settings changed. Reload and try again.",
        );
      if (
        row.phone_number_id === candidate.phoneNumberId &&
        row.waba_id === candidate.wabaId &&
        row.app_id === candidate.appId
      )
        throw failure(
          "CONNECTION_IDENTITY_UNCHANGED",
          "CONFLICT",
          "Use Save credentials to update the same connection.",
        );
      if (row.app_id !== candidate.appId && !candidate.appSecret)
        throw failure(
          "WHATSAPP_CLOUD_INVALID",
          "VALIDATION",
          "Enter the app secret when changing the Meta app.",
        );
      await assertNoPendingWork(scope, row);
      const appSecret =
        candidate.appSecret ?? this.requireCredentials(scope, row).appSecret;
      const connectionId = randomUUID();
      const encrypted = encryptCloudSecrets(
        key,
        scope.workspaceId,
        connectionId,
        {
          accessToken: candidate.accessToken,
          appSecret,
          verifyToken: randomBytes(32).toString("base64url"),
        },
      );
      // Retain the old AAD-bound envelope and assignment identity for historical signed receipts.
      await sql`INSERT INTO loan.whatsapp_cloud_retired_connections(
        workspace_id,connection_id,revision,phone_number_id,waba_id,app_id,encrypted_credentials,token_last4,enabled,enabled_at,campaign_ids,
        updated_at,updated_by_principal_id,validation_id,validation_started_at,tested_at,tested_fingerprint,validation_success,validation_error_code,
        webhook_verified_at,test_message_id,test_message_started_at,retired_by_principal_id)
        SELECT workspace_id,connection_id,revision,phone_number_id,waba_id,app_id,encrypted_credentials,token_last4,false,NULL,campaign_ids,
        updated_at,updated_by_principal_id,validation_id,validation_started_at,tested_at,tested_fingerprint,validation_success,validation_error_code,
        webhook_verified_at,test_message_id,test_message_started_at,${actor.principalId}::uuid
        FROM loan.whatsapp_cloud_settings WHERE workspace_id=${scope.workspaceId}::uuid AND connection_id=${row.connection_id}::uuid AND revision=${candidate.revision}`.execute(
        tenantDatabase(scope),
      );
      await sql`UPDATE loan.whatsapp_cloud_settings SET connection_id=${connectionId}::uuid,revision=revision+1,
        phone_number_id=${candidate.phoneNumberId},waba_id=${candidate.wabaId},app_id=${candidate.appId},encrypted_credentials=${encrypted},token_last4=${candidate.accessToken.slice(-4)},
        enabled=false,enabled_at=NULL,campaign_ids=ARRAY[]::text[],validation_id=NULL,validation_started_at=NULL,tested_at=NULL,tested_fingerprint=NULL,
        validation_success=NULL,validation_error_code=NULL,webhook_verified_at=NULL,test_message_id=NULL,test_message_started_at=NULL,
        updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid AND connection_id=${row.connection_id}::uuid AND revision=${candidate.revision}`.execute(
        tenantDatabase(scope),
      );
      await advanceWorkspaceRevision(scope, actor);
      await audit(scope, actor, "WHATSAPP_CLOUD_REPLACED", {
        retiredConnectionId: row.connection_id,
        connectionId,
        revision: candidate.revision + 1,
        retiredCampaignIds: row.campaign_ids,
        appSecretReplaced: !!candidate.appSecret,
      });
      return this.sanitize(scope, await read(scope));
    });
  }
  validate(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision,
  ): Promise<LoanWhatsappCloudTestResult> {
    return this.runProbe(actor, input, "validate");
  }
  sendTest(
    actor: ActorContext,
    input: LoanWhatsappCloudTestMessage,
  ): Promise<LoanWhatsappCloudTestResult> {
    return this.runProbe(actor, input, "send");
  }
  private async runProbe(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision | LoanWhatsappCloudTestMessage,
    kind: "validate" | "send",
  ): Promise<LoanWhatsappCloudTestResult> {
    requireOwner(actor);
    validateRevision(input.revision);
    this.requireStorage();
    this.requireLive();
    if (
      kind === "send" &&
      (!("recipient" in input) ||
        !/^[1-9][0-9]{6,14}$/u.test(input.recipient) ||
        !/^[a-z0-9_]{1,512}$/u.test(input.templateName) ||
        !/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(input.language))
    )
      throw failure(
        "WHATSAPP_CLOUD_INVALID",
        "VALIDATION",
        "Use an international phone number, an approved template name and its language.",
      );
    const probeId = randomUUID();
    const credentials = await this.unitOfWork.withActor(
      actor,
      async (scope) => {
        await lock(scope);
        await fence(scope, actor, true);
        const row = await read(scope);
        checkRevision(row, input.revision);
        const value = this.requireCredentials(scope, row);
        await assertNoPendingProbe(scope);
        const started =
          kind === "validate"
            ? await sql`UPDATE loan.whatsapp_cloud_settings SET validation_id=${probeId}::uuid,validation_started_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND (validation_started_at IS NULL OR validation_started_at<=clock_timestamp()-interval '30 seconds') RETURNING workspace_id`.execute(
                tenantDatabase(scope),
              )
            : await sql`UPDATE loan.whatsapp_cloud_settings SET test_message_id=${probeId}::uuid,test_message_started_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND (test_message_started_at IS NULL OR test_message_started_at<=clock_timestamp()-interval '30 seconds') RETURNING workspace_id`.execute(
                tenantDatabase(scope),
              );
        if (!started.rows.length)
          throw failure(
            "TEST_RATE_LIMITED",
            "RATE_LIMIT",
            "Wait 30 seconds before trying this action again.",
          );
        return value;
      },
    );
    // Provider I/O runs after releasing database and IAM locks; completion uses both revision and probe identity.
    let result: LoanWhatsappCloudProbeResult;
    try {
      result = safeProbeResult(
        kind === "send" && "recipient" in input
          ? await this.provider.sendTest(credentials, {
              recipient: input.recipient,
              templateName: input.templateName,
              language: input.language,
            })
          : await this.provider.validate(credentials),
      );
    } catch {
      result = { success: false, errorCode: "PROVIDER_UNAVAILABLE" };
    }
    const checkedAt = new Date().toISOString();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      const row = await read(scope);
      const persisted =
        !!row &&
        row.revision === input.revision &&
        (kind === "validate" ? row.validation_id : row.test_message_id) ===
          probeId;
      if (persisted && kind === "validate") {
        const fingerprint = cloudConfigurationFingerprint(
          this.requireStorage(),
          scope.workspaceId,
          credentials.connectionId,
          credentials,
        );
        await sql`UPDATE loan.whatsapp_cloud_settings SET validation_id=NULL,tested_at=${checkedAt}::timestamptz,tested_fingerprint=${fingerprint},validation_success=${result.success},validation_error_code=${result.errorCode},enabled=enabled AND ${result.success},enabled_at=CASE WHEN ${result.success} THEN enabled_at ELSE NULL END WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        );
      }
      // A revision change can invalidate a result without making this completed
      // provider call pending forever. Clear only the exact call's marker.
      if (row?.connection_id === credentials.connectionId) {
        if (kind === "send")
          await sql`UPDATE loan.whatsapp_cloud_settings SET test_message_id=NULL WHERE workspace_id=${scope.workspaceId}::uuid AND test_message_id=${probeId}::uuid`.execute(
            tenantDatabase(scope),
          );
        else if (!persisted)
          await sql`UPDATE loan.whatsapp_cloud_settings SET validation_id=NULL WHERE workspace_id=${scope.workspaceId}::uuid AND validation_id=${probeId}::uuid`.execute(
            tenantDatabase(scope),
          );
      }
      await audit(
        scope,
        actor,
        kind === "validate"
          ? "WHATSAPP_CLOUD_VALIDATED"
          : "WHATSAPP_CLOUD_TEST_SENT",
        {
          revision: input.revision,
          success: result.success,
          errorCode: result.errorCode,
          persisted,
          probeId,
        },
      );
      return {
        ...result,
        checkedAt,
        persisted,
        settings: await this.sanitize(scope, await read(scope)),
      };
    });
  }
  async templates(actor: ActorContext) {
    requireOwner(actor);
    this.requireLive();
    const credentials = await this.unitOfWork.withActor(
      actor,
      async (scope) => {
        await fence(scope, actor, true);
        return this.requireCredentials(scope, await read(scope));
      },
    );
    if (!this.provider.templates) return { templates: [] };
    try {
      return { templates: await this.provider.templates(credentials) };
    } catch {
      throw failure(
        "PROVIDER_UNAVAILABLE",
        "DEPENDENCY",
        "Approved WhatsApp templates could not be loaded.",
      );
    }
  }
  async importTemplate(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision & { readonly templateId: string },
  ): Promise<{ templateId: string; settings: LoanWhatsappCloudSettings }> {
    requireOwner(actor);
    validateRevision(input.revision);
    this.requireLive();
    if (!/^[a-zA-Z0-9_-]{1,123}$/u.test(input.templateId))
      throw failure(
        "TEMPLATE_UNAVAILABLE",
        "VALIDATION",
        "Choose an approved Meta template.",
      );
    const snapshot = await this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      const row = await read(scope);
      checkRevision(row, input.revision);
      return this.requireCredentials(scope, row);
    });
    let templates;
    try {
      templates = await this.provider.templates?.(snapshot);
    } catch {
      throw failure(
        "PROVIDER_UNAVAILABLE",
        "DEPENDENCY",
        "Approved WhatsApp templates could not be loaded.",
      );
    }
    const template = templates?.find((value) => value.id === input.templateId);
    const names = template
      ? [...template.body.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/gu)].map(
          (match) => match[1]!,
        )
      : [];
    if (
      !template ||
      !/^[a-z0-9_]{1,512}$/u.test(template.name) ||
      !/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(template.language) ||
      !["MARKETING", "UTILITY"].includes(template.category.toUpperCase()) ||
      !template.body.trim() ||
      template.body.length > 20_000 ||
      template.parameters.some(
        (name) => !["name", "loan_type"].includes(name),
      ) ||
      names.some((name) => !["name", "loan_type"].includes(name))
    )
      throw failure(
        "TEMPLATE_UNSUPPORTED",
        "VALIDATION",
        "Choose an approved body template with no parameters or only name and loan_type parameters.",
      );
    const templateId = `meta_${template.id}`;
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      const row = await read(scope);
      checkRevision(row, input.revision);
      const current = this.requireCredentials(scope, row);
      if (
        cloudConfigurationFingerprint(
          this.requireStorage(),
          scope.workspaceId,
          current.connectionId,
          current,
        ) !==
        cloudConfigurationFingerprint(
          this.requireStorage(),
          scope.workspaceId,
          snapshot.connectionId,
          snapshot,
        )
      )
        throw failure(
          "REVISION_CONFLICT",
          "CONFLICT",
          "WhatsApp settings changed. Reload and try again.",
        );
      const payload = {
        id: templateId,
        name: template.name,
        language: template.language,
        category:
          template.category.toUpperCase() === "MARKETING"
            ? "Marketing"
            : "Utility",
        status: "Approved",
        body: template.body,
      };
      await sql`INSERT INTO loan.templates(workspace_id,id,position,payload) VALUES(${scope.workspaceId}::uuid,${templateId},(SELECT COALESCE(MAX(position),-1)+1 FROM loan.templates WHERE workspace_id=${scope.workspaceId}::uuid),${JSON.stringify(payload)}::jsonb) ON CONFLICT(workspace_id,id) DO UPDATE SET payload=excluded.payload`.execute(
        tenantDatabase(scope),
      );
      await advanceWorkspaceRevision(scope, actor);
      await audit(scope, actor, "WHATSAPP_CLOUD_TEMPLATE_IMPORTED", {
        revision: input.revision,
        templateId,
        providerTemplateId: template.id,
      });
      return { templateId, settings: await this.sanitize(scope, row) };
    });
  }
  async activate(
    actor: ActorContext,
    input: LoanWhatsappCloudActivation,
  ): Promise<LoanWhatsappCloudSettings> {
    requireOwner(actor);
    validateRevision(input.revision);
    this.requireStorage();
    this.requireLive();
    if (this.config.runtimeAvailable === false)
      throw failure(
        "RUNTIME_UNAVAILABLE",
        "DEPENDENCY",
        "Configure the server automation and document services before activating WhatsApp Cloud.",
      );
    if (!this.config.publicWebhookBaseUrl)
      throw failure(
        "WEBHOOK_UNAVAILABLE",
        "DEPENDENCY",
        "Configure the public webhook URL before activating WhatsApp Cloud.",
      );
    if (
      !Array.isArray(input.campaignIds) ||
      input.campaignIds.length === 0 ||
      input.campaignIds.length > 100 ||
      new Set(input.campaignIds).size !== input.campaignIds.length ||
      input.campaignIds.some(
        (id) => typeof id !== "string" || id.length < 1 || id.length > 128,
      )
    )
      throw failure(
        "WHATSAPP_CLOUD_INVALID",
        "VALIDATION",
        "Select one or more campaigns explicitly.",
      );
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      const row = await read(scope);
      checkRevision(row, input.revision);
      const value = this.requireCredentials(scope, row);
      if (
        !row ||
        !this.validated(scope, row, value) ||
        !row.webhook_verified_at
      )
        throw failure(
          "CONNECTION_NOT_READY",
          "CONFLICT",
          "Validate the saved credentials and verify the webhook before activation.",
        );
      if (row.campaign_ids.some((id) => !input.campaignIds.includes(id)))
        throw failure(
          "CAMPAIGN_ASSIGNMENT_LOCKED",
          "CONFLICT",
          "Previously assigned campaigns must remain assigned to this connection.",
        );
      const eligible = new Set(
        (await eligibleCampaigns(scope, row.campaign_ids)).map((c) => c.id),
      );
      if (input.campaignIds.some((id) => !eligible.has(id)))
        throw failure(
          "CAMPAIGN_NOT_ELIGIBLE",
          "CONFLICT",
          "Select existing campaigns with no simulator history, messages, admissions or pending jobs.",
        );
      // Extending a live connection must not invalidate messages already queued
      // for its existing campaigns. A true reactivation starts a new receive fence.
      await sql`UPDATE loan.whatsapp_cloud_settings SET revision=revision+1,enabled=true,enabled_at=CASE WHEN enabled THEN enabled_at ELSE clock_timestamp() END,campaign_ids=${input.campaignIds}::text[],updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        tenantDatabase(scope),
      );
      await advanceWorkspaceRevision(scope, actor);
      await audit(scope, actor, "WHATSAPP_CLOUD_ACTIVATED", {
        revision: input.revision + 1,
        campaignIds: input.campaignIds,
      });
      return this.sanitize(scope, await read(scope));
    });
  }
  async deactivate(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision,
  ): Promise<LoanWhatsappCloudSettings> {
    requireOwner(actor);
    validateRevision(input.revision);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      const row = await read(scope);
      checkRevision(row, input.revision);
      if (!row)
        throw failure(
          "NOT_CONFIGURED",
          "CONFLICT",
          "Save the connection first.",
        );
      await sql`UPDATE loan.whatsapp_cloud_settings SET revision=revision+1,enabled=false,enabled_at=NULL,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        tenantDatabase(scope),
      );
      await advanceWorkspaceRevision(scope, actor);
      await audit(scope, actor, "WHATSAPP_CLOUD_DEACTIVATED", {
        revision: input.revision + 1,
      });
      return this.sanitize(scope, await read(scope));
    });
  }
  async revealVerifyToken(
    actor: ActorContext,
  ): Promise<{ verifyToken: string; revision: number }> {
    requireOwner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      const value = this.requireCredentials(scope, await read(scope));
      await audit(scope, actor, "WHATSAPP_CLOUD_VERIFY_TOKEN_REVEALED", {
        revision: value.revision,
      });
      return { verifyToken: value.verifyToken, revision: value.revision };
    });
  }
  async resolveForRuntime(
    actor: ActorContext,
  ): Promise<LoanWhatsappCloudRuntime | undefined> {
    if (!actor.grantedPermissions.includes("loan:read")) throw denied();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, false);
      return this.credentials(scope, await read(scope));
    });
  }
  async resolveForWebhook(
    actor: ActorContext,
    connectionId: string,
  ): Promise<LoanWhatsappCloudRuntime | undefined> {
    if (!actor.grantedPermissions.includes("loan:read")) throw denied();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, false);
      const current = await read(scope);
      if (current?.connection_id === connectionId)
        return this.credentials(scope, current);
      const archived =
        await sql<SettingsRow>`SELECT s.*,NULL::text AS display_name,s.enabled_at::text FROM loan.whatsapp_cloud_retired_connections s WHERE workspace_id=${scope.workspaceId}::uuid AND connection_id::text=${connectionId}`.execute(
          tenantDatabase(scope),
        );
      return this.credentials(scope, archived.rows[0] ?? null);
    });
  }
  async markWebhookVerified(
    actor: ActorContext,
    input: { connectionId: string; revision: number },
  ): Promise<boolean> {
    if (!actor.grantedPermissions.includes("loan:read")) throw denied();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, false);
      const result =
        await sql`UPDATE loan.whatsapp_cloud_settings SET webhook_verified_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND connection_id::text=${input.connectionId} AND revision=${input.revision} RETURNING connection_id`.execute(
          tenantDatabase(scope),
        );
      if (result.rows.length > 0) return true;
      // A retired callback may still be verified to preserve its historical delivery receipts.
      // The archive is immutable and can never become enabled again.
      const retired =
        await sql`SELECT 1 FROM loan.whatsapp_cloud_retired_connections WHERE workspace_id=${scope.workspaceId}::uuid AND connection_id::text=${input.connectionId} AND revision=${input.revision}`.execute(
          tenantDatabase(scope),
        );
      return retired.rows.length > 0;
    });
  }
  private requireStorage(): Buffer {
    if (!this.config.encryptionKey)
      throw failure(
        "STORAGE_UNAVAILABLE",
        "DEPENDENCY",
        "Configure the server encryption key before storing or using WhatsApp credentials.",
      );
    return this.config.encryptionKey;
  }
  private requireLive(): void {
    if (!this.config.allowLive)
      throw failure(
        "LIVE_DISABLED",
        "DEPENDENCY",
        "Live WhatsApp Cloud requests are disabled on this server.",
      );
  }
  private requireCredentials(
    scope: TenantScope,
    row: SettingsRow | null,
  ): LoanWhatsappCloudRuntime {
    const value = this.credentials(scope, row);
    if (!value)
      throw failure(
        "NOT_CONFIGURED",
        "CONFLICT",
        "Save the WhatsApp connection first.",
      );
    return value;
  }
  private validated(
    scope: TenantScope,
    row: SettingsRow,
    value: LoanWhatsappCloudRuntime,
  ): boolean {
    return (
      row.validation_success === true &&
      row.tested_fingerprint ===
        cloudConfigurationFingerprint(
          this.requireStorage(),
          scope.workspaceId,
          row.connection_id,
          value,
        )
    );
  }
  private credentials(
    scope: TenantScope,
    row: SettingsRow | null,
  ): LoanWhatsappCloudRuntime | undefined {
    if (!row) return undefined;
    try {
      const secrets = decryptCloudSecrets(
        this.requireStorage(),
        scope.workspaceId,
        row.connection_id,
        row.encrypted_credentials,
      );
      if (
        !validCloudSecret(secrets.accessToken) ||
        !validCloudSecret(secrets.appSecret) ||
        !/^[A-Za-z0-9_-]{43}$/u.test(secrets.verifyToken)
      )
        throw new Error();
      const value: LoanWhatsappCloudRuntime = {
        ...secrets,
        phoneNumberId: row.phone_number_id,
        wabaId: row.waba_id,
        appId: row.app_id,
        graphVersion: this.config.graphVersion,
        connectionId: row.connection_id,
        accountId: `meta:${row.connection_id}`,
        revision: row.revision,
        enabled: row.enabled,
        enabledAt: row.enabled_at,
        campaignIds: row.campaign_ids,
      };
      return {
        ...value,
        enabled:
          value.enabled &&
          this.config.allowLive &&
          this.config.runtimeAvailable !== false &&
          !!row.webhook_verified_at &&
          this.validated(scope, row, value),
      };
    } catch {
      throw failure(
        "STORAGE_UNAVAILABLE",
        "DEPENDENCY",
        "The encrypted WhatsApp credentials are unavailable. Check the server encryption key.",
      );
    }
  }
  private async sanitize(
    scope: TenantScope,
    row: SettingsRow | null,
  ): Promise<LoanWhatsappCloudSettings> {
    // Read-only status remains available even after an encryption key is removed or rotated incorrectly.
    let value: LoanWhatsappCloudRuntime | undefined;
    let storageAvailable = !!this.config.encryptionKey;
    try {
      value = this.credentials(scope, row);
    } catch {
      storageAvailable = false;
    }
    const matched =
      !!row &&
      !!value &&
      row.tested_fingerprint ===
        cloudConfigurationFingerprint(
          this.requireStorage(),
          scope.workspaceId,
          row.connection_id,
          value,
        );
    return {
      revision: row?.revision ?? 0,
      storageAvailable,
      runtimeAvailable:
        this.config.allowLive && this.config.runtimeAvailable !== false,
      connectionId: row?.connection_id ?? null,
      accountId: row ? `meta:${row.connection_id}` : null,
      phoneNumberId: row?.phone_number_id ?? "",
      wabaId: row?.waba_id ?? "",
      appId: row?.app_id ?? "",
      tokenLast4: row?.token_last4 ?? null,
      hasAppSecret: !!row,
      graphVersion: this.config.graphVersion,
      webhookUrl:
        row && this.config.publicWebhookBaseUrl
          ? `${this.config.publicWebhookBaseUrl}${LOAN_WHATSAPP_CLOUD_WEBHOOK_PATH}/${row.connection_id}`
          : null,
      validationStatus: !row
        ? "NOT_CONFIGURED"
        : matched
          ? row.validation_success
            ? "CONNECTED"
            : "FAILED"
          : "UNTESTED",
      testedAt: matched ? row.tested_at : null,
      lastErrorCode: matched ? row.validation_error_code : null,
      webhookVerifiedAt: row?.webhook_verified_at ?? null,
      enabled: value?.enabled ?? false,
      enabledAt: value?.enabled ? (row?.enabled_at ?? null) : null,
      campaignIds: row?.campaign_ids ?? [],
      eligibleCampaigns: await eligibleCampaigns(
        scope,
        row?.campaign_ids ?? [],
      ),
      updatedAt: row?.updated_at ?? null,
      updatedBy: row
        ? {
            principalId: row.updated_by_principal_id,
            displayName: row.display_name ?? "Owner",
          }
        : null,
    };
  }
}
async function read(scope: TenantScope): Promise<SettingsRow | null> {
  const result =
    await sql<SettingsRow>`SELECT s.*,s.updated_at::text,s.tested_at::text,s.webhook_verified_at::text,s.enabled_at::text,COALESCE(b.display_name,p.display_name) AS display_name FROM loan.whatsapp_cloud_settings s LEFT JOIN iam.principals p ON p.principal_id=s.updated_by_principal_id LEFT JOIN loan.staff_bindings b ON b.workspace_id=s.workspace_id AND b.principal_id=s.updated_by_principal_id WHERE s.workspace_id=${scope.workspaceId}::uuid`.execute(
      tenantDatabase(scope),
    );
  return result.rows[0] ?? null;
}
async function lock(scope: TenantScope): Promise<void> {
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
    tenantDatabase(scope),
  );
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('loan-whatsapp-cloud:' || ${scope.workspaceId}::text,0))`.execute(
    tenantDatabase(scope),
  );
}
async function fence(
  scope: TenantScope,
  actor: ActorContext,
  owner: boolean,
): Promise<void> {
  const permission = owner ? "staff:owner" : "loan:read";
  const result = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY[${permission}]::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!result.rows[0]?.allowed) throw denied();
}
function requireOwner(actor: ActorContext): void {
  if (
    actor.principalType !== "HUMAN" ||
    actor.membershipRole !== "OWNER" ||
    !actor.grantedPermissions.includes("staff:owner") ||
    actor.authenticationMethod !== "OIDC"
  )
    throw denied();
}
function validateRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > 2147483646)
    throw failure(
      "WHATSAPP_CLOUD_INVALID",
      "VALIDATION",
      "Use the current connection revision.",
    );
}
function validateCandidate(candidate: LoanWhatsappCloudCandidate): void {
  validateRevision(candidate.revision);
  if (
    !validMetaId(candidate.phoneNumberId) ||
    !validMetaId(candidate.wabaId) ||
    !validMetaId(candidate.appId) ||
    (candidate.accessToken !== undefined &&
      !validCloudSecret(candidate.accessToken)) ||
    (candidate.appSecret !== undefined &&
      !validCloudSecret(candidate.appSecret))
  )
    throw failure(
      "WHATSAPP_CLOUD_INVALID",
      "VALIDATION",
      "Use numeric Meta IDs and valid credentials.",
    );
}
function checkRevision(row: SettingsRow | null, revision: number): void {
  if ((row?.revision ?? 0) !== revision)
    throw failure(
      "REVISION_CONFLICT",
      "CONFLICT",
      "WhatsApp settings changed. Reload and try again.",
    );
}
function denied() {
  return failure(
    "WHATSAPP_CLOUD_FORBIDDEN",
    "AUTHORIZATION",
    "Only the workspace Owner can manage WhatsApp Cloud settings.",
  );
}
function failure(
  code: string,
  category:
    "AUTHORIZATION" | "VALIDATION" | "CONFLICT" | "DEPENDENCY" | "RATE_LIMIT",
  safeMessage: string,
) {
  return applicationFailure({
    code,
    category,
    retryable: category === "RATE_LIMIT",
    safeMessage,
    ...(category === "RATE_LIMIT"
      ? { details: { retryAfterSeconds: 30 } }
      : {}),
  });
}
async function audit(
  scope: TenantScope,
  actor: ActorContext,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  await sql`INSERT INTO loan.staff_audit(workspace_id,id,actor_principal_id,action,details) VALUES(${scope.workspaceId}::uuid,${randomUUID()}::uuid,${actor.principalId}::uuid,${action},${JSON.stringify(details)}::jsonb)`.execute(
    tenantDatabase(scope),
  );
}
function safeProbeResult(
  result: LoanWhatsappCloudProbeResult,
): LoanWhatsappCloudProbeResult {
  const codes: readonly string[] = [
    "INVALID_CREDENTIALS",
    "PERMISSION_DENIED",
    "PHONE_UNAVAILABLE",
    "TEMPLATE_UNAVAILABLE",
    "RATE_LIMITED",
    "PROVIDER_UNAVAILABLE",
    "INVALID_RESPONSE",
    "TIMEOUT",
    "LIVE_DISABLED",
  ];
  return {
    success: result.success === true,
    errorCode: result.success
      ? null
      : result.errorCode && codes.includes(result.errorCode)
        ? result.errorCode
        : "PROVIDER_UNAVAILABLE",
    ...(result.providerMessageId &&
    /^[\w.:-]{1,512}$/u.test(result.providerMessageId)
      ? { providerMessageId: result.providerMessageId }
      : {}),
  };
}
/** New campaigns cannot inherit any transcript or queued work. Existing assignments stay bound when disabled. */
async function eligibleCampaigns(
  scope: TenantScope,
  assigned: readonly string[],
): Promise<{ id: string; name: string }[]> {
  const result = await sql<{
    id: string;
    name: string;
  }>`SELECT c.id,COALESCE(c.payload->>'name',c.id) AS name FROM loan.campaigns c
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_retired_connections r WHERE r.workspace_id=c.workspace_id AND c.id=ANY(r.campaign_ids)) AND (c.id=ANY(${assigned}::text[]) OR (
      NOT EXISTS(SELECT 1 FROM loan.outbound_launches x WHERE x.workspace_id=c.workspace_id AND x.campaign_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM loan.outbound_commands x WHERE x.workspace_id=c.workspace_id AND (x.campaign_id=c.id OR x.contact_id IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=c.workspace_id AND campaign_id=c.id)))
      AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_admissions x WHERE x.workspace_id=c.workspace_id AND (x.campaign_id=c.id OR x.contact_id IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=c.workspace_id AND campaign_id=c.id)))
      AND NOT EXISTS(SELECT 1 FROM loan.messages x WHERE x.workspace_id=c.workspace_id AND (x.payload->>'campaignId'=c.id OR x.contact_id IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=c.workspace_id AND campaign_id=c.id)))
      AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_binding_history x WHERE x.workspace_id=c.workspace_id AND (x.campaign_id=c.id OR x.contact_id IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=c.workspace_id AND campaign_id=c.id)))
      AND NOT EXISTS(SELECT 1 FROM loan.followup_sequences x WHERE x.workspace_id=c.workspace_id AND (x.campaign_id=c.id OR x.contact_id IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=c.workspace_id AND campaign_id=c.id)))
      AND NOT EXISTS(SELECT 1 FROM loan.document_extraction_jobs x WHERE x.workspace_id=c.workspace_id AND x.campaign_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM infra.jobs x WHERE x.workspace_id=c.workspace_id AND (x.payload->>'campaignId'=c.id OR x.payload->>'contactId' IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=c.workspace_id AND campaign_id=c.id)))
    )) ORDER BY c.position,c.id`.execute(tenantDatabase(scope));
  return result.rows;
}

/** Configuration transitions invalidate in-flight model/tool snapshots before they can send. */
async function advanceWorkspaceRevision(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  await sql`INSERT INTO loan.workspaces(workspace_id,revision,updated_by_principal_id) VALUES(${scope.workspaceId}::uuid,1,${actor.principalId}::uuid) ON CONFLICT(workspace_id) DO UPDATE SET revision=loan.workspaces.revision+1,updated_at=clock_timestamp(),updated_by_principal_id=excluded.updated_by_principal_id`.execute(
    tenantDatabase(scope),
  );
}

/** Checked while holding the same workspace fence as admission and provider send preparation. */
async function assertNoPendingWork(
  scope: TenantScope,
  row: SettingsRow,
): Promise<void> {
  await assertNoPendingProbe(scope);
  const account = `meta:${row.connection_id}`;
  const result = await sql<{ pending: boolean }>`SELECT (
    EXISTS(SELECT 1 FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${account} AND status IN ('SENDING','UNKNOWN'))
    OR EXISTS(SELECT 1 FROM loan.response_outbox WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${account} AND status IN ('SENDING','UNKNOWN'))
    OR EXISTS(SELECT 1 FROM loan.whatsapp_cloud_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${account} AND state IN ('PENDING','PROCESSING'))
    OR EXISTS(SELECT 1 FROM loan.whatsapp_admissions WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${account} AND status IN ('ADMITTED','PROCESSING'))
    OR EXISTS(SELECT 1 FROM loan.response_turns t JOIN loan.whatsapp_admissions a USING(workspace_id,admission_id) WHERE t.workspace_id=${scope.workspaceId}::uuid AND a.account_id=${account} AND t.status IN ('NEW','MODEL_READY','ACTIONS_DONE','UNKNOWN'))
    OR EXISTS(SELECT 1 FROM loan.followup_sequences WHERE workspace_id=${scope.workspaceId}::uuid AND campaign_id=ANY(${row.campaign_ids}::text[]) AND status IN ('ACTIVE','PAUSED','UNKNOWN'))
    OR EXISTS(SELECT 1 FROM loan.outbound_launch_jobs j JOIN loan.outbound_launches l USING(workspace_id,command_id) WHERE j.workspace_id=${scope.workspaceId}::uuid AND l.campaign_id=ANY(${row.campaign_ids}::text[]) AND j.state IN ('QUEUED','PROCESSING'))
    OR EXISTS(SELECT 1 FROM loan.document_extraction_jobs WHERE workspace_id=${scope.workspaceId}::uuid AND campaign_id=ANY(${row.campaign_ids}::text[]) AND status IN ('QUEUED','PROCESSING'))
    OR EXISTS(SELECT 1 FROM infra.jobs WHERE workspace_id=${scope.workspaceId}::uuid AND status IN ('QUEUED','RUNNING','FAILED') AND (payload->>'campaignId'=ANY(${row.campaign_ids}::text[]) OR payload->>'contactId' IN (SELECT contact_id FROM loan.campaign_leads WHERE workspace_id=${scope.workspaceId}::uuid AND campaign_id=ANY(${row.campaign_ids}::text[]))))
  ) AS pending`.execute(tenantDatabase(scope));
  if (result.rows[0]?.pending)
    throw failure(
      "CONNECTION_HAS_PENDING_WORK",
      "CONFLICT",
      "Finish or reconcile pending work on the current connection before replacing it.",
    );
}

/** Old releases retained completed probe IDs; durable completion evidence distinguishes them from unfinished calls. */
async function assertNoPendingProbe(scope: TenantScope): Promise<void> {
  const result = await sql<{
    pending: boolean;
  }>`SELECT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_settings s WHERE s.workspace_id=${scope.workspaceId}::uuid AND (
      (s.validation_id IS NOT NULL AND (s.tested_at IS NULL OR s.validation_started_at IS NULL OR s.tested_at<s.validation_started_at))
      OR (s.test_message_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM loan.staff_audit a WHERE a.workspace_id=s.workspace_id AND a.action='WHATSAPP_CLOUD_TEST_SENT' AND a.created_at>=s.test_message_started_at AND a.details->>'persisted'='true')))) AS pending`.execute(
    tenantDatabase(scope),
  );
  if (result.rows[0]?.pending)
    throw failure(
      "CONNECTION_HAS_PENDING_WORK",
      "CONFLICT",
      "Wait for the current validation or test request to complete before changing the connection.",
    );
}
