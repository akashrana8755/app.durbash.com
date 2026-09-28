import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import { createEmptyLoanWorkspaceData } from "@durbash/contracts";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { LocalLoanPrivateFileStore } from "../loan-documents/private-file-store.js";
import type { UploadLibraryDocument } from "../loan-library/contracts.js";
import { loadTestConfig } from "../testing/test-environment.js";
import {
  PostgresLoanLibraryService,
  listLibraryDocumentsForContext,
} from "./postgres-loan-library-service.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
let database: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let service: PostgresLoanLibraryService;
let workspace: PostgresLoanWorkspaceService;
let directory: string;
const bytes = Buffer.from(
  "%PDF-1.4\nFictional shared home loan checklist\n%%EOF",
);
function upload(
  patch: Partial<UploadLibraryDocument> = {},
): UploadLibraryDocument {
  return {
    commandId: randomUUID(),
    name: "Home loan checklist",
    product: "Home loan",
    purpose: "Customer handout",
    fileName: "checklist.pdf",
    mimeType: "application/pdf",
    contentBase64: bytes.toString("base64"),
    ...patch,
  };
}
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','library-test',$1::text,'Library test')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 4,
    applicationName: "loan-library-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  await database.assertRuntimeRole("durbash_app");
  uow = new PostgresTenantUnitOfWork(database);
  directory = await mkdtemp("/private/tmp/loan-library-test-");
  service = new PostgresLoanLibraryService(
    uow,
    new LocalLoanPrivateFileStore(directory),
  );
  workspace = new PostgresLoanWorkspaceService(uow);
});
afterAll(async () => {
  await database?.destroy();
  if (workspaces.length)
    await admin.query(
      "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
      [workspaces],
    );
  await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
    principal,
  ]);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
describe("private immutable shared library storage", () => {
  it("creates persisted catalog metadata and private bytes atomically, with safe replay", async () => {
    const actor = await fixture();
    const command = upload();
    const first = await service.upload(actor, command);
    expect(first.document).toMatchObject({
      id: command.commandId,
      fileName: "checklist.pdf",
      byteSize: bytes.length,
      approvedForCustomerSharing: false,
    });
    expect(await service.upload(actor, command)).toEqual(first);
    expect((await workspace.load(actor)).revision).toBe(1);
    expect((await workspace.load(actor)).data.documents[0]?.id).toBe(
      command.commandId,
    );
    expect((await service.download(actor, command.commandId)).bytes).toEqual(
      bytes,
    );
    expect(JSON.stringify(await service.list(actor))).not.toContain(
      "storage_key",
    );
    expect(JSON.stringify(await service.list(actor))).not.toContain(directory);
    await expect(
      service.upload(actor, { ...command, name: "Different" }),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_COMMAND_CONFLICT" });
    await expect(
      service.upload(actor, upload({ documentId: command.commandId })),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_FILE_ALREADY_STORED" });
  });
  it("attaches bytes to an existing campaign catalog ID without changing the campaign selection", async () => {
    const actor = await fixture();
    await campaign(actor, "shared-existing");
    const result = await service.upload(
      actor,
      upload({ documentId: "shared-existing" }),
    );
    expect(result.document.id).toBe("shared-existing");
    expect(
      (await workspace.load(actor)).data.campaigns[0]?.documentIds,
    ).toEqual(["shared-existing"]);
    expect((await workspace.load(actor)).data.documents).toHaveLength(1);
    await expect(
      service.upload(actor, upload({ documentId: "missing" })),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_NOT_FOUND" });
  });
  it("requires explicit approval, AI campaign linkage and product scope, and fences revocation", async () => {
    const actor = await fixture();
    await campaign(actor, "shared");
    const { document } = await service.upload(
      actor,
      upload({ documentId: "shared" }),
    );
    const send = (campaignId = "campaign") =>
      uow.withActor(actor, (scope) =>
        service.loadForSendInScope(actor, scope, {
          libraryDocumentId: document.id,
          campaignId,
          ai: true,
        }),
      );
    expect(
      await uow.withActor(actor, (scope) =>
        listLibraryDocumentsForContext(scope, "campaign"),
      ),
    ).toEqual([]);
    await expect(send()).rejects.toMatchObject({
      code: "LOAN_LIBRARY_NOT_APPROVED",
    });
    await expect(
      service.approve(actor, document.id, {
        approvedForCustomerSharing: true,
        expectedSha256: "a".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_FILE_CHANGED" });
    const approved = await service.approve(actor, document.id, {
      approvedForCustomerSharing: true,
      expectedSha256: document.sha256,
    });
    expect(approved.document.approvedForCustomerSharing).toBe(true);
    expect((await send()).bytes).toEqual(bytes);
    expect(
      await uow.withActor(actor, (scope) =>
        listLibraryDocumentsForContext(scope, "campaign"),
      ),
    ).toMatchObject([{ id: "shared", sha256: document.sha256 }]);
    await expect(send("another-campaign")).rejects.toMatchObject({
      code: "LOAN_LIBRARY_CAMPAIGN_NOT_ALLOWED",
    });
    await admin.query(
      "UPDATE loan.documents SET payload=jsonb_set(payload,'{product}','\"Business loan\"') WHERE workspace_id=$1 AND id=$2",
      [actor.workspaceId, document.id],
    );
    await expect(send()).rejects.toMatchObject({
      code: "LOAN_LIBRARY_CAMPAIGN_NOT_ALLOWED",
    });
    expect(
      await uow.withActor(actor, (scope) =>
        listLibraryDocumentsForContext(scope, "campaign"),
      ),
    ).toEqual([]);
    await service.approve(actor, document.id, {
      approvedForCustomerSharing: false,
      expectedSha256: document.sha256,
    });
    await expect(send()).rejects.toMatchObject({
      code: "LOAN_LIBRARY_NOT_APPROVED",
    });
    const audit = await admin.query(
      "SELECT approved FROM loan.library_document_approvals WHERE workspace_id=$1 ORDER BY created_at",
      [actor.workspaceId],
    );
    expect(audit.rows).toEqual([{ approved: true }, { approved: false }]);
  });
  it("keeps internal references unshareable and does not expose another workspace's files", async () => {
    const actor = await fixture();
    const other = await fixture();
    const { document } = await service.upload(
      actor,
      upload({ purpose: "Agent reference" }),
    );
    await expect(
      service.approve(actor, document.id, {
        approvedForCustomerSharing: true,
        expectedSha256: document.sha256,
      }),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_NOT_APPROVED" });
    expect(await service.list(other)).toEqual({ documents: [] });
    await expect(service.download(other, document.id)).rejects.toMatchObject({
      code: "LOAN_LIBRARY_NOT_FOUND",
    });
    await expect(
      service.approve(other, document.id, {
        approvedForCustomerSharing: true,
        expectedSha256: document.sha256,
      }),
    ).rejects.toMatchObject({ code: "LOAN_LIBRARY_NOT_FOUND" });
    expect(
      (
        await sql`SELECT * FROM loan.library_document_files`.execute(
          database.database,
        )
      ).rows,
    ).toEqual([]);
    await expect(
      uow.withActor(other, (scope) =>
        sql`INSERT INTO loan.library_document_approvals(workspace_id,approval_id,document_id,approved,sha256,principal_id) VALUES(${actor.workspaceId}::uuid,${randomUUID()}::uuid,${document.id},true,${document.sha256},${principal}::uuid)`.execute(
          tenantDatabase(scope),
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });
  it("checks revoked membership, rejects disguised file content and prevents mutation of immutable byte identity", async () => {
    const actor = await fixture();
    expect(() =>
      service.upload(
        actor,
        upload({ contentBase64: Buffer.from("not a PDF").toString("base64") }),
      ),
    ).toThrow("Choose a valid PDF");
    expect(await service.list(actor)).toEqual({ documents: [] });
    const { document } = await service.upload(actor, upload());
    await expect(
      uow.withActor(actor, (scope) =>
        sql`UPDATE loan.library_document_files SET sha256=${"b".repeat(64)} WHERE workspace_id=${actor.workspaceId}::uuid AND document_id=${document.id}`.execute(
          tenantDatabase(scope),
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions_version=permissions_version+1 WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await expect(service.download(actor, document.id)).rejects.toMatchObject({
      code: "LOAN_LIBRARY_FORBIDDEN",
    });
  });
});
async function fixture(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Library test')",
    [id, `library-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write'])",
    [id, principal],
  );
  return {
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "API_KEY",
    membershipRole: "OWNER",
    grantedPermissions: ["loan:read", "loan:write"],
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  };
}
async function campaign(actor: ActorContext, documentId: string) {
  const data = createEmptyLoanWorkspaceData();
  data.documents.push({
    id: documentId,
    name: "Checklist",
    product: "Home loan",
    purpose: "Customer handout",
    size: "Reference",
    updatedAt: new Date().toISOString(),
  });
  data.agents.push({
    id: "agent",
    name: "Agent",
    role: "Loan",
    initials: "A",
    active: true,
    languages: ["English"],
    handoff: "Advisor",
  });
  data.templates.push({
    id: "template",
    name: "Template",
    language: "English",
    category: "Utility",
    status: "Approved",
    body: "Hello",
  });
  data.funnels.push({
    id: "funnel",
    name: "Funnel",
    product: "Home loan",
    stages: ["New enquiry", "Closed"],
  });
  data.campaigns.push({
    id: "campaign",
    name: "Home loans",
    product: "Home loan",
    objective: "Help",
    status: "Active",
    agentId: "agent",
    owner: "Advisor",
    audience: "Imported",
    leads: [],
    documentIds: [documentId],
    funnelId: "funnel",
    templateId: "template",
    schedule: "Now",
    createdAt: new Date().toISOString(),
  });
  await workspace.save(actor, { expectedRevision: 0, data });
}
