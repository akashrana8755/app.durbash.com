import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { PostgresLoanDocumentExtractionService } from "./postgres-loan-document-extraction-service.js";
import {
  PostgresLoanDocumentService,
  listForContext,
} from "./postgres-loan-document-service.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "./postgres-loan-whatsapp-service.js";
import type {
  LoanDocumentExtractionResult,
  LoanPrivateFileStore,
} from "../loan-documents/contracts.js";
import { loadTestConfig } from "../testing/test-environment.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
const pdf = Buffer.from("%PDF-1.4\nFictional salary proof\n%%EOF");
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const files = new Map<string, Uint8Array>();
const store: LoanPrivateFileStore = {
  put: async (workspace, id, bytes) => {
    const key = `${workspace}/${id}`;
    files.set(key, bytes);
    return { key, sha256: sha(bytes), byteSize: bytes.byteLength };
  },
  read: async (workspace, key) => {
    if (!key.startsWith(`${workspace}/`) || !files.has(key))
      throw new Error("file unavailable");
    return files.get(key)!;
  },
};
let database: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let whatsapp: PostgresLoanWhatsappService;
let documents: PostgresLoanDocumentService;
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','document-extraction-test',$1::text,'Extraction test')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "loan-extraction-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  uow = new PostgresTenantUnitOfWork(database);
  whatsapp = new PostgresLoanWhatsappService(uow);
  documents = new PostgresLoanDocumentService(uow, store, {
    download: async () => pdf,
  });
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
});
const validResult = (): LoanDocumentExtractionResult => ({
  provider: "native-test",
  providerVersion: "native-test-v1",
  pages: [
    {
      pageNumber: 1,
      text: "SAMPLE ONLY\nGross salary INR 90000\nNet salary INR 78000",
      confidence: null,
    },
  ],
  fields: [
    {
      label: "Gross salary",
      value: "INR 90000",
      pageNumber: 1,
      confidence: null,
    },
    {
      label: "Net salary",
      value: "INR 78000",
      pageNumber: 1,
      confidence: null,
    },
  ],
  warnings: [],
});

describe("durable private-document extraction", () => {
  it("extracts asynchronously once across worker recreation, preserves raw labels/provenance and never verifies", async () => {
    const f = await fixture();
    const upload = await uploaded(f.actor);
    expect(f.extract).not.toHaveBeenCalled();
    expect((await f.worker().tick(f.actor)).extracted).toBe(1);
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(1);
    const attachment = (await documents.listForLead(f.actor, "lead-a"))[0]!;
    expect(attachment).toMatchObject({
      verified: false,
      extractionStatus: "SUCCEEDED",
      extractedText:
        "[Page 1]\nSAMPLE ONLY\nGross salary INR 90000\nNet salary INR 78000",
      extraction: {
        status: "EXTRACTED",
        provider: "native-test",
        providerVersion: "native-test-v1",
        attempts: 1,
        sha256: sha(pdf),
        fields: validResult().fields,
        retryable: false,
      },
    });
    const context = await uow.withActor(f.actor, (scope) =>
      listForContext(scope, upload.identity!),
    );
    expect(context[0]?.extraction?.fields[0]?.label).toBe("Gross salary");
    expect(context[0]?.extractedText).toContain("[Page 1]");
    const rows = await admin.query(
      "SELECT attempts,contact_id,campaign_id,lead_id,inbound_message_id,result FROM loan.document_extraction_jobs WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
    expect(rows.rows[0]).toMatchObject({
      attempts: 1,
      contact_id: "contact",
      campaign_id: "campaign-a",
      lead_id: "lead-a",
      inbound_message_id: upload.inboundMessageId,
      result: validResult(),
    });
    const changed = new PostgresLoanDocumentExtractionService(
      uow,
      store,
      { provider: "other", version: "new-recipe", extract: f.extract },
      f.clock,
    );
    await changed.tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(1);
  });

  it("ignores unassigned uploads until human assignment", async () => {
    const f = await fixture(false);
    await uploaded(f.actor);
    expect((await f.worker().tick(f.actor)).discovered).toBe(0);
    expect(f.extract).not.toHaveBeenCalled();
    const pending = (await documents.listForContact(f.actor, "contact"))
      .attachments[0]!;
    await activate(f.actor, "a", "0");
    await documents.assignPending(f.actor, pending.id, {
      commandId: randomUUID(),
      expectedBindingVersion: "1",
      reason: "Fictional customer confirmed the home-loan document",
    });
    expect((await f.worker().tick(f.actor)).extracted).toBe(1);
  });

  it("pins completion to the original lead after an active campaign switch", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.extract.mockImplementation(async () => {
      entered();
      await gate;
      return validResult();
    });
    const run = f.worker().tick(f.actor);
    await started;
    await activate(f.actor, "b", "1");
    release();
    await run;
    expect((await documents.listForLead(f.actor, "lead-a"))[0]).toMatchObject({
      leadId: "lead-a",
      campaignId: "campaign-a",
      extractionStatus: "SUCCEEDED",
      verified: false,
    });
    expect(await documents.listForLead(f.actor, "lead-b")).toEqual([]);
  });

  it("defers discovery and result publication during a response, then publishes cached OCR after restart without another attempt", async () => {
    const f = await fixture();
    const upload = await uploaded(f.actor);
    await responseLease(f.actor, upload.admissionId);
    expect((await f.worker().tick(f.actor)).discovered).toBe(0);
    expect(f.extract).not.toHaveBeenCalled();
    await clearResponseLease(f.actor);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.extract.mockImplementation(async () => {
      entered();
      await gate;
      return validResult();
    });
    const run = f.worker().tick(f.actor);
    await started;
    await responseLease(f.actor, upload.admissionId);
    const before = await documents.listForLead(f.actor, "lead-a");
    const beforeRevision = await workspaceRevision(f.actor);
    release();
    expect((await run).processed).toBe(0);
    expect(await documents.listForLead(f.actor, "lead-a")).toEqual(before);
    expect(await workspaceRevision(f.actor)).toBe(beforeRevision);
    const cached = await admin.query(
      "SELECT status,result FROM loan.document_extraction_attempts WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
    expect(cached.rows[0]).toMatchObject({
      status: "EXTRACTED",
      result: { status: "EXTRACTED", result: validResult(), retryable: false },
    });
    f.now += 300_000; // An expired extraction lease must not spend another OCR attempt.
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(await documents.listForLead(f.actor, "lead-a")).toEqual(before);
    await clearResponseLease(f.actor);
    expect((await f.worker().tick(f.actor)).extracted).toBe(1);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect((await documents.listForLead(f.actor, "lead-a"))[0]).toMatchObject({
      extractionStatus: "SUCCEEDED",
      extraction: { attempts: 1, status: "EXTRACTED" },
    });
    expect(await workspaceRevision(f.actor)).toBe(beforeRevision);
  });

  it("does not invalidate an unrelated contact's response via aggregate revision", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    // This isolated fixture owns the other contact; no active campaign is needed
    // to test the workspace-level response revision fence.
    const snapshot = await new PostgresLoanWorkspaceService(uow).load(f.actor);
    snapshot.data.contacts.push({
      ...snapshot.data.contacts[0]!,
      id: "other-contact",
      phone: "+919000000098",
    });
    await new PostgresLoanWorkspaceService(uow).save(f.actor, {
      expectedRevision: snapshot.revision,
      data: snapshot.data,
    });
    const messageId = randomUUID();
    const other = await whatsapp.admit(f.actor, {
      accountId: "test-account",
      providerMessageId: messageId,
      sender: "919000000098",
      text: "Other customer",
      occurredAt: new Date().toISOString(),
      payloadHash: sha(Buffer.from(messageId)),
    });
    await responseLease(f.actor, other.admissionId, "other-contact");
    const before = await workspaceRevision(f.actor);
    expect((await f.worker().tick(f.actor)).extracted).toBe(1);
    expect(await workspaceRevision(f.actor)).toBe(before);
  });

  it.each([
    { ...validResult(), warnings: ["PARTIAL_EXTRACTION"] },
    {
      ...validResult(),
      pages: [
        ...validResult().pages,
        { pageNumber: 2, text: "", confidence: null },
      ],
    },
    {
      ...validResult(),
      fields: [
        { label: "Salary", value: "90000", pageNumber: 1, confidence: 0.6 },
      ],
    },
  ])(
    "withholds partial, blank-page or low-confidence extraction from automatic CRM evidence",
    async (result) => {
      const f = await fixture();
      await uploaded(f.actor);
      f.extract.mockResolvedValue(result);
      expect((await f.worker().tick(f.actor)).needsReview).toBe(1);
      await f.worker().tick(f.actor);
      expect(f.extract).toHaveBeenCalledTimes(1);
      const attachment = (await documents.listForLead(f.actor, "lead-a"))[0]!;
      expect(attachment.extractionStatus).toBe("NOT_ATTEMPTED");
      expect(attachment.extractedText).toBeUndefined();
      expect(attachment.extraction).toMatchObject({
        status: "NEEDS_REVIEW",
        retryable: true,
        fields: result.fields,
      });
    },
  );

  it("retries transient failures with backoff and stops after three attempts", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    f.extract.mockRejectedValue(
      Object.assign(
        new Error("private provider diagnostic must never escape"),
        { code: "EXTRACTION_PROVIDER_UNAVAILABLE", retryable: true },
      ),
    );
    expect((await f.worker().tick(f.actor)).retried).toBe(1);
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(1);
    f.now += 30_000;
    expect((await f.worker().tick(f.actor)).retried).toBe(1);
    f.now += 60_000;
    expect((await f.worker().tick(f.actor)).failed).toBe(1);
    f.now += 3600_000;
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(3);
    const metadata = (await documents.listForLead(f.actor, "lead-a"))[0]!
      .extraction!;
    expect(metadata).toMatchObject({
      status: "FAILED",
      attempts: 3,
      retryable: false,
      errorCode: "EXTRACTION_PROVIDER_UNAVAILABLE",
    });
    expect(JSON.stringify(metadata)).not.toContain("private provider");
  });

  it("replays human retry commands once, checks source hash/tenant/role and clears old review text", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    f.extract.mockResolvedValue({ ...validResult(), needsReview: true });
    await f.worker().tick(f.actor);
    const before = (await documents.listForLead(f.actor, "lead-a"))[0]!;
    const command = { commandId: randomUUID(), expectedSha256: sha(pdf) };
    await expect(
      f.worker().retry(f.actor, before.id, {
        ...command,
        expectedSha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({
      code: "LOAN_DOCUMENT_EXTRACTION_SOURCE_CHANGED",
    });
    await expect(
      f
        .worker()
        .retry(
          { ...f.actor, authenticationMethod: "WEBHOOK" },
          before.id,
          command,
        ),
    ).rejects.toMatchObject({ code: "LOAN_DOCUMENT_EXTRACTION_FORBIDDEN" });
    const other = await fixture();
    await expect(
      other.worker().retry(other.actor, before.id, command),
    ).rejects.toMatchObject({ code: "LOAN_DOCUMENT_EXTRACTION_NOT_FOUND" });
    const queued = await f.worker().retry(f.actor, before.id, command);
    expect(queued).toMatchObject({
      extraction: {
        status: "QUEUED",
        preview: "",
        pages: [],
        fields: [],
        attempts: 1,
      },
    });
    expect(await f.worker().retry(f.actor, before.id, command)).toEqual(queued);
    await expect(
      f.worker().retry(f.actor, before.id, { commandId: command.commandId }),
    ).rejects.toMatchObject({
      code: "LOAN_DOCUMENT_EXTRACTION_RETRY_CONFLICT",
    });
    f.extract.mockResolvedValue(validResult());
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(2);
    await f.worker().retry(f.actor, before.id, command);
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(2);
    await expect(
      f.worker().retry(f.actor, before.id, { commandId: randomUUID() }),
    ).rejects.toMatchObject({ code: "LOAN_DOCUMENT_EXTRACTION_NOT_RETRYABLE" });
  });

  it("recovers an expired lease after restart and fences the old provider result", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.extract.mockImplementationOnce(async () => {
      entered();
      await gate;
      return {
        ...validResult(),
        pages: [
          { pageNumber: 1, text: "Stale first attempt", confidence: null },
        ],
      };
    });
    const old = f.worker().tick(f.actor);
    await started;
    f.now += 1001;
    expect((await f.worker().tick(f.actor)).extracted).toBe(1);
    release();
    await old;
    expect(
      (await documents.listForLead(f.actor, "lead-a"))[0]!.extractedText,
    ).not.toContain("Stale");
    const attempts = await admin.query(
      "SELECT status FROM loan.document_extraction_attempts WHERE workspace_id=$1 ORDER BY attempt",
      [f.actor.workspaceId],
    );
    expect(attempts.rows).toEqual([
      { status: "ABANDONED" },
      { status: "EXTRACTED" },
    ]);
  });

  it("never sends wrong-hash bytes to a provider and scopes concurrent claims", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    const attachment = (await documents.listForLead(f.actor, "lead-a"))[0]!;
    files.set(
      `${f.actor.workspaceId}/${attachment.id}`,
      Buffer.from("%PDF-1.4\nChanged\n%%EOF"),
    );
    await Promise.all([f.worker().tick(f.actor), f.worker().tick(f.actor)]);
    expect(f.extract).not.toHaveBeenCalled();
    expect(
      (await documents.listForLead(f.actor, "lead-a"))[0]!.extraction,
    ).toMatchObject({
      status: "FAILED",
      errorCode: "FILE_HASH_MISMATCH",
      retryable: false,
    });
  });

  it("keeps full bounded results privately but caps page-labelled context/review previews", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    const text = "A".repeat(15000);
    f.extract.mockResolvedValue({
      ...validResult(),
      pages: [{ pageNumber: 1, text, confidence: null }],
    });
    await f.worker().tick(f.actor);
    const attachment = (await documents.listForLead(f.actor, "lead-a"))[0]!;
    expect(attachment.extractedText).toHaveLength(12000);
    expect(attachment.extractedText).toMatch(/^\[Page 1\]/);
    expect(attachment.extraction!.pages[0]!.text).toHaveLength(12000);
    const row = await admin.query<{ length: number }>(
      "SELECT length(result->'pages'->0->>'text') AS length FROM loan.document_extraction_jobs WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
    expect(row.rows[0]?.length).toBe(15000);
  });

  it("discovers legacy unsupported documents once and keeps OCR-disabled outcomes unsupported", async () => {
    const f = await fixture();
    await uploaded(f.actor);
    f.extract.mockRejectedValue(
      Object.assign(new Error("disabled"), {
        code: "EXTRACTION_OCR_NOT_CONFIGURED",
        retryable: false,
      }),
    );
    expect((await f.worker().tick(f.actor)).unsupported).toBe(1);
    await f.worker().tick(f.actor);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect((await documents.listForLead(f.actor, "lead-a"))[0]).toMatchObject({
      extractionStatus: "UNSUPPORTED",
      extraction: { status: "UNSUPPORTED" },
      verified: false,
    });
  });
});

async function workspaceRevision(actor: ActorContext) {
  return (
    await admin.query<{ revision: string }>(
      "SELECT revision::text FROM loan.workspaces WHERE workspace_id=$1",
      [actor.workspaceId],
    )
  ).rows[0]?.revision;
}
async function responseLease(
  actor: ActorContext,
  admissionId: string,
  contactId = "contact",
) {
  const turnId = randomUUID();
  const turn = await admin.query<{ turn_id: string }>(
    "INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,admission_id) DO UPDATE SET updated_at=clock_timestamp() RETURNING turn_id",
    [actor.workspaceId, turnId, admissionId, contactId],
  );
  await admin.query(
    "INSERT INTO loan.response_contact_locks(workspace_id,contact_id,turn_id,processing_token,lease_until) VALUES($1,$2,$3,$4,clock_timestamp()+interval '4 minutes') ON CONFLICT(workspace_id,contact_id) DO UPDATE SET turn_id=excluded.turn_id,processing_token=excluded.processing_token,lease_until=excluded.lease_until",
    [actor.workspaceId, contactId, turn.rows[0]!.turn_id, randomUUID()],
  );
}
async function clearResponseLease(actor: ActorContext) {
  await admin.query(
    "UPDATE loan.response_contact_locks SET turn_id=NULL,processing_token=NULL,lease_until=NULL WHERE workspace_id=$1",
    [actor.workspaceId],
  );
}

async function uploaded(actor: ActorContext) {
  const id = randomUUID();
  const admission = await whatsapp.admit(actor, {
    accountId: "test-account",
    providerMessageId: id,
    sender: "919000000099",
    text: "Fictional income document",
    occurredAt: new Date().toISOString(),
    payloadHash: sha(Buffer.from(id)),
    media: {
      id,
      mimeType: "application/pdf",
      fileName: "sample-income.pdf",
      sha256: sha(pdf),
    },
  });
  await documents.processAdmission(actor, admission.admissionId);
  return admission;
}
async function activate(actor: ActorContext, suffix: string, expected: string) {
  return whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "contact",
    campaignId: `campaign-${suffix}`,
    leadId: `lead-${suffix}`,
    expectedBindingVersion: expected,
  });
}
async function fixture(active = true) {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Extraction test')",
    [id, `extraction-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write'])",
    [id, principal],
  );
  const actor: ActorContext = {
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
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts: [
      {
        id: "contact",
        name: "Fictional OCR customer",
        phone: "+919000000099",
        city: "Pune",
        language: "English",
        group: "Test",
        consent: "Opted in",
        owner: "Advisor",
      },
    ],
    agents: [
      {
        id: "agent",
        name: "Test",
        role: "Loan",
        initials: "T",
        active: true,
        languages: ["English"],
        handoff: "Advisor",
      },
    ],
    templates: [
      {
        id: "template",
        name: "test",
        language: "English",
        category: "Utility",
        status: "Approved",
        body: "Test",
      },
    ],
    funnels: [
      {
        id: "funnel",
        name: "test",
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
      lender: "Sample",
      documents: [],
    })),
    campaigns: ["a", "b"].map((suffix) => ({
      id: `campaign-${suffix}`,
      name: `test-${suffix}`,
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
      createdAt: new Date().toISOString(),
    })),
  };
  await new PostgresLoanWorkspaceService(uow).save(actor, {
    expectedRevision: 0,
    data,
  });
  if (active) await activate(actor, "a", "0");
  const f = {
    actor,
    now: Date.now(),
    clock: { now: () => new Date(f.now) },
    extract: vi.fn(async (): Promise<LoanDocumentExtractionResult> =>
      validResult(),
    ),
    worker: () =>
      new PostgresLoanDocumentExtractionService(
        uow,
        store,
        { provider: "test", version: "test-v1", extract: f.extract },
        f.clock,
        { leaseMs: 1000 },
      ),
  };
  return f;
}
