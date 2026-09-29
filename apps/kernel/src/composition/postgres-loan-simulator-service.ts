import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type { LoanMessage } from "@durbash/contracts";
import type {
  LoanPrivateFileStore,
  LoanMediaProvider,
} from "../loan-documents/contracts.js";
import { validateLoanAttachmentBytes } from "../loan-documents/private-file-store.js";
import { validateLibraryBytes } from "../loan-library/validation.js";
import type { LoanResponseSender } from "../loan-response/contracts.js";
import type { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import {
  boundedWhatsappText,
  canonicalWhatsappPhone,
  type VerifiedWhatsappMessage,
} from "../loan-whatsapp/webhook.js";
import { auditStaffAction } from "../loan-staff/access-policy.js";
import type {
  LoanSimulatorHttpService,
  SimulatorCommand,
  SimulatorMessageInput,
  SimulatorMessagesPage,
  SimulatorMessagesQuery,
  SimulatorState,
} from "../loan-simulator/contracts.js";

type InboxRow = {
  command_id: string;
  campaign_id: string;
  lead_id: string;
  contact_id: string;
  binding_version: string;
  request_hash: string;
  message: VerifiedWhatsappMessage;
  storage_key: string | null;
  state: SimulatorCommand["state"];
  attempts: number;
  error_code: string | null;
  result_reason: string | null;
};
type LeadRow = {
  lead_id: string;
  contact_id: string;
  campaign_id: string;
  registered_phone: string;
  phone: string;
  binding_version: string | null;
  active: boolean;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const account = (campaignId: string) => `simulator:${campaignId}`;
function failure(
  code: string,
  category:
    "AUTHORIZATION" | "VALIDATION" | "CONFLICT" | "NOT_FOUND" = "AUTHORIZATION",
) {
  return Object.assign(
    applicationFailure({
      code,
      category,
      retryable: false,
      safeMessage:
        code === "LOAN_SIMULATOR_BINDING_REQUIRED"
          ? "Launch this test campaign and activate its lead before sending a simulated message."
          : "This action is unavailable for the selected simulator lead or campaign.",
    }),
    { providerAttempted: false as const },
  );
}
function owner(actor: ActorContext): void {
  if (
    actor.principalType !== "HUMAN" ||
    actor.membershipRole !== "OWNER" ||
    !actor.grantedPermissions.includes("loan:write")
  )
    throw failure("LOAN_SIMULATOR_FORBIDDEN");
}
function phone(value: string): string {
  const digits = value.replace(/[^0-9]/gu, "");
  return canonicalWhatsappPhone(digits.length === 10 ? `91${digits}` : digits);
}
function command(row: InboxRow): SimulatorCommand {
  return {
    commandId: row.command_id,
    state: row.state,
    errorCode: row.error_code,
    resultReason: row.result_reason,
  };
}
async function lock(scope: TenantScope): Promise<void> {
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
    tenantDatabase(scope),
  );
}
async function currentOwner(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  owner(actor);
  const result = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},'HUMAN',ARRAY['loan:read','loan:write']::text[]) AND EXISTS(SELECT 1 FROM iam.workspace_memberships WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${actor.principalId}::uuid AND role='OWNER') AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!result.rows[0]?.allowed) throw failure("LOAN_SIMULATOR_FORBIDDEN");
}
async function noMeta(scope: TenantScope, campaignId: string): Promise<void> {
  const rows =
    await sql`SELECT 1 FROM loan.whatsapp_cloud_settings WHERE workspace_id=${scope.workspaceId}::uuid AND ${campaignId}=ANY(campaign_ids) UNION ALL SELECT 1 FROM loan.whatsapp_cloud_retired_connections WHERE workspace_id=${scope.workspaceId}::uuid AND ${campaignId}=ANY(campaign_ids)`.execute(
      tenantDatabase(scope),
    );
  if (rows.rows.length) throw failure("LOAN_SIMULATOR_META_CONFLICT");
}

/** Hosted Whap uses the normal loan pipeline, but never performs a provider network send. */
export class PostgresLoanSimulatorService implements LoanSimulatorHttpService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly files: LoanPrivateFileStore,
  ) {}

  async state(actor: ActorContext): Promise<SimulatorState> {
    owner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await currentOwner(scope, actor);
      const db = tenantDatabase(scope);
      const campaigns = await sql<{
        id: string;
        name: string;
        status: string;
        enabled: boolean;
        registered_lead_count: number;
      }>`SELECT c.id,c.payload->>'name' AS name,c.status,r.campaign_id IS NOT NULL AS enabled,(SELECT count(*)::integer FROM loan.simulator_leads l WHERE l.workspace_id=c.workspace_id AND l.campaign_id=c.id) AS registered_lead_count FROM loan.campaigns c LEFT JOIN loan.simulator_campaigns r ON r.workspace_id=c.workspace_id AND r.campaign_id=c.id WHERE c.workspace_id=${scope.workspaceId}::uuid AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_settings s WHERE s.workspace_id=c.workspace_id AND c.id=ANY(s.campaign_ids)) AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_retired_connections s WHERE s.workspace_id=c.workspace_id AND c.id=ANY(s.campaign_ids)) ORDER BY c.position LIMIT 1000`.execute(
        db,
      );
      const leads = await sql<{
        id: string;
        contact_id: string;
        name: string;
        phone: string;
        campaign_id: string;
        campaign_name: string;
        active: boolean;
      }>`SELECT a.id,c.id AS contact_id,c.payload->>'name' AS name,c.phone,r.campaign_id,p.payload->>'name' AS campaign_name,COALESCE(b.active AND b.lead_id=a.id AND b.campaign_id=r.campaign_id AND p.status='Active',false) AS active FROM loan.simulator_leads r JOIN loan.applications a ON a.workspace_id=r.workspace_id AND a.id=r.lead_id AND a.contact_id=r.contact_id JOIN loan.contacts c ON c.workspace_id=r.workspace_id AND c.id=r.contact_id JOIN loan.campaigns p ON p.workspace_id=r.workspace_id AND p.id=r.campaign_id JOIN loan.campaign_leads l ON l.workspace_id=r.workspace_id AND l.campaign_id=r.campaign_id AND l.application_id=r.lead_id AND l.contact_id=r.contact_id LEFT JOIN loan.whatsapp_bindings b ON b.workspace_id=r.workspace_id AND b.contact_id=r.contact_id WHERE r.workspace_id=${scope.workspaceId}::uuid AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_settings s WHERE s.workspace_id=r.workspace_id AND r.campaign_id=ANY(s.campaign_ids)) AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_retired_connections s WHERE s.workspace_id=r.workspace_id AND r.campaign_id=ANY(s.campaign_ids)) AND (regexp_replace(c.phone,'[^0-9]','','g')=r.registered_phone OR ('91'||regexp_replace(c.phone,'[^0-9]','','g')=r.registered_phone AND length(regexp_replace(c.phone,'[^0-9]','','g'))=10)) ORDER BY p.position,c.position LIMIT 2000`.execute(
        db,
      );
      return {
        enabled: true,
        campaigns: campaigns.rows.map((c) => ({
          id: c.id,
          name: c.name,
          status: c.status,
          enabled: c.enabled,
          registeredLeadCount: c.registered_lead_count,
        })),
        leads: leads.rows.map((l) => ({
          id: l.id,
          contactId: l.contact_id,
          name: l.name,
          phone: l.phone,
          campaignId: l.campaign_id,
          campaignName: l.campaign_name,
          active: l.active,
        })),
      };
    });
  }

  async enableCampaign(
    actor: ActorContext,
    campaignId: string,
  ): Promise<SimulatorState> {
    owner(actor);
    await this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await currentOwner(scope, actor);
      await noMeta(scope, campaignId);
      const db = tenantDatabase(scope);
      const campaign =
        await sql`SELECT id FROM loan.campaigns WHERE workspace_id=${scope.workspaceId}::uuid AND id=${campaignId}`.execute(
          db,
        );
      if (!campaign.rows.length)
        throw failure("LOAN_SIMULATOR_CAMPAIGN_UNKNOWN", "NOT_FOUND");
      const members = await sql<{
        lead_id: string;
        contact_id: string;
        phone: string;
      }>`SELECT l.application_id AS lead_id,l.contact_id,c.phone FROM loan.campaign_leads l JOIN loan.contacts c ON c.workspace_id=l.workspace_id AND c.id=l.contact_id WHERE l.workspace_id=${scope.workspaceId}::uuid AND l.campaign_id=${campaignId} AND l.application_id IS NOT NULL ORDER BY l.position LIMIT 1001`.execute(
        db,
      );
      if (!members.rows.length || members.rows.length > 1000)
        throw failure("LOAN_SIMULATOR_CAMPAIGN_MEMBERS_INVALID", "VALIDATION");
      await sql`INSERT INTO loan.simulator_campaigns(workspace_id,campaign_id,registered_by) VALUES(${scope.workspaceId}::uuid,${campaignId},${actor.principalId}::uuid) ON CONFLICT(workspace_id,campaign_id) DO UPDATE SET registered_at=clock_timestamp(),registered_by=excluded.registered_by`.execute(
        db,
      );
      for (const member of members.rows) {
        await sql`INSERT INTO loan.simulator_leads(workspace_id,campaign_id,lead_id,contact_id,registered_phone) VALUES(${scope.workspaceId}::uuid,${campaignId},${member.lead_id},${member.contact_id},${phone(member.phone)}) ON CONFLICT(workspace_id,campaign_id,lead_id) DO UPDATE SET contact_id=excluded.contact_id,registered_phone=excluded.registered_phone`.execute(
          db,
        );
      }
      await auditStaffAction(scope, actor, "simulator.campaign_registered", {
        campaignId,
        leadCount: members.rows.length,
        fictionalTestData: true,
      });
    });
    return this.state(actor);
  }

  async accountForCampaign(
    scope: TenantScope,
    campaignId: string,
  ): Promise<string | undefined> {
    const result =
      await sql`SELECT 1 FROM loan.simulator_campaigns WHERE workspace_id=${scope.workspaceId}::uuid AND campaign_id=${campaignId}`.execute(
        tenantDatabase(scope),
      );
    if (!result.rows.length) return undefined;
    await noMeta(scope, campaignId);
    return account(campaignId);
  }

  private async lead(
    scope: TenantScope,
    leadId: string,
    requireActive = false,
  ): Promise<LeadRow> {
    const rows =
      await sql<LeadRow>`SELECT r.*,c.phone,b.binding_version::text,COALESCE(b.active AND b.lead_id=r.lead_id AND b.campaign_id=r.campaign_id AND p.status='Active',false) AS active FROM loan.simulator_leads r JOIN loan.contacts c ON c.workspace_id=r.workspace_id AND c.id=r.contact_id JOIN loan.applications a ON a.workspace_id=r.workspace_id AND a.id=r.lead_id AND a.contact_id=r.contact_id JOIN loan.campaigns p ON p.workspace_id=r.workspace_id AND p.id=r.campaign_id JOIN loan.campaign_leads l ON l.workspace_id=r.workspace_id AND l.campaign_id=r.campaign_id AND l.application_id=r.lead_id AND l.contact_id=r.contact_id LEFT JOIN loan.whatsapp_bindings b ON b.workspace_id=r.workspace_id AND b.contact_id=r.contact_id WHERE r.workspace_id=${scope.workspaceId}::uuid AND r.lead_id=${leadId} LIMIT 2`.execute(
        tenantDatabase(scope),
      );
    const row = rows.rows[0];
    if (
      rows.rows.length !== 1 ||
      !row ||
      phone(row.phone) !== row.registered_phone
    )
      throw failure("LOAN_SIMULATOR_LEAD_NOT_REGISTERED");
    await noMeta(scope, row.campaign_id);
    if (requireActive && (!row.active || !row.binding_version))
      throw failure("LOAN_SIMULATOR_BINDING_REQUIRED", "CONFLICT");
    return row;
  }

  async enqueue(
    actor: ActorContext,
    input: SimulatorMessageInput,
  ): Promise<SimulatorCommand> {
    owner(actor);
    if (
      !uuid.test(input.commandId) ||
      !input.leadId ||
      input.leadId.length > 128 ||
      typeof input.text !== "string" ||
      input.text.length > 4096 ||
      input.text.includes("\u0000")
    )
      throw failure("LOAN_SIMULATOR_INPUT_INVALID", "VALIDATION");
    let bytes: Buffer | undefined;
    if (input.attachment) {
      const attachment = input.attachment;
      if (
        !attachment.fileName.trim() ||
        attachment.fileName.length > 180 ||
        /[\\/\p{Cc}]/u.test(attachment.fileName) ||
        attachment.dataBase64.length > 13981016
      )
        throw failure("LOAN_SIMULATOR_ATTACHMENT_INVALID", "VALIDATION");
      bytes = Buffer.from(attachment.dataBase64, "base64");
      if (bytes.toString("base64") !== attachment.dataBase64)
        throw failure("LOAN_SIMULATOR_ATTACHMENT_INVALID", "VALIDATION");
      try {
        validateLoanAttachmentBytes(bytes, attachment.mimeType);
      } catch {
        throw failure("LOAN_SIMULATOR_ATTACHMENT_INVALID", "VALIDATION");
      }
    }
    const text =
      input.text.trim() ||
      (input.attachment ? `[Document: ${input.attachment.fileName}]` : "");
    if (!text) throw failure("LOAN_SIMULATOR_INPUT_INVALID", "VALIDATION");
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          leadId: input.leadId,
          text,
          attachment: input.attachment
            ? {
                fileName: input.attachment.fileName,
                mimeType: input.attachment.mimeType,
                sha256: createHash("sha256").update(bytes!).digest("hex"),
              }
            : null,
        }),
      )
      .digest("hex");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope);
      await currentOwner(scope, actor);
      const db = tenantDatabase(scope);
      const previous =
        await sql<InboxRow>`SELECT * FROM loan.simulator_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid`.execute(
          db,
        );
      if (previous.rows[0]) {
        if (previous.rows[0].request_hash !== requestHash)
          throw failure("LOAN_SIMULATOR_COMMAND_CONFLICT", "CONFLICT");
        return command(previous.rows[0]);
      }
      const lead = await this.lead(scope, input.leadId, true);
      const pending =
        await sql`SELECT 1 FROM loan.simulator_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${lead.contact_id} AND state IN ('PENDING','PROCESSING') LIMIT 1`.execute(
          db,
        );
      if (pending.rows.length)
        throw failure("LOAN_SIMULATOR_REPLY_PENDING", "CONFLICT");
      const stored = bytes
        ? await this.files.put(scope.workspaceId, input.commandId, bytes)
        : undefined;
      const content = {
        accountId: account(lead.campaign_id),
        providerMessageId: `simulator:${input.commandId}`,
        sender: lead.registered_phone,
        text,
        occurredAt: new Date().toISOString(),
        ...(input.attachment
          ? {
              media: {
                id: input.commandId,
                mimeType: input.attachment.mimeType,
                fileName: input.attachment.fileName,
                sha256: stored!.sha256,
              },
            }
          : {}),
      };
      const message: VerifiedWhatsappMessage = {
        ...content,
        payloadHash: createHash("sha256")
          .update(JSON.stringify(content))
          .digest("hex"),
      };
      const result =
        await sql<InboxRow>`INSERT INTO loan.simulator_inbox(workspace_id,command_id,campaign_id,lead_id,contact_id,binding_version,request_hash,message,storage_key,storage_sha256,storage_byte_size,requested_by) VALUES(${scope.workspaceId}::uuid,${input.commandId}::uuid,${lead.campaign_id},${lead.lead_id},${lead.contact_id},${lead.binding_version}::bigint,${requestHash},${JSON.stringify(message)}::jsonb,${stored?.key ?? null},${stored?.sha256 ?? null},${stored?.byteSize ?? null},${actor.principalId}::uuid) RETURNING *`.execute(
          db,
        );
      await auditStaffAction(scope, actor, "simulator.message_queued", {
        commandId: input.commandId,
        leadId: lead.lead_id,
        campaignId: lead.campaign_id,
        hasAttachment: Boolean(input.attachment),
      });
      return command(result.rows[0]!);
    });
  }

  async command(
    actor: ActorContext,
    commandId: string,
  ): Promise<SimulatorCommand> {
    owner(actor);
    if (!uuid.test(commandId))
      throw failure("LOAN_SIMULATOR_INPUT_INVALID", "VALIDATION");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await currentOwner(scope, actor);
      const rows =
        await sql<InboxRow>`SELECT * FROM loan.simulator_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${commandId}::uuid`.execute(
          tenantDatabase(scope),
        );
      if (!rows.rows[0])
        throw failure("LOAN_SIMULATOR_COMMAND_UNKNOWN", "NOT_FOUND");
      return command(rows.rows[0]);
    });
  }

  /** Called under the normal admission workspace fence, including duplicate events. */
  async assertAdmission(
    scope: TenantScope,
    message: VerifiedWhatsappMessage,
    campaignId: string | undefined,
  ): Promise<void> {
    const commandId = message.providerMessageId.slice("simulator:".length);
    if (
      !message.providerMessageId.startsWith("simulator:") ||
      !uuid.test(commandId)
    )
      throw failure("LOAN_SIMULATOR_MESSAGE_UNKNOWN");
    const rows =
      await sql<InboxRow>`SELECT *,binding_version::text FROM loan.simulator_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${commandId}::uuid`.execute(
        tenantDatabase(scope),
      );
    const row = rows.rows[0];
    if (
      !row ||
      !isDeepStrictEqual(row.message, message) ||
      row.message.payloadHash !== message.payloadHash ||
      row.message.accountId !== message.accountId ||
      row.message.sender !== message.sender ||
      row.campaign_id !== campaignId
    )
      throw failure("LOAN_SIMULATOR_SCOPE_CHANGED");
    const lead = await this.lead(scope, row.lead_id, true);
    if (
      lead.campaign_id !== row.campaign_id ||
      lead.contact_id !== row.contact_id ||
      lead.binding_version !== row.binding_version ||
      lead.registered_phone !== message.sender
    )
      throw failure("LOAN_SIMULATOR_SCOPE_CHANGED");
  }

  async tick(
    actor: ActorContext,
    handler: LoanWhatsappIncomingHandler,
  ): Promise<void> {
    const lease = randomUUID();
    const row = await this.unitOfWork.withActor(actor, async (scope) => {
      // Recover completed admissions after a crash, but never replay uncertain
      // work forever when the process dies before updating its queue lease.
      await sql`UPDATE loan.simulator_inbox i SET
        state=CASE WHEN a.status='COMPLETED' AND a.reason<>'RESPONSE_DELIVERY_UNKNOWN' THEN 'DONE' WHEN a.status='SUPPRESSED' THEN 'IGNORED' ELSE 'FAILED' END,
        result_reason=a.reason,
        error_code=CASE WHEN a.status IN ('COMPLETED','SUPPRESSED') AND a.reason IS DISTINCT FROM 'RESPONSE_DELIVERY_UNKNOWN' THEN NULL ELSE 'LOAN_SIMULATOR_ATTEMPTS_EXHAUSTED' END,
        lease_token=NULL
        FROM (SELECT q.workspace_id,q.command_id,a.status,a.reason FROM loan.simulator_inbox q LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=q.workspace_id AND a.account_id=q.message->>'accountId' AND a.provider_message_id=q.message->>'providerMessageId' WHERE q.workspace_id=${scope.workspaceId}::uuid AND q.state IN ('PENDING','PROCESSING') AND q.attempts>=5 AND q.available_at<=clock_timestamp()) a
        WHERE i.workspace_id=a.workspace_id AND i.command_id=a.command_id AND i.state IN ('PENDING','PROCESSING') AND i.attempts>=5 AND i.available_at<=clock_timestamp()`.execute(
        tenantDatabase(scope),
      );
      const rows =
        await sql<InboxRow>`WITH next AS (SELECT workspace_id,command_id FROM loan.simulator_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('PENDING','PROCESSING') AND available_at<=clock_timestamp() ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE loan.simulator_inbox i SET state='PROCESSING',attempts=attempts+1,lease_token=${lease}::uuid,available_at=clock_timestamp()+interval '5 minutes' FROM next n WHERE i.workspace_id=n.workspace_id AND i.command_id=n.command_id RETURNING i.*`.execute(
          tenantDatabase(scope),
        );
      return rows.rows[0];
    });
    if (!row) return;
    let state: SimulatorCommand["state"] = "DONE",
      errorCode: string | null = null,
      reason: string | null = null;
    try {
      const result = await handler.receive(
        row.message,
        actor.requestId,
        actor.traceId,
      );
      reason = result.reason;
      if (result.status === "SUPPRESSED") state = "IGNORED";
      if (result.reason === "RESPONSE_DELIVERY_UNKNOWN") {
        state = "FAILED";
        errorCode = "RESPONSE_DELIVERY_UNKNOWN";
      }
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "PROCESSING_FAILED";
      errorCode = /^[A-Z0-9_]{1,100}$/u.test(code) ? code : "PROCESSING_FAILED";
      const terminal =
        errorCode.startsWith("LOAN_SIMULATOR_") ||
        [
          "LOAN_WHATSAPP_SENDER_UNRESOLVED",
          "WHATSAPP_CONNECTION_MISMATCH",
        ].includes(errorCode);
      state = terminal ? "IGNORED" : row.attempts >= 5 ? "FAILED" : "PENDING";
    }
    await this.unitOfWork.withActor(actor, async (scope) => {
      await sql`UPDATE loan.simulator_inbox SET state=${state},error_code=${errorCode},result_reason=${reason},lease_token=NULL,available_at=clock_timestamp()+least(attempts*10,300)*interval '1 second' WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${row.command_id}::uuid AND lease_token=${lease}::uuid`.execute(
        tenantDatabase(scope),
      );
    });
  }

  transport(
    resolveActor: () => Promise<ActorContext>,
  ): LoanResponseSender & LoanMediaProvider {
    const recipient = async (accountId: string, recipientPhone: string) => {
      if (!accountId.startsWith("simulator:"))
        throw failure("LOAN_SIMULATOR_ACCOUNT_UNKNOWN");
      const actor = await resolveActor();
      await this.unitOfWork.withActor(actor, async (scope) => {
        const db = tenantDatabase(scope);
        const rows = await sql<{
          lead_id: string;
        }>`SELECT r.lead_id FROM loan.simulator_leads r JOIN loan.whatsapp_bindings b ON b.workspace_id=r.workspace_id AND b.contact_id=r.contact_id AND b.campaign_id=r.campaign_id AND b.lead_id=r.lead_id AND b.active WHERE r.workspace_id=${scope.workspaceId}::uuid AND r.campaign_id=${accountId.slice("simulator:".length)} AND r.registered_phone=${canonicalWhatsappPhone(recipientPhone)} LIMIT 2`.execute(
          db,
        );
        if (rows.rows.length !== 1)
          throw failure("LOAN_SIMULATOR_RECIPIENT_UNKNOWN");
        await this.lead(scope, rows.rows[0]!.lead_id, true);
      });
    };
    return {
      sendText: async (input) => {
        boundedWhatsappText(input.text);
        await recipient(input.accountId, input.recipient);
        return { providerMessageId: `simulator:${randomUUID()}` };
      },
      sendTemplate: async (input) => {
        const rendered = input.template.body.replace(
          /\{\{\s*([^{}]+?)\s*\}\}/gu,
          (_match, name: string) => {
            if (name !== "name" && name !== "loan_type")
              throw failure("LOAN_SIMULATOR_TEMPLATE_INVALID", "VALIDATION");
            return input.variables[name];
          },
        );
        boundedWhatsappText(rendered);
        await recipient(input.accountId, input.recipient);
        return { providerMessageId: `simulator:${randomUUID()}` };
      },
      sendDocument: async (input) => {
        if (
          input.mimeType !== "application/pdf" &&
          input.mimeType !== "image/png" &&
          input.mimeType !== "image/jpeg" &&
          input.mimeType !== "text/plain"
        )
          throw failure("LOAN_SIMULATOR_ATTACHMENT_INVALID", "VALIDATION");
        validateLibraryBytes(input.bytes, input.mimeType, input.fileName);
        await recipient(input.accountId, input.recipient);
        return { providerMessageId: `simulator:${randomUUID()}` };
      },
      download: async (input) => {
        if (!uuid.test(input.mediaId))
          throw failure("LOAN_SIMULATOR_MEDIA_UNKNOWN");
        const actor = await resolveActor();
        return this.unitOfWork.withActor(actor, async (scope) => {
          const rows =
            await sql<InboxRow>`SELECT * FROM loan.simulator_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.mediaId}::uuid`.execute(
              tenantDatabase(scope),
            );
          const row = rows.rows[0];
          if (
            !row?.storage_key ||
            row.message.accountId !== input.accountId ||
            row.message.sender !== input.sender ||
            row.message.media?.id !== input.mediaId
          )
            throw failure("LOAN_SIMULATOR_MEDIA_UNKNOWN");
          await noMeta(scope, row.campaign_id);
          return this.files.read(scope.workspaceId, row.storage_key);
        });
      },
    };
  }

  async listMessages(
    actor: ActorContext,
    query: SimulatorMessagesQuery,
  ): Promise<SimulatorMessagesPage> {
    owner(actor);
    const limit = Number(query.limit ?? "100");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw failure("LOAN_SIMULATOR_INPUT_INVALID", "VALIDATION");
    let before: string | undefined;
    if (query.before) {
      try {
        const decoded: unknown = JSON.parse(
          Buffer.from(query.before, "base64url").toString("utf8"),
        );
        if (
          !decoded ||
          typeof decoded !== "object" ||
          !("leadId" in decoded) ||
          decoded.leadId !== query.leadId ||
          !("position" in decoded) ||
          typeof decoded.position !== "string" ||
          !/^[1-9][0-9]{0,18}$/u.test(decoded.position) ||
          BigInt(decoded.position) > 9223372036854775807n
        )
          throw new Error();
        before = decoded.position;
      } catch {
        throw failure("LOAN_SIMULATOR_CURSOR_INVALID", "VALIDATION");
      }
    }
    return this.unitOfWork.withActor(actor, async (scope) => {
      await currentOwner(scope, actor);
      const lead = await this.lead(scope, query.leadId);
      const rows = await sql<{
        payload: LoanMessage;
        position: string;
        attachment_id: string | null;
        original_filename: string | null;
        mime_type: string | null;
        byte_size: number | null;
        attachment_status: string | null;
      }>`SELECT m.payload,m.position::text,a.attachment_id,a.original_filename,a.mime_type,a.byte_size,a.status AS attachment_status FROM loan.messages m LEFT JOIN loan.lead_attachments a ON a.workspace_id=m.workspace_id AND a.inbound_message_id=m.id AND a.lead_id=${lead.lead_id} AND a.campaign_id=${lead.campaign_id} WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.contact_id=${lead.contact_id} AND m.payload->>'direction' IN ('inbound','outbound') AND ${before ? sql`m.position<${before}::bigint` : sql`true`} AND EXISTS(SELECT 1 FROM (
        SELECT x.inbound_message_id AS id,x.lead_id,x.campaign_id,x.account_id FROM loan.whatsapp_admissions x WHERE x.workspace_id=m.workspace_id
        UNION ALL SELECT o.outbound_message_id,x.lead_id,x.campaign_id,o.account_id FROM loan.response_outbox o JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id JOIN loan.whatsapp_admissions x ON x.workspace_id=t.workspace_id AND x.admission_id=t.admission_id WHERE o.workspace_id=m.workspace_id
        UNION ALL SELECT c.outbound_message_id,c.lead_id,c.campaign_id,c.account_id FROM loan.outbound_commands c WHERE c.workspace_id=m.workspace_id
      ) attributed WHERE attributed.id=m.id AND attributed.lead_id=${lead.lead_id} AND attributed.campaign_id=${lead.campaign_id} AND attributed.account_id=${account(lead.campaign_id)}) ORDER BY m.position DESC LIMIT ${limit + 1}`.execute(
        tenantDatabase(scope),
      );
      const selected = rows.rows.slice(0, limit);
      const nextCursor =
        rows.rows.length > limit
          ? Buffer.from(
              JSON.stringify({
                leadId: query.leadId,
                position: selected.at(-1)!.position,
              }),
            ).toString("base64url")
          : null;
      return {
        nextCursor,
        messages: selected.reverse().map((row) => {
          const m = row.payload;
          const incoming =
            row.attachment_id && row.attachment_status === "READY"
              ? {
                  id: row.attachment_id,
                  fileName: row.original_filename!,
                  mimeType: row.mime_type!,
                  byteSize: row.byte_size!,
                  url: `/api/v1/loan-documents/${encodeURIComponent(row.attachment_id)}/download`,
                }
              : undefined;
          const outgoing = m.documentAttachment
            ? {
                id: m.documentAttachment.libraryDocumentId,
                fileName: m.documentAttachment.fileName,
                mimeType: m.documentAttachment.mimeType,
                byteSize: m.documentAttachment.byteSize,
                url: `/api/v1/loan-workspace/library-documents/${encodeURIComponent(m.documentAttachment.libraryDocumentId)}/download`,
              }
            : undefined;
          const attachment = incoming ?? outgoing;
          return {
            id: m.id,
            direction: m.direction as "inbound" | "outbound",
            text: m.text,
            at: m.at,
            sender: m.sender,
            ...(attachment ? { attachment } : {}),
          };
        }),
      };
    });
  }
}
