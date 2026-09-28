import {
  isStaffAdvisor,
  lockStaffAccess,
  assignedLeadSql,
  staffForbidden,
} from "../loan-staff/access-policy.js";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import type {
  ActorContext,
  Clock,
  TenantScope,
  TenantUnitOfWork,
} from "@durbash/shared";
import type { LoanWorkspaceData } from "@durbash/contracts";
import type { LoanPrivateFileStore } from "../loan-documents/contracts.js";
import type {
  LibraryFile,
  LibraryMimeType,
  LibrarySendSelection,
  LoanLibraryContextDocument,
  LoanLibraryHttpService,
  LoanLibrarySendService,
  UploadLibraryDocument,
} from "../loan-library/contracts.js";
import {
  decodeLibraryUpload,
  libraryFailure,
  validateLibraryBytes,
} from "../loan-library/validation.js";

interface FileRow {
  document_id: string;
  catalog: LoanWorkspaceData["documents"][number];
  file_name: string;
  mime_type: LibraryMimeType;
  byte_size: number;
  sha256: string;
  storage_key: string;
  approved_for_customer_sharing: boolean;
  created_at: Date;
}
function descriptor(row: FileRow): LibraryFile {
  return {
    ...row.catalog,
    id: row.document_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    approvedForCustomerSharing: row.approved_for_customer_sharing,
    createdAt: row.created_at.toISOString(),
    downloadPath: `/api/v1/loan-workspace/library-documents/${encodeURIComponent(row.document_id)}/download`,
  };
}
async function readFile(scope: TenantScope, id: string): Promise<FileRow> {
  const rows =
    await sql<FileRow>`SELECT f.*,d.payload AS catalog FROM loan.library_document_files f
    JOIN loan.documents d ON d.workspace_id=f.workspace_id AND d.id=f.document_id
    WHERE f.workspace_id=${scope.workspaceId}::uuid AND f.document_id=${id} FOR SHARE OF f,d`.execute(
      tenantDatabase(scope),
    );
  if (!rows.rows[0]) throw libraryFailure("NOT_FOUND", "NOT_FOUND");
  return rows.rows[0];
}
async function authorize(
  scope: TenantScope,
  actor: ActorContext,
  write: boolean,
) {
  const required = write ? ["loan:read", "loan:write"] : ["loan:read"];
  if (
    actor.workspaceId !== scope.workspaceId ||
    required.some(
      (permission) => !actor.grantedPermissions.includes(permission),
    )
  )
    throw libraryFailure("FORBIDDEN", "AUTHORIZATION");
  const allowed = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},${required}::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!allowed.rows[0]?.allowed)
    throw libraryFailure("FORBIDDEN", "AUTHORIZATION");
}
async function lockWorkspace(scope: TenantScope, exclusive = false) {
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid ${exclusive ? sql`FOR UPDATE` : sql`FOR SHARE`}`.execute(
    tenantDatabase(scope),
  );
}
async function advanceRevision(
  scope: TenantScope,
  actor: ActorContext,
  now: Date,
) {
  await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=${now},updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
    tenantDatabase(scope),
  );
}

/** Metadata authority for a prepared send. The caller has already authenticated
 * the actor and pins the active lead/binding; this only narrows library access. */
export async function readLibraryDocumentForSend(
  scope: TenantScope,
  input: LibrarySendSelection,
): Promise<{ document: LibraryFile; storageKey: string }> {
  await lockWorkspace(scope);
  const row = await readFile(scope, input.libraryDocumentId);
  if (
    !row.approved_for_customer_sharing ||
    row.catalog.purpose !== "Customer handout"
  )
    throw libraryFailure("NOT_APPROVED", "CONFLICT");
  if (input.ai) {
    const campaign = await sql<{
      allowed: boolean;
    }>`SELECT EXISTS(SELECT 1 FROM loan.campaigns p
      JOIN loan.campaign_documents link ON link.workspace_id=p.workspace_id AND link.campaign_id=p.id AND link.document_id=${input.libraryDocumentId}
      WHERE p.workspace_id=${scope.workspaceId}::uuid AND p.id=${input.campaignId}
        AND p.payload->'documentIds' ? ${input.libraryDocumentId}
        AND ${row.catalog.product} IN (p.product,'All products')) AS allowed`.execute(
      tenantDatabase(scope),
    );
    if (!campaign.rows[0]?.allowed)
      throw libraryFailure("CAMPAIGN_NOT_ALLOWED", "CONFLICT");
  }
  return { document: descriptor(row), storageKey: row.storage_key };
}

export async function listLibraryDocumentsForContext(
  scope: TenantScope,
  campaignId: string,
): Promise<LoanLibraryContextDocument[]> {
  const rows =
    await sql<FileRow>`SELECT f.*,d.payload AS catalog FROM loan.library_document_files f
    JOIN loan.documents d ON d.workspace_id=f.workspace_id AND d.id=f.document_id
    JOIN loan.campaign_documents link ON link.workspace_id=d.workspace_id AND link.document_id=d.id
    JOIN loan.campaigns p ON p.workspace_id=link.workspace_id AND p.id=link.campaign_id
    WHERE f.workspace_id=${scope.workspaceId}::uuid AND p.id=${campaignId} AND p.payload->'documentIds' ? d.id
      AND f.approved_for_customer_sharing AND d.payload->>'purpose'='Customer handout'
      AND d.payload->>'product' IN (p.product,'All products')
    ORDER BY d.position,d.id LIMIT 50`.execute(tenantDatabase(scope));
  return rows.rows.map((row) => ({
    id: row.document_id,
    name: row.catalog.name,
    fileName: row.file_name,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
  }));
}

export class PostgresLoanLibraryService
  implements LoanLibraryHttpService, LoanLibrarySendService
{
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly store: LoanPrivateFileStore,
    private readonly clock: Clock = { now: () => new Date() },
  ) {}
  list(actor: ActorContext): Promise<{ documents: LibraryFile[] }> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      await authorize(scope, actor, false);
      const rows =
        await sql<FileRow>`SELECT f.*,d.payload AS catalog FROM loan.library_document_files f
        JOIN loan.documents d ON d.workspace_id=f.workspace_id AND d.id=f.document_id
        WHERE f.workspace_id=${scope.workspaceId}::uuid ${isStaffAdvisor(actor) ? sql`AND f.approved_for_customer_sharing AND EXISTS(SELECT 1 FROM loan.campaign_documents cd JOIN loan.campaign_leads cl ON cl.workspace_id=cd.workspace_id AND cl.campaign_id=cd.campaign_id WHERE cd.workspace_id=f.workspace_id AND cd.document_id=f.document_id AND ${assignedLeadSql(actor, sql`cl.application_id`)})` : sql``} ORDER BY d.position,d.id LIMIT 10000`.execute(
          tenantDatabase(scope),
        );
      return { documents: rows.rows.map(descriptor) };
    });
  }
  upload(
    actor: ActorContext,
    input: UploadLibraryDocument,
  ): Promise<{ document: LibraryFile }> {
    if (actor.authenticationMethod === "WEBHOOK")
      throw libraryFailure("FORBIDDEN", "AUTHORIZATION");
    if (isStaffAdvisor(actor)) throw staffForbidden();
    const decoded = decodeLibraryUpload(input);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`INSERT INTO loan.workspaces(workspace_id) VALUES(${scope.workspaceId}::uuid) ON CONFLICT DO NOTHING`.execute(
        db,
      );
      await lockWorkspace(scope, true);
      await authorize(scope, actor, true);
      const replay = await sql<{
        document_id: string;
        upload_fingerprint: string;
      }>`SELECT document_id,upload_fingerprint FROM loan.library_document_files
        WHERE workspace_id=${scope.workspaceId}::uuid AND upload_command_id=${input.commandId}::uuid`.execute(
        db,
      );
      if (replay.rows[0]) {
        if (replay.rows[0].upload_fingerprint !== decoded.fingerprint)
          throw libraryFailure("COMMAND_CONFLICT", "CONFLICT");
        return {
          document: descriptor(
            await readFile(scope, replay.rows[0].document_id),
          ),
        };
      }
      const present = await sql<{
        present: boolean;
        stored: boolean;
        count: number;
      }>`SELECT
        EXISTS(SELECT 1 FROM loan.documents WHERE workspace_id=${scope.workspaceId}::uuid AND id=${decoded.document.id}) AS present,
        EXISTS(SELECT 1 FROM loan.library_document_files WHERE workspace_id=${scope.workspaceId}::uuid AND document_id=${decoded.document.id}) AS stored,
        (SELECT count(*)::integer FROM loan.documents WHERE workspace_id=${scope.workspaceId}::uuid) AS count`.execute(
        db,
      );
      if (present.rows[0]?.stored)
        throw libraryFailure("FILE_ALREADY_STORED", "CONFLICT");
      if (input.documentId !== undefined && !present.rows[0]?.present)
        throw libraryFailure("NOT_FOUND", "NOT_FOUND");
      if (input.documentId === undefined && present.rows[0]?.present)
        throw libraryFailure("COMMAND_CONFLICT", "CONFLICT");
      if (!present.rows[0]?.present && (present.rows[0]?.count ?? 0) >= 10000)
        throw libraryFailure("CATALOG_FULL", "CONFLICT");
      const now = this.clock.now();
      const document = { ...decoded.document, updatedAt: now.toISOString() };
      // Private storage uses an opaque server validated UUID, never a supplied path.
      // A rolled-back metadata transaction can leave only an inaccessible private orphan.
      const stored = await this.store.put(
        scope.workspaceId,
        input.commandId,
        decoded.bytes,
      );
      if (
        stored.sha256 !== decoded.sha256 ||
        stored.byteSize !== decoded.bytes.byteLength
      )
        throw libraryFailure("FILE_CHANGED", "CONFLICT");
      await sql`INSERT INTO loan.documents(workspace_id,id,position,payload)
        SELECT ${scope.workspaceId}::uuid,${document.id},coalesce(max(position),-1)+1,${JSON.stringify(document)}::jsonb FROM loan.documents WHERE workspace_id=${scope.workspaceId}::uuid
        ON CONFLICT(workspace_id,id) DO UPDATE SET payload=EXCLUDED.payload`.execute(
        db,
      );
      await sql`INSERT INTO loan.library_document_files(workspace_id,document_id,file_id,upload_command_id,upload_fingerprint,file_name,mime_type,byte_size,sha256,storage_key,created_at,created_by_principal_id)
        VALUES(${scope.workspaceId}::uuid,${document.id},${input.commandId}::uuid,${input.commandId}::uuid,${decoded.fingerprint},${input.fileName},${input.mimeType},${stored.byteSize},${stored.sha256},${stored.key},${now},${actor.principalId}::uuid)`.execute(
        db,
      );
      await advanceRevision(scope, actor, now);
      return { document: descriptor(await readFile(scope, document.id)) };
    });
  }
  approve(
    actor: ActorContext,
    documentId: string,
    input: { approvedForCustomerSharing: boolean; expectedSha256: string },
  ): Promise<{ document: LibraryFile }> {
    if (actor.authenticationMethod === "WEBHOOK")
      throw libraryFailure("FORBIDDEN", "AUTHORIZATION");
    if (
      typeof input.approvedForCustomerSharing !== "boolean" ||
      !/^[a-f0-9]{64}$/u.test(input.expectedSha256)
    )
      throw libraryFailure("INPUT_INVALID");
    if (isStaffAdvisor(actor)) throw staffForbidden();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockWorkspace(scope, true);
      await authorize(scope, actor, true);
      const row = await readFile(scope, documentId);
      if (row.sha256 !== input.expectedSha256)
        throw libraryFailure("FILE_CHANGED", "CONFLICT");
      if (
        input.approvedForCustomerSharing &&
        row.catalog.purpose !== "Customer handout"
      )
        throw libraryFailure("NOT_APPROVED", "CONFLICT");
      if (
        row.approved_for_customer_sharing !== input.approvedForCustomerSharing
      ) {
        const now = this.clock.now();
        await sql`UPDATE loan.library_document_files SET approved_for_customer_sharing=${input.approvedForCustomerSharing},approved_at=${now},approved_by_principal_id=${actor.principalId}::uuid
          WHERE workspace_id=${scope.workspaceId}::uuid AND document_id=${documentId}`.execute(
          tenantDatabase(scope),
        );
        await sql`INSERT INTO loan.library_document_approvals(workspace_id,approval_id,document_id,approved,sha256,principal_id,created_at)
          VALUES(${scope.workspaceId}::uuid,${randomUUID()}::uuid,${documentId},${input.approvedForCustomerSharing},${row.sha256},${actor.principalId}::uuid,${now})`.execute(
          tenantDatabase(scope),
        );
        await advanceRevision(scope, actor, now);
      }
      return { document: descriptor(await readFile(scope, documentId)) };
    });
  }
  download(
    actor: ActorContext,
    documentId: string,
  ): Promise<{ document: LibraryFile; bytes: Uint8Array }> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      await authorize(scope, actor, false);
      await lockWorkspace(scope);
      const row = await readFile(scope, documentId);
      if (isStaffAdvisor(actor)) {
        const permitted =
          await sql`SELECT f.document_id FROM loan.library_document_files f WHERE f.workspace_id=${scope.workspaceId}::uuid AND f.document_id=${documentId} ${isStaffAdvisor(actor) ? sql`AND f.approved_for_customer_sharing AND EXISTS(SELECT 1 FROM loan.campaign_documents cd JOIN loan.campaign_leads cl ON cl.workspace_id=cd.workspace_id AND cl.campaign_id=cd.campaign_id WHERE cd.workspace_id=f.workspace_id AND cd.document_id=f.document_id AND ${assignedLeadSql(actor, sql`cl.application_id`)})` : sql``}`.execute(
            tenantDatabase(scope),
          );
        if (!permitted.rows.length) throw staffForbidden();
      }
      const bytes = await this.store.read(scope.workspaceId, row.storage_key);
      validateLibraryBytes(bytes, row.mime_type, row.file_name, row.sha256);
      return { document: descriptor(row), bytes };
    });
  }
  async loadForSendInScope(
    actor: ActorContext,
    scope: TenantScope,
    input: LibrarySendSelection,
  ): Promise<{ document: LibraryFile; bytes: Uint8Array }> {
    await authorize(scope, actor, true);
    const selected = await readLibraryDocumentForSend(scope, {
      ...input,
      ai: input.ai || isStaffAdvisor(actor),
    });
    const bytes = await this.store.read(scope.workspaceId, selected.storageKey);
    validateLibraryBytes(
      bytes,
      selected.document.mimeType,
      selected.document.fileName,
      selected.document.sha256,
    );
    return { document: selected.document, bytes };
  }
}
