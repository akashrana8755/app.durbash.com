import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import { OPENAI_STATELESS_RESPONSES_MODELS } from "@durbash/llm";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  LoanAiProviderCandidate,
  LoanAiProviderErrorCode,
  LoanAiProviderService,
  LoanAiProviderSettings,
  LoanAiProviderTestResult,
  LoanAiRuntimeCredentials,
} from "../loan-ai-provider/contracts.js";
import {
  validApiKey,
  validModel,
  type LoanAiProviderConfig,
} from "../loan-ai-provider/config.js";
import {
  configurationFingerprint,
  decryptApiKey,
  encryptApiKey,
} from "../loan-ai-provider/crypto.js";
import {
  OpenAiProviderProbe,
  type LoanAiProviderProbe,
} from "../loan-ai-provider/probe.js";
interface SettingsRow {
  revision: number;
  encrypted_api_key: string | null;
  conversation_model: string;
  document_model: string;
  updated_at: string | null;
  updated_by_principal_id: string | null;
  display_name: string | null;
  tested_at: string | null;
  tested_fingerprint: string | null;
  test_error_code: LoanAiProviderErrorCode | null;
  test_success: boolean | null;
  test_id: string | null;
}
export class PostgresLoanAiProviderService implements LoanAiProviderService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly config: LoanAiProviderConfig,
    private readonly probe: LoanAiProviderProbe = new OpenAiProviderProbe(),
  ) {}
  async get(actor: ActorContext): Promise<LoanAiProviderSettings> {
    requireOwner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      return this.sanitize(scope, await read(scope));
    });
  }
  async save(
    actor: ActorContext,
    candidate: LoanAiProviderCandidate,
  ): Promise<LoanAiProviderSettings> {
    requireOwner(actor);
    validate(candidate);
    const wrappingKey = this.requireStorage();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      let row = await read(scope);
      checkRevision(row, candidate.revision);
      const encrypted = candidate.apiKey
        ? encryptApiKey(wrappingKey, scope.workspaceId, candidate.apiKey)
        : (row?.encrypted_api_key ?? null);
      await sql`INSERT INTO loan.ai_provider_settings(workspace_id,revision,encrypted_api_key,conversation_model,document_model,updated_at,updated_by_principal_id)
        VALUES(${scope.workspaceId}::uuid,${candidate.revision + 1},${encrypted},${candidate.conversationModel},${candidate.documentModel},clock_timestamp(),${actor.principalId}::uuid)
        ON CONFLICT(workspace_id) DO UPDATE SET revision=excluded.revision,encrypted_api_key=excluded.encrypted_api_key,conversation_model=excluded.conversation_model,document_model=excluded.document_model,updated_at=excluded.updated_at,updated_by_principal_id=excluded.updated_by_principal_id,tested_at=NULL,tested_fingerprint=NULL,test_error_code=NULL,test_success=NULL,test_id=NULL`.execute(
        tenantDatabase(scope),
      );
      await audit(scope, actor, "AI_PROVIDER_UPDATED", {
        revision: candidate.revision + 1,
        keyReplaced: !!candidate.apiKey,
        conversationModel: candidate.conversationModel,
        documentModel: candidate.documentModel,
      });
      row = await read(scope);
      return this.sanitize(scope, row);
    });
  }
  async test(
    actor: ActorContext,
    candidate: LoanAiProviderCandidate,
  ): Promise<LoanAiProviderTestResult> {
    requireOwner(actor);
    validate(candidate);
    const wrappingKey = this.requireStorage();
    if (!this.config.allowLive)
      throw failure(
        "LIVE_DISABLED",
        "DEPENDENCY",
        "Live OpenAI requests are disabled on this server.",
      );
    const testId = randomUUID();
    const credentials = await this.unitOfWork.withActor(
      actor,
      async (scope) => {
        await lock(scope);
        await fence(scope, actor, true);
        const row = await read(scope);
        checkRevision(row, candidate.revision);
        const effective = this.credentials(scope, row);
        const proposed = {
          apiKey: candidate.apiKey ?? effective?.apiKey ?? "",
          conversationModel: candidate.conversationModel,
          documentModel: candidate.documentModel,
        };
        await sql`INSERT INTO loan.ai_provider_settings(workspace_id,conversation_model,document_model) VALUES(${scope.workspaceId}::uuid,${this.config.fallbackConversationModel},${this.config.fallbackDocumentModel}) ON CONFLICT(workspace_id) DO NOTHING`.execute(
          tenantDatabase(scope),
        );
        const started =
          await sql`UPDATE loan.ai_provider_settings SET test_id=${testId}::uuid,test_started_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND (test_started_at IS NULL OR test_started_at<=clock_timestamp()-interval '30 seconds') RETURNING workspace_id`.execute(
            tenantDatabase(scope),
          );
        if (!started.rows.length)
          throw failure(
            "TEST_RATE_LIMITED",
            "RATE_LIMIT",
            "Wait 30 seconds before testing again.",
          );
        return proposed;
      },
    );
    // Never hold IAM/database locks while making provider requests.
    let result: { success: boolean; errorCode: LoanAiProviderErrorCode | null };
    try {
      result = credentials.apiKey
        ? await this.probe.test(credentials)
        : { success: false, errorCode: "NOT_CONFIGURED" };
    } catch {
      result = { success: false, errorCode: "PROVIDER_UNAVAILABLE" };
    }
    const checkedAt = new Date().toISOString();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await fence(scope, actor, true);
      let row = await read(scope);
      const current = this.credentials(scope, row);
      const testedFingerprint = configurationFingerprint(
        wrappingKey,
        scope.workspaceId,
        credentials,
      );
      const persisted =
        !!row &&
        row.test_id === testId &&
        row.revision === candidate.revision &&
        !!current &&
        configurationFingerprint(wrappingKey, scope.workspaceId, current) ===
          testedFingerprint;
      if (persisted)
        await sql`UPDATE loan.ai_provider_settings SET tested_at=${checkedAt}::timestamptz,tested_fingerprint=${testedFingerprint},test_error_code=${result.errorCode},test_success=${result.success} WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        );
      await audit(scope, actor, "AI_PROVIDER_TESTED", {
        revision: candidate.revision,
        success: result.success,
        errorCode: result.errorCode,
        persisted,
        conversationModel: candidate.conversationModel,
        documentModel: candidate.documentModel,
      });
      row = await read(scope);
      return {
        ...result,
        checkedAt,
        persisted,
        settings: this.sanitize(scope, row),
      };
    });
  }
  /** Trusted internal use only. Current permission checks fence credential reads as well. */
  async resolveForRuntime(
    actor: ActorContext,
  ): Promise<LoanAiRuntimeCredentials | undefined> {
    if (!actor.grantedPermissions.includes("loan:read")) throw denied();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, false);
      return this.credentials(scope, await read(scope));
    });
  }
  private requireStorage(): Buffer {
    if (!this.config.encryptionKey)
      throw failure(
        "STORAGE_UNAVAILABLE",
        "DEPENDENCY",
        "Configure the server encryption key before changing or testing AI provider settings.",
      );
    return this.config.encryptionKey;
  }
  private credentials(
    scope: TenantScope,
    row: SettingsRow | null,
  ): LoanAiRuntimeCredentials | undefined {
    let apiKey = this.config.fallbackApiKey;
    if (row?.encrypted_api_key) {
      try {
        apiKey = decryptApiKey(
          this.requireStorage(),
          scope.workspaceId,
          row.encrypted_api_key,
        );
        if (!validApiKey(apiKey)) throw new Error("Invalid key");
      } catch {
        throw failure(
          "STORAGE_UNAVAILABLE",
          "DEPENDENCY",
          "The encrypted AI provider credential is unavailable. Check the server encryption key.",
        );
      }
    }
    return apiKey
      ? {
          apiKey,
          conversationModel:
            row?.conversation_model ?? this.config.fallbackConversationModel,
          documentModel:
            row?.document_model ?? this.config.fallbackDocumentModel,
        }
      : undefined;
  }
  private sanitize(
    scope: TenantScope,
    row: SettingsRow | null,
  ): LoanAiProviderSettings {
    const value = this.credentials(scope, row);
    const matched =
      !!value &&
      !!this.config.encryptionKey &&
      row?.tested_fingerprint ===
        configurationFingerprint(
          this.config.encryptionKey,
          scope.workspaceId,
          value,
        );
    return {
      revision: row?.revision ?? 0,
      storageAvailable: !!this.config.encryptionKey,
      source: row?.encrypted_api_key
        ? "workspace"
        : value
          ? "environment"
          : "none",
      keyLast4: value?.apiKey.slice(-4) ?? null,
      conversationModel:
        row?.conversation_model ?? this.config.fallbackConversationModel,
      documentModel: row?.document_model ?? this.config.fallbackDocumentModel,
      allowedModels: OPENAI_STATELESS_RESPONSES_MODELS,
      connectionStatus: !value
        ? "NOT_CONFIGURED"
        : matched
          ? row?.test_success
            ? "CONNECTED"
            : "FAILED"
          : "UNTESTED",
      testedAt: matched ? (row?.tested_at ?? null) : null,
      lastErrorCode: matched ? (row?.test_error_code ?? null) : null,
      updatedAt: row?.updated_at ?? null,
      updatedBy: row?.updated_by_principal_id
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
    await sql<SettingsRow>`SELECT s.revision,s.encrypted_api_key,s.conversation_model,s.document_model,s.updated_at::text,s.updated_by_principal_id::text,COALESCE(b.display_name,p.display_name) AS display_name,s.tested_at::text,s.tested_fingerprint,s.test_error_code,s.test_success,s.test_id::text FROM loan.ai_provider_settings s LEFT JOIN iam.principals p ON p.principal_id=s.updated_by_principal_id LEFT JOIN loan.staff_bindings b ON b.workspace_id=s.workspace_id AND b.principal_id=s.updated_by_principal_id WHERE s.workspace_id=${scope.workspaceId}::uuid`.execute(
      tenantDatabase(scope),
    );
  return result.rows[0] ?? null;
}
async function lock(scope: TenantScope): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('loan-ai-provider:' || ${scope.workspaceId}::text,0))`.execute(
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
function validate(candidate: LoanAiProviderCandidate): void {
  if (
    !Number.isSafeInteger(candidate.revision) ||
    candidate.revision < 0 ||
    candidate.revision > 2147483646 ||
    !validModel(candidate.conversationModel) ||
    !validModel(candidate.documentModel) ||
    (candidate.apiKey !== undefined && !validApiKey(candidate.apiKey))
  )
    throw failure(
      "AI_PROVIDER_INVALID",
      "VALIDATION",
      "Use approved models and a valid API key.",
    );
}
function checkRevision(row: SettingsRow | null, revision: number): void {
  if ((row?.revision ?? 0) !== revision)
    throw failure(
      "REVISION_CONFLICT",
      "CONFLICT",
      "AI provider settings changed. Reload and try again.",
    );
}
function denied() {
  return failure(
    "AI_PROVIDER_FORBIDDEN",
    "AUTHORIZATION",
    "Only the workspace Owner can manage AI provider settings.",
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
