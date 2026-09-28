import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import {
  principalId,
  workspaceId,
  requestId,
  traceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { LocalLoanPrivateFileStore } from "../loan-documents/private-file-store.js";
import type { LoanMediaProvider } from "../loan-documents/contracts.js";
import {
  verifyWhatsappWebhook,
  type VerifiedWhatsappMessage,
} from "../loan-whatsapp/webhook.js";
import { LocalWhapMediaProvider } from "../loan-documents/local-media-provider.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "./postgres-loan-whatsapp-service.js";
import {
  PostgresLoanDocumentService,
  captureLoanAttachment,
} from "./postgres-loan-document-service.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
const pdf = Buffer.from("%PDF-1.4\nSynthetic salary document\n%%EOF");
let connection: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let whatsapp: PostgresLoanWhatsappService;
let directory: string;
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals (principal_id,principal_type,identity_provider,external_subject,display_name) VALUES ($1::uuid,'HUMAN','loan-document-test',$1::text,'Document test')",
    [principal],
  );
  connection = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 4,
    applicationName: "loan-documents-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(connection);
  whatsapp = new PostgresLoanWhatsappService(uow);
  directory = await mkdtemp("/private/tmp/loan-documents-pg-");
});
afterAll(async () => {
  await connection?.destroy();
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
function documents(
  provider: LoanMediaProvider = { download: async () => pdf },
) {
  return new PostgresLoanDocumentService(
    uow,
    new LocalLoanPrivateFileStore(directory),
    provider,
  );
}
function message(): VerifiedWhatsappMessage {
  const id = randomUUID();
  return {
    accountId: "test-account",
    providerMessageId: `wamid.${id}`,
    sender: "919000000001",
    text: "My salary slip",
    occurredAt: "2026-09-25T12:00:00.000Z",
    payloadHash: createHash("sha256").update(id).digest("hex"),
    media: {
      id,
      mimeType: "application/pdf",
      fileName: "salary.pdf",
      sha256: createHash("sha256").update(pdf).digest("hex"),
    },
  };
}
async function admit(actor: ActorContext, input = message(), mismatch = false) {
  const admitted = await whatsapp.admit(actor, input);
  await uow.withActor(actor, (scope) =>
    captureLoanAttachment(
      scope,
      {
        admissionId: admitted.admissionId,
        contactId: "contact",
        inboundMessageId: admitted.inboundMessageId,
        campaignId: admitted.identity?.campaignId ?? null,
        leadId: admitted.identity?.leadId ?? null,
        bindingVersion: admitted.identity?.bindingVersion ?? null,
        topicMismatch: mismatch,
      },
      input,
    ),
  );
  return admitted;
}
describe("private lead document ingestion", () => {
  it("keeps an explicit different-loan caption pending through the actual admission capture", async () => {
    const actor = await fixture();
    await activate(actor, "a", "0");
    const input = { ...message(), text: "यह पर्सनल लोन के लिए है" };
    const admitted = await whatsapp.admit(actor, input);
    const service = documents();
    await service.processAdmission(actor, admitted.admissionId);
    const pending = (await service.listForContact(actor, "contact"))
      .attachments;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      status: "PENDING_ASSIGNMENT",
      leadId: null,
      campaignId: null,
      byteSize: pdf.byteLength,
    });
    expect(await service.listForLead(actor, "lead-a")).toEqual([]);
  });
  it("lets a human explicitly assign a stored pending document to the current lead and replays without retargeting", async () => {
    const actor = await fixture();
    const admitted = await admit(actor);
    const service = documents();
    await service.processAdmission(actor, admitted.admissionId);
    const before = await service.listForContact(actor, "contact");
    expect(before.activeBinding).toBeNull();
    const pending = before.attachments[0]!;
    expect(pending.status).toBe("PENDING_ASSIGNMENT");
    await activate(actor, "a", "0");
    expect(
      (await service.listForContact(actor, "contact")).activeBinding,
    ).toEqual({
      leadId: "lead-a",
      campaignId: "campaign-a",
      bindingVersion: "1",
    });
    const command = {
      commandId: randomUUID(),
      expectedBindingVersion: "1",
      reason:
        "Customer confirmed this salary slip is for the current home loan.",
    };
    const assigned = await service.assignPending(actor, pending.id, command);
    expect(assigned).toMatchObject({
      leadId: "lead-a",
      campaignId: "campaign-a",
      status: "READY",
      verified: false,
    });
    await activate(actor, "b", "1");
    expect(await service.assignPending(actor, pending.id, command)).toEqual(
      assigned,
    );
    await expect(
      service.assignPending(actor, pending.id, {
        ...command,
        reason: "different reason",
      }),
    ).rejects.toMatchObject({ code: "LOAN_ATTACHMENT_ASSIGNMENT_CONFLICT" });
    await expect(
      service.assignPending(actor, pending.id, {
        ...command,
        commandId: randomUUID(),
        expectedBindingVersion: "2",
      }),
    ).rejects.toMatchObject({ code: "LOAN_ATTACHMENT_NOT_ASSIGNABLE" });
    const audit = await admin.query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM loan.attachment_assignments WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(audit.rows[0]?.n).toBe(1);
    const original = await admin.query<{
      campaign_id: string | null;
      lead_id: string | null;
    }>(
      "SELECT campaign_id,lead_id FROM loan.whatsapp_admissions WHERE workspace_id=$1 AND admission_id=$2",
      [actor.workspaceId, admitted.admissionId],
    );
    expect(original.rows[0]).toEqual({ campaign_id: null, lead_id: null });
  });
  it("rejects pending assignment when binding changed, file is unavailable, actor is a webhook, or current permission was revoked", async () => {
    const actor = await fixture();
    const admitted = await admit(actor);
    const service = documents();
    const pending = (await service.listForContact(actor, "contact"))
      .attachments[0]!;
    await activate(actor, "a", "0");
    const command = {
      commandId: randomUUID(),
      expectedBindingVersion: "1",
      reason: "Customer confirmed",
    };
    await expect(
      service.assignPending(actor, pending.id, command),
    ).rejects.toMatchObject({ code: "LOAN_ATTACHMENT_NOT_ASSIGNABLE" });
    await service.processAdmission(actor, admitted.admissionId);
    await expect(
      service.assignPending(
        { ...actor, authenticationMethod: "WEBHOOK" },
        pending.id,
        command,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await activate(actor, "b", "1");
    await expect(
      service.assignPending(actor, pending.id, command),
    ).rejects.toMatchObject({ code: "LOAN_ATTACHMENT_STALE_BINDING" });
    await admin.query(
      "UPDATE iam.workspace_memberships SET permissions=ARRAY['loan:read']::text[] WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await expect(
      service.assignPending(actor, pending.id, {
        ...command,
        expectedBindingVersion: "2",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      (await service.listForContact(actor, "contact")).attachments[0]?.status,
    ).toBe("PENDING_ASSIGNMENT");
  });
  it("serializes competing human assignments and prevents tenant-crossing assignment", async () => {
    const actor = await fixture();
    const foreign = await fixture();
    const admitted = await admit(actor);
    const service = documents();
    await service.processAdmission(actor, admitted.admissionId);
    await activate(actor, "a", "0");
    const pending = (await service.listForContact(actor, "contact"))
      .attachments[0]!;
    const command = {
      expectedBindingVersion: "1",
      reason: "Customer confirmation recorded",
    };
    await expect(
      service.assignPending(foreign, pending.id, {
        ...command,
        commandId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "LOAN_DOCUMENT_NOT_FOUND" });
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        service.assignPending(actor, pending.id, {
          ...command,
          commandId: randomUUID(),
        }),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
  });
  it("connects the real Whap UI upload and signed native bridge to PostgreSQL admission and private media retrieval", async () => {
    const actor = await fixture();
    await activate(actor, "a", "0");
    const modulePath = pathToFileURL(
      resolve(process.cwd(), "../../scripts/whap-ui/server.mjs"),
    ).href;
    const { createWhapUiServer } = (await import(modulePath)) as {
      createWhapUiServer: (options: Record<string, unknown>) => Server;
    };
    const secret = "loan-document-bridge-integration-secret-32-bytes";
    let recordedAdmission: string | undefined;
    let callbackError: unknown;
    const callback = createServer((request, response) => {
      void (async () => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request)
            chunks.push(Buffer.from(chunk as Uint8Array));
          const signature = request.headers["x-hub-signature-256"];
          const message = verifyWhatsappWebhook({
            rawBody: Buffer.concat(chunks),
            secret,
            signature: typeof signature === "string" ? signature : undefined,
          })[0]!;
          const admission = await admit(actor, message);
          recordedAdmission = admission.admissionId;
          await documentService.processAdmission(actor, admission.admissionId);
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{}");
        } catch (error) {
          callbackError = error;
          response.writeHead(500);
          response.end();
        }
      })();
    });
    callback.listen(0, "127.0.0.1");
    await once(callback, "listening");
    const callbackPort = (callback.address() as { port: number }).port;
    const uploadDirectory = await mkdtemp("/private/tmp/loan-document-upload-");
    const ui = createWhapUiServer({
      uploadsDir: uploadDirectory,
      mediaWebhookUrl: `http://127.0.0.1:${callbackPort}/webhooks/loan-whatsapp/whap`,
      mediaWebhookSecret: secret,
    });
    ui.listen(0, "127.0.0.1");
    await once(ui, "listening");
    const origin = `http://127.0.0.1:${(ui.address() as { port: number }).port}`;
    const documentService = documents(
      new LocalWhapMediaProvider(origin, ["test-account"]),
    );
    try {
      const upload = await fetch(
        `${origin}/api/attachments?from=919000000001&to=test-account`,
        {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "x-file-name": "salary.pdf",
            "x-file-type": "application/pdf",
          },
          body: pdf,
        },
      );
      expect(upload.status).toBe(201);
      const uploaded = (await upload.json()) as { attachment: { id: string } };
      const send = async () =>
        fetch(`${origin}/api/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            from: "919000000001",
            to: "test-account",
            text: "My salary slip",
            attachmentId: uploaded.attachment.id,
          }),
        });
      expect((await send()).status).toBe(200);
      expect(callbackError).toBeUndefined();
      expect(recordedAdmission).toBeTruthy();
      expect((await send()).status).toBe(200);
      const saved = await documentService.listForLead(actor, "lead-a");
      expect(saved).toHaveLength(1);
      expect(saved[0]?.status).toBe("READY");
      expect(
        (await documentService.download(actor, saved[0]!.id)).bytes,
      ).toEqual(pdf);
      const counts = await admin.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM loan.messages WHERE workspace_id=$1",
        [actor.workspaceId],
      );
      expect(counts.rows[0]!.n).toBe(1);
    } finally {
      await Promise.all(
        [ui, callback].map(
          (server) =>
            new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
              server.closeAllConnections();
            }),
        ),
      );
      await rm(uploadDirectory, { recursive: true, force: true });
    }
  });
  it("pins documents to the admission lead across campaign switches and deduplicates retries", async () => {
    const actor = await fixture();
    await activate(actor, "a", "0");
    const input = message();
    const admitted = await admit(actor, input);
    let downloadCount = 0;
    const service = documents({
      download: async () => {
        downloadCount++;
        await activate(actor, "b", "1");
        return pdf;
      },
    });
    await service.processAdmission(actor, admitted.admissionId);
    await admit(actor, input);
    await service.processAdmission(actor, admitted.admissionId);
    const saved = await service.listForLead(actor, "lead-a");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      status: "READY",
      campaignId: "campaign-a",
      leadId: "lead-a",
      verified: false,
      extractionStatus: "UNSUPPORTED",
    });
    expect(await service.listForLead(actor, "lead-b")).toEqual([]);
    expect(downloadCount).toBe(1);
    expect((await service.download(actor, saved[0]!.id)).bytes).toEqual(pdf);
  });
  it("retains unassigned documents privately without guessing a campaign", async () => {
    const actor = await fixture();
    const admitted = await admit(actor);
    const service = documents();
    await service.processAdmission(actor, admitted.admissionId);
    const row = (
      await admin.query<{
        attachment_id: string;
        status: string;
        lead_id: string | null;
        storage_key: string | null;
      }>(
        "SELECT attachment_id,status,lead_id,storage_key FROM loan.lead_attachments WHERE workspace_id=$1",
        [actor.workspaceId],
      )
    ).rows[0]!;
    expect(row).toMatchObject({ status: "PENDING_ASSIGNMENT", lead_id: null });
    expect(row.storage_key).toBeTruthy();
    expect(await service.listForLead(actor, "lead-a")).toEqual([]);
    expect((await service.download(actor, row.attachment_id)).bytes).toEqual(
      pdf,
    );
  });
  it("does not mark failed downloads or invalid files received, and supports retry", async () => {
    const actor = await fixture();
    await activate(actor, "a", "0");
    const admitted = await admit(actor);
    const provider = {
      download: vi
        .fn()
        .mockResolvedValueOnce(Buffer.from("not a PDF"))
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue(pdf),
    };
    const service = documents(provider);
    await service.processAdmission(actor, admitted.admissionId);
    expect((await service.listForLead(actor, "lead-a"))[0]?.status).toBe(
      "FAILED",
    );
    await service.processAdmission(actor, admitted.admissionId);
    expect(
      (await service.listForLead(actor, "lead-a"))[0]?.byteSize,
    ).toBeNull();
    await service.processAdmission(actor, admitted.admissionId);
    expect((await service.listForLead(actor, "lead-a"))[0]?.status).toBe(
      "READY",
    );
  });
  it("enforces tenant ownership, permissions, and protects verification at the database boundary", async () => {
    const actor = await fixture();
    const foreign = await fixture();
    await activate(actor, "a", "0");
    const admitted = await admit(actor);
    const service = documents();
    await service.processAdmission(actor, admitted.admissionId);
    const saved = (await service.listForLead(actor, "lead-a"))[0]!;
    expect(await service.listForLead(foreign, "lead-a")).toEqual([]);
    await expect(service.download(foreign, saved.id)).rejects.toMatchObject({
      code: "LOAN_DOCUMENT_NOT_FOUND",
    });
    await expect(
      service.download({ ...actor, grantedPermissions: [] }, saved.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const client = new pg.Client({ connectionString: config.database.url });
    await client.connect();
    try {
      await expect(
        client.query(
          "UPDATE loan.lead_attachments SET verified=true WHERE workspace_id=$1 AND attachment_id=$2",
          [actor.workspaceId, saved.id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.end();
    }
  });
});
async function activate(
  actor: ActorContext,
  suffix: string,
  expectedBindingVersion: string,
) {
  return whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "contact",
    campaignId: `campaign-${suffix}`,
    leadId: `lead-${suffix}`,
    expectedBindingVersion,
  });
}
async function fixture(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces (workspace_id,slug,display_name) VALUES ($1,$2,'Document test')",
    [id, `documents-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write']::text[])",
    [id, principal],
  );
  const actor: ActorContext = {
    workspaceId: id,
    principalId: principal,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
    principalType: "HUMAN",
    authenticationMethod: "API_KEY",
    membershipRole: "OWNER",
    grantedPermissions: ["loan:read", "loan:write"],
    permissionsVersion: 1,
  };
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts: [
      {
        id: "contact",
        name: "Rahul",
        phone: "9000000001",
        city: "Delhi",
        language: "Hindi",
        group: "Test",
        consent: "Opted in",
        owner: "Advisor",
      },
    ],
    agents: [
      {
        id: "agent",
        name: "Loan advisor",
        role: "Advisor",
        initials: "LA",
        active: true,
        languages: ["Hindi"],
        handoff: "Advisor",
      },
    ],
    templates: [
      {
        id: "template",
        name: "Hello",
        language: "Hindi",
        category: "Utility",
        status: "Approved",
        body: "Hello",
      },
    ],
    funnels: [
      {
        id: "funnel",
        name: "Loan",
        product: "Home loan",
        stages: ["New enquiry"],
      },
    ],
    applications: ["a", "b"].map((suffix) => ({
      id: `lead-${suffix}`,
      contactId: "contact",
      product: "Home loan",
      amount: 100,
      stage: "New enquiry",
      lender: "Unknown",
      documents: [],
    })),
    campaigns: ["a", "b"].map((suffix) => ({
      id: `campaign-${suffix}`,
      name: suffix,
      product: "Home loan",
      objective: "Test",
      status: "Active",
      agentId: "agent",
      owner: "Advisor",
      audience: "Test",
      leads: [
        {
          contactId: "contact",
          applicationId: `lead-${suffix}`,
          delivery: "Pending",
          replied: false,
        },
      ],
      documentIds: [],
      funnelId: "funnel",
      templateId: "template",
      schedule: "Now",
      createdAt: "2026-09-25T00:00:00.000Z",
    })),
  };
  await new PostgresLoanWorkspaceService(uow).save(actor, {
    expectedRevision: 0,
    data,
  });
  return actor;
}
