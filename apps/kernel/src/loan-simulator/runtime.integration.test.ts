import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { PostgresLoanSimulatorService } from "../composition/postgres-loan-simulator-service.js";
import { PostgresLoanContextService } from "../composition/postgres-loan-context-service.js";
import { PostgresLoanResponseService } from "../composition/postgres-loan-response-service.js";
import { PostgresLoanToolService } from "../composition/postgres-loan-tool-service.js";
import { PostgresLoanDocumentService } from "../composition/postgres-loan-document-service.js";
import { PostgresLoanDocumentExtractionService } from "../composition/postgres-loan-document-extraction-service.js";
import { PostgresLoanOutboundService } from "../composition/postgres-loan-outbound-service.js";
import { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import type { LoanPrivateFileStore } from "../loan-documents/contracts.js";
import type { LoanContextPackage } from "../loan-context/types.js";
import type { LoanTurnOutput } from "../loan-tools/contracts.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
let database: PostgresConnection,
  uow: PostgresTenantUnitOfWork,
  workspace: PostgresLoanWorkspaceService,
  simulator: PostgresLoanSimulatorService,
  whatsapp: PostgresLoanWhatsappService;
const stored = new Map<string, Uint8Array>();
const files: LoanPrivateFileStore = {
  put: async (workspaceId, id, bytes) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const key = `${id}-${sha256}.bin`;
    stored.set(`${workspaceId}:${key}`, bytes);
    return { key, sha256, byteSize: bytes.byteLength };
  },
  read: async (workspaceId, key) => {
    const bytes = stored.get(`${workspaceId}:${key}`);
    if (!bytes) throw new Error("Missing test file");
    return bytes;
  },
};
const clock = { now: () => new Date() },
  ids = { next: () => randomUUID() };
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','hosted-simulator-test',$1::text,'Test Owner')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 8,
    applicationName: "hosted-simulator-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 2000,
  });
  await database.assertRuntimeRole("durbash_app");
  uow = new PostgresTenantUnitOfWork(database);
  workspace = new PostgresLoanWorkspaceService(uow);
  simulator = new PostgresLoanSimulatorService(uow, files);
  whatsapp = new PostgresLoanWhatsappService(uow, (scope, message, campaign) =>
    simulator.assertAdmission(scope, message, campaign),
  );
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
async function ready(actor: ActorContext) {
  await simulator.enableCampaign(actor, "campaign-a");
  await whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "customer",
    campaignId: "campaign-a",
    leadId: "lead-a",
    expectedBindingVersion: "0",
  });
}
function pipeline(actor: ActorContext) {
  const context = new PostgresLoanContextService(
    uow,
    {
      search: async () => ({
        status: "EMPTY",
        matches: [],
        sourceFingerprint: "empty",
      }),
    },
    clock,
    ids,
    { enableTools: true },
  );
  const model = {
    generate: vi.fn(async (c: LoanContextPackage): Promise<LoanTurnOutput> => ({
      intent: {
        primary: "loan_enquiry",
        secondary: [],
        confidence: 0.8,
        evidenceMessageIds: [c.identity.inboundMessageId],
      },
      sentiment: {
        label: "POSITIVE",
        confidence: 0.9,
        evidenceMessageIds: [c.identity.inboundMessageId],
      },
      replyDraft: {
        text: "What loan amount do you need?",
        language: "en",
        evidenceRefs: [c.identity.inboundMessageId],
      },
      proposedActions: [],
    })),
  };
  const transport = simulator.transport(async () => actor);
  const tools = new PostgresLoanToolService(uow, clock, ids);
  const response = new PostgresLoanResponseService(
    uow,
    context,
    tools,
    model,
    transport,
    clock,
    ids,
  );
  const documents = new PostgresLoanDocumentService(uow, files, transport);
  return {
    model,
    documents,
    handler: new LoanWhatsappIncomingHandler(
      whatsapp,
      response,
      async () => actor,
      documents,
    ),
  };
}

describe("hosted Whap isolated simulation", () => {
  it("runs queued text through admission, actual context/tools/response and stores one reply across replay", async () => {
    const actor = await fixture();
    await ready(actor);
    const runtime = pipeline(actor);
    const input = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "I would like a home loan",
    };
    expect((await simulator.enqueue(actor, input)).state).toBe("PENDING");
    await simulator.tick(actor, runtime.handler);
    expect(await simulator.command(actor, input.commandId)).toMatchObject({
      state: "DONE",
      resultReason: "RESPONSE_SENT",
    });
    expect((await simulator.enqueue(actor, input)).state).toBe("DONE");
    await simulator.tick(actor, runtime.handler);
    expect(runtime.model.generate).toHaveBeenCalledTimes(1);
    const history = await simulator.listMessages(actor, { leadId: "lead-a" });
    expect(history.messages.map((m) => m.direction)).toEqual([
      "inbound",
      "outbound",
    ]);
    expect(history.messages[1]?.text).toBe("What loan amount do you need?");
    await expect(
      simulator.enqueue(actor, { ...input, text: "different" }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_COMMAND_CONFLICT" });
  });
  it("uses ordinary campaign launch with simulator transport without a network sender", async () => {
    const actor = await fixture();
    await simulator.enableCampaign(actor, "campaign-a");
    await admin.query(
      "UPDATE loan.campaigns SET payload=jsonb_set(payload,'{status}','\"Draft\"'::jsonb) WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    const sender = simulator.transport(async () => actor);
    const outbound = new PostgresLoanOutboundService(
      uow,
      whatsapp,
      sender,
      "unassigned",
      clock,
      undefined,
      {
        accountForCampaign: async (scope, id) => {
          const value = await simulator.accountForCampaign(scope, id);
          if (!value) throw new Error("Not enrolled");
          return value;
        },
      },
    );
    const input = { commandId: randomUUID(), campaignId: "campaign-a" };
    await outbound.launch(actor, input);
    await outbound.tickLaunches(actor, { limit: 5 });
    expect(await outbound.getLaunch(actor, input.commandId)).toMatchObject({
      status: "COMPLETE",
      results: [{ status: "SENT" }],
    });
    expect((await simulator.state(actor)).leads[0]?.active).toBe(true);
    expect(
      (await simulator.listMessages(actor, { leadId: "lead-a" })).messages,
    ).toHaveLength(1);
  });
  it("queues private PDF bytes, attaches once to the correct lead and schedules extraction", async () => {
    const actor = await fixture();
    await ready(actor);
    const runtime = pipeline(actor);
    const bytes = Buffer.from("%PDF-1.7\nFictional test only\n%%EOF");
    const input = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "My home-loan document",
      attachment: {
        fileName: "sample.pdf",
        mimeType: "application/pdf" as const,
        dataBase64: bytes.toString("base64"),
      },
    };
    await simulator.enqueue(actor, input);
    await simulator.tick(actor, runtime.handler);
    await simulator.enqueue(actor, input);
    expect((await simulator.command(actor, input.commandId)).state).toBe(
      "DONE",
    );
    const attachments = await runtime.documents.listForLead(actor, "lead-a");
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      status: "READY",
      campaignId: "campaign-a",
      leadId: "lead-a",
    });
    expect(
      Buffer.from(
        (await runtime.documents.download(actor, attachments[0]!.id)).bytes,
      ),
    ).toEqual(bytes);
    const history = await simulator.listMessages(actor, { leadId: "lead-a" });
    expect(history.messages[0]?.attachment?.url).toContain(
      "/api/v1/loan-documents/",
    );
    const extraction = new PostgresLoanDocumentExtractionService(
      uow,
      files,
      {
        provider: "native-test",
        version: "native-test-v1",
        extract: async () => ({
          provider: "native-test",
          providerVersion: "native-test-v1",
          pages: [
            { pageNumber: 1, text: "Fictional test only", confidence: null },
          ],
          fields: [],
          warnings: [],
        }),
      },
      clock,
    );
    expect((await extraction.tick(actor)).processed).toBe(1);
    const jobs = await admin.query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM loan.document_extraction_jobs WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(jobs.rows[0]!.n).toBe(1);
  });
  it("ignores a queued message when the active campaign/binding changes and never leaks old history", async () => {
    const actor = await fixture();
    await ready(actor);
    const input = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "Old campaign message",
    };
    await simulator.enqueue(actor, input);
    await simulator.enableCampaign(actor, "campaign-b");
    await whatsapp.activate(actor, {
      activationId: randomUUID(),
      contactId: "customer",
      campaignId: "campaign-b",
      leadId: "lead-b",
      expectedBindingVersion: "1",
    });
    const runtime = pipeline(actor);
    await simulator.tick(actor, runtime.handler);
    expect(await simulator.command(actor, input.commandId)).toMatchObject({
      state: "IGNORED",
      errorCode: "LOAN_SIMULATOR_SCOPE_CHANGED",
    });
    expect(runtime.model.generate).not.toHaveBeenCalled();
    expect(
      (await simulator.listMessages(actor, { leadId: "lead-b" })).messages,
    ).toEqual([]);
  });
  it("requires explicit registration and Owner authority and enforces tenant RLS", async () => {
    const actor = await fixture(),
      other = await fixture();
    await ready(actor);
    const input = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "Private test",
    };
    await simulator.enqueue(actor, input);
    await expect(
      simulator.state({ ...actor, membershipRole: "OPERATOR" }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_FORBIDDEN" });
    await expect(simulator.enqueue(other, input)).rejects.toMatchObject({
      code: "LOAN_SIMULATOR_LEAD_NOT_REGISTERED",
    });
    await expect(
      simulator.command(other, input.commandId),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_COMMAND_UNKNOWN" });
    await uow.withActor(other, async (scope) => {
      const rows =
        await sql`SELECT command_id FROM loan.simulator_inbox`.execute(
          tenantDatabase(scope),
        );
      expect(rows.rows).toEqual([]);
    });
  });
  it("rejects changed registered phone, malformed files and arbitrary external recipients", async () => {
    const actor = await fixture();
    await ready(actor);
    const sender = simulator.transport(async () => actor);
    const handout = await sender.sendDocument!({
      accountId: "simulator:campaign-a",
      recipient: "919999999999",
      caption: "Sample checklist",
      fileName: "checklist.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("Sample home-loan checklist"),
    });
    expect(handout.providerMessageId).toMatch(/^simulator:/u);
    await expect(
      sender.sendText({
        accountId: "meta:123",
        recipient: "919999999999",
        text: "hello",
      }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_ACCOUNT_UNKNOWN" });
    await expect(
      sender.sendText({
        accountId: "simulator:campaign-a",
        recipient: "919888888888",
        text: "hello",
      }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_RECIPIENT_UNKNOWN" });
    await expect(
      simulator.enqueue(actor, {
        commandId: randomUUID(),
        leadId: "lead-a",
        text: "file",
        attachment: {
          fileName: "fake.pdf",
          mimeType: "application/pdf",
          dataBase64: "bm90LXBkZg==",
        },
      }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_ATTACHMENT_INVALID" });
    await admin.query(
      "UPDATE loan.contacts SET payload=jsonb_set(payload,'{phone}','\"+91 98888 88888\"'::jsonb) WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await expect(
      simulator.enqueue(actor, {
        commandId: randomUUID(),
        leadId: "lead-a",
        text: "hello",
      }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_LEAD_NOT_REGISTERED" });
  });
  it("reclaims a crashed queue lease and bounds failures without duplicating messages", async () => {
    const actor = await fixture();
    await ready(actor);
    const input = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "Retry me",
    };
    await simulator.enqueue(actor, input);
    await admin.query(
      "UPDATE loan.simulator_inbox SET state='PROCESSING',attempts=1,lease_token=$2,available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId, randomUUID()],
    );
    const runtime = pipeline(actor);
    await simulator.tick(actor, runtime.handler);
    expect((await simulator.command(actor, input.commandId)).state).toBe(
      "DONE",
    );
    expect(runtime.model.generate).toHaveBeenCalledTimes(1);
    const failureId = randomUUID();
    await simulator.enqueue(actor, { ...input, commandId: failureId });
    await admin.query(
      "UPDATE loan.simulator_inbox SET attempts=4 WHERE workspace_id=$1 AND command_id=$2",
      [actor.workspaceId, failureId],
    );
    await simulator.tick(actor, {
      receive: async () => {
        throw new Error("Private provider text");
      },
    } as unknown as LoanWhatsappIncomingHandler);
    expect(await simulator.command(actor, failureId)).toMatchObject({
      state: "FAILED",
      errorCode: "PROCESSING_FAILED",
    });
  });
  it("caps crashed fifth attempts and recovers terminal admissions without another model call", async () => {
    const actor = await fixture();
    await ready(actor);
    const runtime = pipeline(actor);
    const successful = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "Finish me",
    };
    await simulator.enqueue(actor, successful);
    await simulator.tick(actor, runtime.handler);
    await admin.query(
      "UPDATE loan.simulator_inbox SET state='PROCESSING',attempts=5,lease_token=$2,available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      [actor.workspaceId, randomUUID()],
    );
    await simulator.tick(actor, runtime.handler);
    expect((await simulator.command(actor, successful.commandId)).state).toBe(
      "DONE",
    );
    expect(runtime.model.generate).toHaveBeenCalledTimes(1);
    const exhausted = {
      commandId: randomUUID(),
      leadId: "lead-a",
      text: "Uncertain attempt",
    };
    await simulator.enqueue(actor, exhausted);
    await admin.query(
      "UPDATE loan.simulator_inbox SET state='PROCESSING',attempts=5,lease_token=$3,available_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND command_id=$2",
      [actor.workspaceId, exhausted.commandId, randomUUID()],
    );
    await simulator.tick(actor, runtime.handler);
    expect(await simulator.command(actor, exhausted.commandId)).toMatchObject({
      state: "FAILED",
      errorCode: "LOAN_SIMULATOR_ATTEMPTS_EXHAUSTED",
    });
    expect(runtime.model.generate).toHaveBeenCalledTimes(1);
  });
  it("rejects Meta overlap even when the Meta connection is disabled", async () => {
    const actor = await fixture();
    await ready(actor);
    await admin.query(
      "INSERT INTO loan.whatsapp_cloud_settings(workspace_id,connection_id,revision,phone_number_id,waba_id,app_id,encrypted_credentials,token_last4,campaign_ids,updated_by_principal_id) VALUES($1,$2,1,'123','456','789',$3,'test',ARRAY['campaign-a','campaign-b'],$4)",
      [actor.workspaceId, randomUUID(), "x".repeat(60), principal],
    );
    await expect(
      simulator.enableCampaign(actor, "campaign-b"),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_META_CONFLICT" });
    await expect(
      simulator.enqueue(actor, {
        commandId: randomUUID(),
        leadId: "lead-a",
        text: "test",
      }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_META_CONFLICT" });
    await uow.withActor(actor, async (scope) => {
      await expect(
        simulator.accountForCampaign(scope, "campaign-a"),
      ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_META_CONFLICT" });
    });
    expect((await simulator.state(actor)).leads).toEqual([]);
  });
  it("pages only attributed customer-visible messages and rejects another lead's cursor", async () => {
    const actor = await fixture();
    await ready(actor);
    const runtime = pipeline(actor);
    for (let i = 0; i < 2; i++) {
      await simulator.enqueue(actor, {
        commandId: randomUUID(),
        leadId: "lead-a",
        text: `Message ${i}`,
      });
      await simulator.tick(actor, runtime.handler);
    }
    await workspace.appendMessage(actor, {
      id: randomUUID(),
      contactId: "customer",
      text: "Private advisor note",
      direction: "note",
      sender: "Advisor",
      at: new Date().toISOString(),
    });
    const page = await simulator.listMessages(actor, {
      leadId: "lead-a",
      limit: "2",
    });
    expect(page.messages).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    const older = await simulator.listMessages(actor, {
      leadId: "lead-a",
      limit: "2",
      before: page.nextCursor!,
    });
    expect(older.messages).toHaveLength(2);
    expect(older.nextCursor).toBeNull();
    expect(
      [...page.messages, ...older.messages].some((m) =>
        m.text.includes("Private advisor"),
      ),
    ).toBe(false);
    await expect(
      simulator.listMessages(actor, {
        leadId: "lead-b",
        before: page.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "LOAN_SIMULATOR_CURSOR_INVALID" });
  });
});

async function fixture(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  workspaces.push(id);
  await admin.query(
    "INSERT INTO platform.workspaces (workspace_id,slug,display_name) VALUES ($1,$2,'Whap test')",
    [id, `whap-${id}`],
  );
  await admin.query(
    "INSERT INTO iam.workspace_memberships (workspace_id,principal_id,role,permissions) VALUES ($1,$2,'OWNER',ARRAY['loan:read','loan:write','knowledge:read','staff:owner'])",
    [id, principal],
  );
  const actor: ActorContext = {
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "OIDC",
    membershipRole: "OWNER",
    grantedPermissions: [
      "loan:read",
      "loan:write",
      "knowledge:read",
      "staff:owner",
    ],
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  };
  const data: LoanWorkspaceData = {
    ...createEmptyLoanWorkspaceData(),
    contacts: [
      {
        id: "customer",
        name: "Synthetic Customer",
        phone: "+91 99999 99999",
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
        name: "Test agent",
        role: "Loans",
        initials: "TA",
        active: true,
        languages: ["English"],
        handoff: "Advisor",
        configuration: {
          fileName: "whap-agent.json",
          importedAt: "2026-09-25T00:00:00.000Z",
          revision: 1,
          document: {
            id: "whap-agent-graph",
            title: "Local loan assistant",
            ai_name: "Loan assistant",
            type: "whatsapp",
            lang: "hi",
            version: 1,
            advanced_settings: {
              advanced_prompt:
                "LOCAL_WHAP_AGENT_INSTRUCTIONS: Ask the customer's preferred language and loan amount. Use approved evidence only.",
            },
            flow: {
              id: "whap-flow",
              version: 1,
              variables: [],
              functions: [],
              nodes: [
                {
                  id: "start",
                  type: "segment",
                  data: {
                    step: 0,
                    type: "start",
                    segment_type: "speak_action",
                    title: "Assist",
                    prompt: "Ask which loan they need.",
                    outcomes: ["Complete"],
                  },
                },
                {
                  id: "end",
                  type: "end",
                  data: {
                    step: 1,
                    type: "end",
                    segment_type: "end",
                    title: "Finish",
                    prompt: "End the enquiry.",
                    outcomes: [],
                  },
                },
              ],
              edges: [
                {
                  id: "edge",
                  source: "start",
                  target: "end",
                  sourceHandle: "Complete",
                },
              ],
            },
          },
        },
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
        name: "Test funnel",
        product: "Home loan",
        stages: ["New enquiry"],
      },
    ],
    applications: ["a", "b"].map((k) => ({
      id: `lead-${k}`,
      contactId: "customer",
      product: "Home loan",
      amount: 100,
      stage: "New enquiry",
      lender: "Unknown",
      documents: [],
    })),
    campaigns: ["a", "b"].map((k) => ({
      id: `campaign-${k}`,
      name: `Campaign ${k}`,
      product: "Home loan",
      objective: "Test",
      status: "Active",
      agentId: "agent",
      owner: "Advisor",
      audience: "Test",
      leads: [
        {
          contactId: "customer",
          applicationId: `lead-${k}`,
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
  await workspace.save(actor, { expectedRevision: 0, data });
  return actor;
}
