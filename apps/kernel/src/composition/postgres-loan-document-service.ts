import {
  isStaffAdvisor,
  assignedLeadSql,
  lockStaffAccess,
  assertStaffLead,
  staffForbidden,
  auditStaffAction,
} from "../loan-staff/access-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanContextIdentity } from "../loan-context/types.js";
import type {
  LoanAttachment,
  LoanDocumentHttpService,
  LoanMediaProvider,
  LoanPrivateFileStore,
  LoanContactAttachments,
  AssignPendingLoanAttachment,
} from "../loan-documents/contracts.js";
import { validateLoanAttachmentBytes } from "../loan-documents/private-file-store.js";
import {
  projectLoanExtraction,
  type LoanExtractionJobRow,
} from "./postgres-loan-document-extraction-service.js";

export interface LoanAttachmentAdmission {
  admissionId: string;
  contactId: string;
  inboundMessageId: string;
  campaignId: string | null;
  leadId: string | null;
  bindingVersion: string | null;
  topicMismatch: boolean;
}

/** Runs in the same transaction as the inbound message and admission. */
export async function captureLoanAttachment(
  scope: TenantScope,
  admission: LoanAttachmentAdmission,
  message: VerifiedWhatsappMessage,
): Promise<void> {
  if (!message.media) return;
  const pending = admission.topicMismatch || !admission.leadId;
  await sql`INSERT INTO loan.lead_attachments
    (workspace_id,attachment_id,admission_id,contact_id,inbound_message_id,campaign_id,lead_id,binding_version,
     provider_account_id,provider_media_id,provider_sender,original_filename,mime_type,provider_sha256,status)
    VALUES (${scope.workspaceId}::uuid,${randomUUID()}::uuid,${admission.admissionId}::uuid,${admission.contactId},${admission.inboundMessageId},
      ${pending ? null : admission.campaignId},${pending ? null : admission.leadId},${pending ? null : admission.bindingVersion}::bigint,
      ${message.accountId},${message.media.id},${message.sender},${message.media.fileName},${message.media.mimeType},${message.media.sha256 ?? null},
      ${pending ? "PENDING_ASSIGNMENT" : "PENDING_DOWNLOAD"})
    ON CONFLICT (workspace_id,admission_id,provider_media_id) DO NOTHING`.execute(
    tenantDatabase(scope),
  );
}

interface AttachmentRow {
  contact_id: string;
  attachment_id: string;
  inbound_message_id: string;
  original_filename: string;
  mime_type: string;
  status: LoanAttachment["status"];
  document_type: string | null;
  checklist_name: string | null;
  lead_id: string | null;
  campaign_id: string | null;
  byte_size: number | null;
  verified: boolean;
  extraction_status: LoanAttachment["extractionStatus"];
  extracted_text: string | null;
  storage_key: string | null;
  provider_account_id: string;
  provider_media_id: string;
  provider_sender: string;
  provider_sha256: string | null;
  extraction_job?: LoanExtractionJobRow | null;
}
const extractionSelection = sql`(SELECT to_jsonb(j) FROM loan.document_extraction_jobs j
  WHERE j.workspace_id=a.workspace_id AND j.attachment_id=a.attachment_id AND j.source_sha256=a.sha256
  ORDER BY j.updated_at DESC,j.created_at DESC,j.job_id DESC LIMIT 1) AS extraction_job`;
function project(row: AttachmentRow): LoanAttachment {
  return {
    id: row.attachment_id,
    sourceMessageId: row.inbound_message_id,
    fileName: row.original_filename,
    mimeType: row.mime_type,
    status: row.status,
    documentType: row.document_type,
    checklistItem: row.checklist_name,
    leadId: row.lead_id,
    campaignId: row.campaign_id,
    byteSize: row.byte_size,
    verified: row.verified,
    extractionStatus: row.extraction_status,
    ...(row.extraction_job
      ? { extraction: projectLoanExtraction(row.extraction_job) }
      : {}),
    ...(row.status === "READY" &&
    row.extraction_status === "SUCCEEDED" &&
    row.extracted_text
      ? { extractedText: row.extracted_text }
      : {}),
  };
}

export async function listForContext(
  scope: TenantScope,
  identity: LoanContextIdentity,
): Promise<readonly LoanAttachment[]> {
  const rows =
    await sql<AttachmentRow>`SELECT a.*,${extractionSelection} FROM loan.lead_attachments a
    JOIN loan.messages m ON m.workspace_id=a.workspace_id AND m.id=a.inbound_message_id
    WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.contact_id=${identity.contactId}
      AND m.position<=${identity.admittedThroughPosition}::bigint
      AND ((a.lead_id=${identity.leadId} AND a.campaign_id=${identity.campaignId}) OR a.admission_id=${identity.admissionId}::uuid)
    ORDER BY m.position,a.attachment_id LIMIT 101`.execute(
      tenantDatabase(scope),
    );
  if (rows.rows.length > 100)
    throw failure("LOAN_ATTACHMENTS_CONTEXT_OVERFLOW", "VALIDATION");
  return rows.rows.map(project);
}

export class PostgresLoanDocumentService implements LoanDocumentHttpService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly store: LoanPrivateFileStore,
    private readonly media: LoanMediaProvider,
  ) {}

  async listForContact(
    actor: ActorContext,
    contactId: string,
  ): Promise<LoanContactAttachments> {
    permission(actor, "loan:read");
    if (!contactId || contactId.length > 256)
      throw failure("LOAN_DOCUMENT_INPUT_INVALID", "VALIDATION");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      const db = tenantDatabase(scope);
      const attachments =
        await sql<AttachmentRow>`SELECT a.*,${extractionSelection} FROM loan.lead_attachments a WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.contact_id=${contactId} AND ${assignedLeadSql(actor, sql`a.lead_id`)} ORDER BY a.created_at,a.attachment_id LIMIT 1000`.execute(
          db,
        );
      const bindings = await sql<{
        lead_id: string;
        campaign_id: string;
        binding_version: string;
      }>`SELECT lead_id,campaign_id,binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${contactId} AND active AND ${assignedLeadSql(actor, sql`loan.whatsapp_bindings.lead_id`)}`.execute(
        db,
      );
      const binding = bindings.rows[0];
      return {
        attachments: attachments.rows.map(project),
        activeBinding: binding
          ? {
              leadId: binding.lead_id,
              campaignId: binding.campaign_id,
              bindingVersion: binding.binding_version,
            }
          : null,
      };
    });
  }

  /** Explicit human resolution only; the model never supplies a target lead. */
  async assignPending(
    actor: ActorContext,
    attachmentId: string,
    input: AssignPendingLoanAttachment,
  ): Promise<LoanAttachment> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    permission(actor, "loan:write");
    validUuid(attachmentId);
    validUuid(input.commandId);
    if (
      actor.principalType !== "HUMAN" ||
      !["OWNER", "OPERATOR"].includes(actor.membershipRole) ||
      actor.authenticationMethod === "WEBHOOK"
    )
      throw failure("FORBIDDEN", "AUTHORIZATION");
    if (
      !/^[1-9][0-9]{0,18}$/u.test(input.expectedBindingVersion) ||
      BigInt(input.expectedBindingVersion) > 9223372036854775807n ||
      !input.reason.trim() ||
      input.reason.length > 1000 ||
      input.reason.includes("\u0000")
    )
      throw failure("LOAN_DOCUMENT_INPUT_INVALID", "VALIDATION");
    const hash = createHash("sha256")
      .update(
        JSON.stringify({
          attachmentId,
          expectedBindingVersion: input.expectedBindingVersion,
          reason: input.reason.trim(),
        }),
      )
      .digest("hex");
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      const allowed = await sql<{
        allowed: boolean;
      }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},'HUMAN',ARRAY['loan:write']::text[]) AS allowed`.execute(
        db,
      );
      if (!allowed.rows[0]?.allowed)
        throw failure("FORBIDDEN", "AUTHORIZATION");
      const membership = await sql<{
        role: string;
      }>`SELECT role FROM iam.workspace_memberships WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${actor.principalId}::uuid`.execute(
        db,
      );
      if (!["OWNER", "OPERATOR"].includes(membership.rows[0]?.role ?? ""))
        throw failure("FORBIDDEN", "AUTHORIZATION");
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      const replay = await sql<{
        request_hash: string;
        attachment_id: string;
      }>`SELECT request_hash,attachment_id FROM loan.attachment_assignments WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid`.execute(
        db,
      );
      if (replay.rows[0]) {
        if (
          replay.rows[0].request_hash !== hash ||
          replay.rows[0].attachment_id !== attachmentId
        )
          throw failure("LOAN_ATTACHMENT_ASSIGNMENT_CONFLICT", "CONFLICT");
        const existing =
          await sql<AttachmentRow>`SELECT * FROM loan.lead_attachments WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${attachmentId}::uuid`.execute(
            db,
          );
        return project(existing.rows[0]!);
      }
      const selected =
        await sql<AttachmentRow>`SELECT * FROM loan.lead_attachments WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${attachmentId}::uuid FOR UPDATE`.execute(
          db,
        );
      const attachment = selected.rows[0];
      if (!attachment) throw failure("LOAN_DOCUMENT_NOT_FOUND", "NOT_FOUND");
      if (
        attachment.status !== "PENDING_ASSIGNMENT" ||
        attachment.lead_id !== null ||
        !attachment.storage_key
      )
        throw failure("LOAN_ATTACHMENT_NOT_ASSIGNABLE", "CONFLICT");
      const bindings = await sql<{
        campaign_id: string;
        lead_id: string;
        binding_version: string;
      }>`SELECT b.campaign_id,b.lead_id,b.binding_version::text FROM loan.whatsapp_bindings b
        JOIN loan.applications l ON l.workspace_id=b.workspace_id AND l.id=b.lead_id AND l.contact_id=b.contact_id
        JOIN loan.campaigns c ON c.workspace_id=b.workspace_id AND c.id=b.campaign_id
        WHERE b.workspace_id=${scope.workspaceId}::uuid AND b.contact_id=${attachment.contact_id} AND b.active
          AND c.payload->>'status'='Active' AND NOT (l.payload ? 'closure') AND l.payload->>'stage' NOT IN ('Closed','Disbursed')
          AND EXISTS(SELECT 1 FROM loan.campaign_leads cl WHERE cl.workspace_id=b.workspace_id AND cl.campaign_id=b.campaign_id AND cl.contact_id=b.contact_id AND cl.application_id=b.lead_id)
        FOR SHARE OF b`.execute(db);
      const binding = bindings.rows[0];
      if (!binding || binding.binding_version !== input.expectedBindingVersion)
        throw failure("LOAN_ATTACHMENT_STALE_BINDING", "CONFLICT");
      await sql`INSERT INTO loan.attachment_assignments(workspace_id,command_id,attachment_id,request_hash,contact_id,campaign_id,lead_id,binding_version,reason,assigned_by_principal_id)
        VALUES(${scope.workspaceId}::uuid,${input.commandId}::uuid,${attachmentId}::uuid,${hash},${attachment.contact_id},${binding.campaign_id},${binding.lead_id},${binding.binding_version}::bigint,${input.reason.trim()},${actor.principalId}::uuid)`.execute(
        db,
      );
      const changed =
        await sql<AttachmentRow>`UPDATE loan.lead_attachments SET campaign_id=${binding.campaign_id},lead_id=${binding.lead_id},binding_version=${binding.binding_version}::bigint,status='READY'
        WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${attachmentId}::uuid RETURNING *`.execute(
          db,
        );
      await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        db,
      );
      await auditStaffAction(scope, actor, "DOCUMENT_ASSIGNED", {
        attachmentId,
        leadId: binding.lead_id,
      });
      return project(changed.rows[0]!);
    });
  }

  async processAdmission(
    actor: ActorContext,
    admissionId: string,
  ): Promise<void> {
    permission(actor, "loan:write");
    validUuid(admissionId);
    const records = await this.unitOfWork.withActor(
      actor,
      async (scope) =>
        (
          await sql<AttachmentRow>`SELECT * FROM loan.lead_attachments
      WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${admissionId}::uuid AND storage_key IS NULL`.execute(
            tenantDatabase(scope),
          )
        ).rows,
    );
    for (const record of records) {
      try {
        const bytes = await this.media.download({
          accountId: record.provider_account_id,
          sender: record.provider_sender,
          mediaId: record.provider_media_id,
        });
        validateLoanAttachmentBytes(
          bytes,
          record.mime_type,
          record.provider_sha256,
        );
        const stored = await this.store.put(
          actor.workspaceId,
          record.attachment_id,
          bytes,
        );
        // Receipt never means verified. Background extraction discovers stored
        // assigned bytes independently; no OCR is performed in this upload path.
        await this.unitOfWork.withActor(actor, async (scope) => {
          await sql`UPDATE loan.lead_attachments SET storage_key=${stored.key},byte_size=${stored.byteSize},sha256=${stored.sha256},
            status=CASE WHEN lead_id IS NULL THEN 'PENDING_ASSIGNMENT' ELSE 'READY' END,
            extraction_status='UNSUPPORTED',failure_code=NULL,received_at=clock_timestamp()
            WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${record.attachment_id}::uuid AND storage_key IS NULL`.execute(
            tenantDatabase(scope),
          );
        });
      } catch (error) {
        const code =
          error instanceof Error && /^ATTACHMENT_[A-Z_]+$/u.test(error.message)
            ? error.message
            : "ATTACHMENT_DOWNLOAD_FAILED";
        await this.unitOfWork.withActor(actor, async (scope) => {
          await sql`UPDATE loan.lead_attachments SET status=CASE WHEN lead_id IS NULL THEN 'PENDING_ASSIGNMENT' ELSE 'FAILED' END,failure_code=${code}
            WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${record.attachment_id}::uuid AND storage_key IS NULL`.execute(
            tenantDatabase(scope),
          );
        });
      }
    }
  }
  async listForLead(
    actor: ActorContext,
    leadId: string,
  ): Promise<readonly LoanAttachment[]> {
    permission(actor, "loan:read");
    if (!leadId || leadId.length > 256)
      throw failure("LOAN_DOCUMENT_INPUT_INVALID", "VALIDATION");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertStaffLead(scope, actor, leadId);
      const rows =
        await sql<AttachmentRow>`SELECT a.*,${extractionSelection} FROM loan.lead_attachments a
        WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.lead_id=${leadId} ORDER BY a.created_at,a.attachment_id LIMIT 1000`.execute(
          tenantDatabase(scope),
        );
      return rows.rows.map(project);
    });
  }

  async download(
    actor: ActorContext,
    attachmentId: string,
  ): Promise<{ attachment: LoanAttachment; bytes: Uint8Array }> {
    permission(actor, "loan:read");
    validUuid(attachmentId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      const rows =
        await sql<AttachmentRow>`SELECT a.*,${extractionSelection} FROM loan.lead_attachments a
        WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.attachment_id=${attachmentId}::uuid AND ${assignedLeadSql(actor, sql`a.lead_id`)}`.execute(
          tenantDatabase(scope),
        );
      const record = rows.rows[0];
      if (!record?.storage_key)
        throw failure("LOAN_DOCUMENT_NOT_FOUND", "NOT_FOUND");
      return {
        attachment: project(record),
        bytes: await this.store.read(actor.workspaceId, record.storage_key),
      };
    });
  }
}
function permission(actor: ActorContext, value: string): void {
  if (!actor.grantedPermissions.includes(value))
    throw failure("FORBIDDEN", "AUTHORIZATION");
}
function validUuid(value: string): void {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(
      value,
    )
  )
    throw failure("LOAN_DOCUMENT_INPUT_INVALID", "VALIDATION");
}
function failure(
  code: string,
  category: "AUTHORIZATION" | "VALIDATION" | "NOT_FOUND" | "CONFLICT",
): Error {
  return applicationFailure({
    code,
    category,
    retryable: false,
    safeMessage: "The requested private document is unavailable or invalid",
  });
}
