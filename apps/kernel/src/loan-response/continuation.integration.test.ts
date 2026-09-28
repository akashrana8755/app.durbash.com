import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanWorkspaceService } from "../composition/postgres-loan-workspace-service.js";
import { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { PostgresLoanContextService } from "../composition/postgres-loan-context-service.js";
import { readLoanDocumentInScope } from "../composition/postgres-loan-document-read-service.js";
import { PostgresLoanResponseService } from "../composition/postgres-loan-response-service.js";
import { PostgresLoanToolService } from "../composition/postgres-loan-tool-service.js";
import type {
  LoanContextPackage,
  LoanContextIdentity,
} from "../loan-context/types.js";
import type {
  LoanResponseModel,
  LoanResponseSender,
  LoanResponseTools,
} from "./contracts.js";
import type { LoanTurnOutput } from "../loan-tools/contracts.js";

const config = loadTestConfig();
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const principal = principalId(randomUUID());
const workspaces: string[] = [];
let database: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let workspace: PostgresLoanWorkspaceService;
let whatsapp: PostgresLoanWhatsappService;
let context: PostgresLoanContextService;
const clock = { now: () => new Date() };
const ids = { next: () => randomUUID() };
beforeAll(async () => {
  await admin.connect();
  await admin.query("SET ROLE durbash_owner");
  await admin.query(
    "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','response-test',$1::text,'Response test')",
    [principal],
  );
  database = new PostgresConnection({
    url: config.database.url,
    poolMin: 0,
    poolMax: 6,
    applicationName: "loan-continuation-test",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
  await database.assertRuntimeRole("durbash_app");
  uow = new PostgresTenantUnitOfWork(database);
  workspace = new PostgresLoanWorkspaceService(uow);
  whatsapp = new PostgresLoanWhatsappService(uow);
  context = new PostgresLoanContextService(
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
function output(context: LoanContextPackage): LoanTurnOutput {
  return {
    intent: {
      primary: "loan_enquiry",
      secondary: [],
      confidence: 0.8,
      evidenceMessageIds: [context.identity.inboundMessageId],
    },
    sentiment: {
      label: "NEUTRAL",
      confidence: 0.9,
      evidenceMessageIds: [context.identity.inboundMessageId],
    },
    replyDraft: {
      text: "Which loan amount do you need?",
      language: "en",
      evidenceRefs: [context.identity.inboundMessageId],
    },
    proposedActions: [],
  };
}
function runtime(
  generate: LoanResponseModel["generate"],
  overrides: { tools?: LoanResponseTools; sender?: LoanResponseSender } = {},
) {
  const realTools = new PostgresLoanToolService(uow, clock, ids);
  const model = { generate: vi.fn(generate) };
  const tools = {
    execute: vi.fn(async (...args: Parameters<LoanResponseTools["execute"]>) =>
      overrides.tools
        ? overrides.tools.execute(...args)
        : realTools.execute(...args),
    ),
  };
  const sender = {
    sendText: vi.fn(
      async (...args: Parameters<LoanResponseSender["sendText"]>) =>
        overrides.sender
          ? overrides.sender.sendText(...args)
          : { providerMessageId: randomUUID() },
    ),
  };
  return {
    service: new PostgresLoanResponseService(
      uow,
      context,
      tools,
      model,
      sender,
      clock,
      ids,
    ),
    model,
    tools,
    sender,
  };
}
function cityOutput(c: LoanContextPackage): LoanTurnOutput {
  return {
    ...output(c),
    replyDraft: {
      ...output(c).replyDraft,
      text: "First draft must not be sent.",
    },
    proposedActions: [
      {
        id: "city",
        tool: "update_contact_details",
        arguments: { fields: { city: "Mumbai" } },
        evidenceMessageIds: [c.identity.inboundMessageId],
        evidenceAttachmentIds: [],
      },
    ],
  };
}
function stageOutput(
  c: LoanContextPackage,
  stage: "Interested" | "Documents pending",
): LoanTurnOutput {
  return {
    ...output(c),
    proposedActions: [
      {
        id: "stage",
        tool: "change_funnel_stage",
        arguments: {
          stage,
          reason: "Customer wants to continue the loan enquiry.",
        },
        evidenceMessageIds: [c.identity.inboundMessageId],
        evidenceAttachmentIds: [],
      },
    ],
  };
}
function handoffOutput(c: LoanContextPackage): LoanTurnOutput {
  return {
    ...output(c),
    proposedActions: [
      {
        id: "handoff",
        tool: "handoff_to_advisor",
        arguments: { reason: "Customer requested a human advisor." },
        evidenceMessageIds: [c.identity.inboundMessageId],
        evidenceAttachmentIds: [],
      },
    ],
  };
}

async function returnToAi(actor: ActorContext) {
  return workspace.appendMessage(actor, {
    id: randomUUID(),
    contactId: "customer",
    direction: "note",
    sender: "Advisor",
    text: "Conversation assigned to AI assistant for follow-ups.",
    at: new Date().toISOString(),
  });
}
async function counts(actor: ActorContext) {
  const rows = await admin.query<{
    executions: number;
    audit: number;
    outbound: number;
  }>(
    `SELECT
      (SELECT count(*)::integer FROM loan.tool_executions WHERE workspace_id=$1) AS executions,
      (SELECT count(*)::integer FROM loan.tool_audit WHERE workspace_id=$1) AS audit,
      (SELECT count(*)::integer FROM loan.response_outbox WHERE workspace_id=$1) AS outbound`,
    [actor.workspaceId],
  );
  return rows.rows[0]!;
}
async function incoming(
  actor: ActorContext,
  text = "I need a home loan",
): Promise<LoanContextIdentity> {
  const providerMessageId = randomUUID();
  const row = await whatsapp.admit(actor, {
    accountId: "whap-account",
    providerMessageId,
    sender: "919999999999",
    text,
    occurredAt: new Date().toISOString(),
    payloadHash: createHash("sha256").update(providerMessageId).digest("hex"),
  });
  return row.identity!;
}
async function active() {
  const actor = await fixture();
  await whatsapp.activate(actor, {
    activationId: randomUUID(),
    contactId: "customer",
    campaignId: "campaign-a",
    leadId: "lead-a",
    expectedBindingVersion: "0",
  });
  return actor;
}

describe("conditional second model round with real loan tools", () => {
  it("scopes document reads by tenant, campaign, lead and admission cutoff even with overbroad supplied IDs", async () => {
    const actor = await active();
    const identity = await incoming(actor, "Read my uploaded documents");
    const own = await addReadableAttachment(actor, identity);
    const otherCampaign = await addReadableAttachment(actor, identity);
    await admin.query(
      "UPDATE loan.lead_attachments SET campaign_id='campaign-b',lead_id='lead-b' WHERE workspace_id=$1 AND attachment_id=$2",
      [actor.workspaceId, otherCampaign],
    );
    const built = await context.build(actor, identity);
    const future = await addReadableAttachment(
      actor,
      await incoming(actor, "A later upload"),
    );
    const otherActor = await active();
    const otherTenant = await addReadableAttachment(
      otherActor,
      await incoming(otherActor, "Private file"),
    );
    const broadened = {
      ...built,
      trace: {
        ...built.trace,
        attachmentEvidenceIds: [own, otherCampaign, future, otherTenant],
      },
    };
    const read = await uow.withActor(actor, (scope) =>
      readLoanDocumentInScope(scope, broadened, {
        id: "scope-test",
        tool: "search_customer_documents",
        arguments: { attachmentId: null, query: "salary" },
        evidenceMessageIds: [identity.inboundMessageId],
        evidenceAttachmentIds: [],
      }),
    );
    expect(read.documents.map((document) => document.attachmentId)).toEqual([
      own,
    ]);
    const foreign = await uow.withActor(actor, (scope) =>
      readLoanDocumentInScope(scope, broadened, {
        id: "scope-test",
        tool: "search_customer_documents",
        arguments: { attachmentId: otherTenant, query: "salary" },
        evidenceMessageIds: [identity.inboundMessageId],
        evidenceAttachmentIds: [],
      }),
    );
    expect(foreign).toMatchObject({ status: "EMPTY", documents: [] });
  });

  it("loads private passages before dependent CRM writes, sends the second reply once, and replays durably", async () => {
    const actor = await active();
    const identity = await incoming(
      actor,
      "Please check my uploaded salary slip and record its net salary.",
    );
    const attachmentId = await addReadableAttachment(actor, identity);
    const r = runtime(async (c, continuation) => {
      if (!continuation) {
        expect(JSON.stringify(c.llmRequest.messages)).not.toContain(
          "Net salary: INR 90000",
        );
        expect(c.trace.crmAttachmentEvidenceIds).not.toContain(attachmentId);
        return {
          ...output(c),
          proposedActions: [
            {
              id: "read-salary",
              tool: "search_customer_documents",
              arguments: { attachmentId, query: "net salary" },
              evidenceMessageIds: [c.identity.inboundMessageId],
              evidenceAttachmentIds: [],
            },
          ],
        };
      }
      expect(
        (await workspace.load(actor)).data.applications[0]?.details
          ?.monthlyIncome,
      ).toBeUndefined();
      expect(continuation.toolResult.documentReads).toMatchObject([
        {
          actionId: "read-salary",
          tool: "search_customer_documents",
          status: "FOUND",
          documents: [
            {
              attachmentId,
              snippets: [
                {
                  pageNumber: 1,
                  excerpt: "Salary slip. Net salary: INR 90000.",
                },
              ],
            },
          ],
        },
      ]);
      return {
        ...output(c),
        replyDraft: {
          text: "Your uploaded slip states INR 90000 net salary; it remains unverified.",
          language: "en",
          evidenceRefs: [attachmentId],
        },
        proposedActions: [
          {
            id: "record-salary",
            tool: "update_lead_details",
            arguments: { fields: { monthlyIncome: 90000 } },
            evidenceMessageIds: [],
            evidenceAttachmentIds: [attachmentId],
          },
        ],
      };
    });
    const result = await r.service.build(actor, identity);
    expect(result.responseStatus).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
    expect(
      (await workspace.load(actor)).data.applications[0]?.details
        ?.monthlyIncome,
    ).toBe(90000);
    const count = await counts(actor);
    expect(await r.service.build(actor, identity)).toEqual(result);
    expect(await counts(actor)).toEqual(count);
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });

  it("withholds document-dependent CRM changes if the source changes after a read", async () => {
    const actor = await active();
    const identity = await incoming(actor, "Check my uploaded salary slip.");
    const attachmentId = await addReadableAttachment(actor, identity);
    const r = runtime(async (c, continuation) => {
      if (!continuation)
        return {
          ...output(c),
          proposedActions: [
            {
              id: "read",
              tool: "search_customer_documents",
              arguments: { attachmentId, query: "net salary" },
              evidenceMessageIds: [c.identity.inboundMessageId],
              evidenceAttachmentIds: [],
            },
          ],
        };
      await admin.query(
        "UPDATE loan.lead_attachments SET sha256=$3 WHERE workspace_id=$1 AND attachment_id=$2",
        [actor.workspaceId, attachmentId, "c".repeat(64)],
      );
      return {
        ...output(c),
        proposedActions: [
          {
            id: "update",
            tool: "update_lead_details",
            arguments: { fields: { monthlyIncome: 90000 } },
            evidenceMessageIds: [],
            evidenceAttachmentIds: [attachmentId],
          },
        ],
      };
    });
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    expect(
      (await workspace.load(actor)).data.applications[0]?.details
        ?.monthlyIncome,
    ).toBeUndefined();
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });

  it("rebuilds context after CRM writes and sends only the grounded second reply once", async () => {
    const actor = await active();
    const identity = await incoming(actor, "I live in Mumbai");
    const r = runtime(async (c, continuation) => {
      if (!continuation) return cityOutput(c);
      expect(continuation.round).toBe(2);
      expect(continuation.previousOutput.proposedActions[0]?.tool).toBe(
        "update_contact_details",
      );
      expect(continuation.toolResult.results[0]).toMatchObject({
        tool: "update_contact_details",
        status: "APPLIED",
      });
      expect(JSON.stringify(c.llmRequest.messages)).toContain("Mumbai");
      return {
        ...output(c),
        replyDraft: {
          ...output(c).replyDraft,
          text: "I recorded Mumbai as your city.",
        },
      };
    });
    const first = await r.service.build(actor, identity);
    expect(first.responseStatus).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(
      r.model.generate.mock.calls[1]?.[0].sources.workspaceRevision,
    ).not.toBe(r.model.generate.mock.calls[0]?.[0].sources.workspaceRevision);
    expect(r.sender.sendText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "I recorded Mumbai as your city." }),
    );
    expect((await workspace.load(actor)).data.contacts[0]?.city).toBe("Mumbai");
    expect(await r.service.getTurn(actor, first.turnId)).toMatchObject({
      modelRounds: 2,
      continuationResult: { results: [] },
    });
    const before = await counts(actor);
    expect(before.audit).toBe(1);
    expect(await r.service.build(actor, identity)).toEqual(first);
    expect(await counts(actor)).toEqual(before);
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });

  it("includes the current turn's committed summary in refreshed context alongside CRM changes", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) => {
      if (continuation) {
        expect(c.sources.summaryVersion).toBe(1);
        expect(c.sources.summaryThroughPosition).toBe(
          c.identity.admittedThroughPosition,
        );
        expect(JSON.stringify(c.llmRequest.messages)).toContain(
          "Customer lives in Mumbai and is seeking a home loan.",
        );
        return output(c);
      }
      return {
        ...cityOutput(c),
        proposedActions: [
          ...cityOutput(c).proposedActions,
          {
            id: "summary",
            tool: "save_conversation_summary",
            arguments: {
              throughPosition: c.identity.admittedThroughPosition,
              segments: [
                {
                  scope: "LEAD",
                  text: "Customer lives in Mumbai and is seeking a home loan.",
                  evidenceMessageIds: [c.identity.inboundMessageId],
                },
              ],
            },
            evidenceMessageIds: [c.identity.inboundMessageId],
            evidenceAttachmentIds: [],
          },
        ],
      };
    });
    expect(
      (
        await r.service.build(
          actor,
          await incoming(actor, "I live in Mumbai and need a home loan"),
        )
      ).responseStatus,
    ).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 1,
    });
    const rows = await admin.query(
      "SELECT version FROM loan.context_summaries WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("keeps a reply with no proposed tools to one model call", async () => {
    const actor = await active();
    const r = runtime(async (c) => output(c));
    const sent = await r.service.build(actor, await incoming(actor));
    expect(sent.responseStatus).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(1);
    expect((await counts(actor)).audit).toBe(0);
    expect(await r.service.getTurn(actor, sent.turnId)).toMatchObject({
      modelRounds: 1,
    });
  });

  it("keeps a successful summary-only update to one model call", async () => {
    const actor = await active();
    const r = runtime(async (c) => ({
      ...output(c),
      proposedActions: [
        {
          id: "summary",
          tool: "save_conversation_summary",
          arguments: {
            throughPosition: c.identity.admittedThroughPosition,
            segments: [
              {
                scope: "LEAD",
                text: "Customer is asking for a home loan.",
                evidenceMessageIds: [c.identity.inboundMessageId],
              },
            ],
          },
          evidenceMessageIds: [c.identity.inboundMessageId],
          evidenceAttachmentIds: [],
        },
      ],
    }));
    expect(
      (await r.service.build(actor, await incoming(actor))).responseStatus,
    ).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(1);
    expect((await counts(actor)).audit).toBe(1);
    const rows = await admin.query(
      "SELECT version FROM loan.context_summaries WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("uses a rejected tool result to ask for clarification without claiming the change succeeded", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) => {
      if (!continuation) return stageOutput(c, "Documents pending");
      expect(continuation.toolResult.results[0]).toMatchObject({
        status: "REJECTED",
        code: "FUNNEL_TRANSITION_NOT_ALLOWED",
      });
      return {
        ...output(c),
        replyDraft: {
          ...output(c).replyDraft,
          text: "Would you like to proceed with this home loan enquiry?",
        },
      };
    });
    expect(
      (await r.service.build(actor, await incoming(actor))).responseStatus,
    ).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect((await workspace.load(actor)).data.applications[0]?.stage).toBe(
      "New enquiry",
    );
    expect(r.sender.sendText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: "Would you like to proceed with this home loan enquiry?",
      }),
    );
  });

  it("executes a corrected rejected action in round two with a separate durable audit", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) =>
      stageOutput(c, continuation ? "Interested" : "Documents pending"),
    );
    const identity = await incoming(
      actor,
      "Yes, I am interested in continuing",
    );
    const sent = await r.service.build(actor, identity);
    expect(sent.responseStatus).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect((await workspace.load(actor)).data.applications[0]?.stage).toBe(
      "Interested",
    );
    const rows = await admin.query<{ status: string }>(
      "SELECT status FROM loan.tool_audit WHERE workspace_id=$1 ORDER BY created_at",
      [actor.workspaceId],
    );
    expect(rows.rows.map((row) => row.status)).toEqual(["REJECTED", "APPLIED"]);
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 1,
    });
    await r.service.build(actor, identity);
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 1,
    });
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });

  it("allows a different supported action in the second round", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) => {
      if (!continuation) return cityOutput(c);
      return {
        ...output(c),
        proposedActions: [
          {
            id: "amount",
            tool: "update_lead_details",
            arguments: { fields: { amount: 500000 } },
            evidenceMessageIds: [c.identity.inboundMessageId],
            evidenceAttachmentIds: [],
          },
        ],
      };
    });
    expect(
      (
        await r.service.build(
          actor,
          await incoming(
            actor,
            "I live in Mumbai and want 500000 for a home loan",
          ),
        )
      ).responseStatus,
    ).toBe("SENT");
    const saved = (await workspace.load(actor)).data;
    expect(saved.contacts[0]?.city).toBe("Mumbai");
    expect(saved.applications[0]?.amount).toBe(500000);
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 1,
    });
  });

  it("withholds after a second rejected batch and never starts a third round", async () => {
    const actor = await active();
    const r = runtime(async (c) => stageOutput(c, "Documents pending"));
    const identity = await incoming(actor);
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 0,
    });
    await r.service.build(actor, identity);
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect((await workspace.load(actor)).data.applications[0]?.stage).toBe(
      "New enquiry",
    );
  });

  it("does not repeat an already applied tool in the continuation", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) =>
      continuation
        ? {
            ...cityOutput(c),
            proposedActions: [
              {
                id: "city-again",
                tool: "update_contact_details",
                arguments: { fields: { city: "Delhi" } },
                evidenceMessageIds: [c.identity.inboundMessageId],
                evidenceAttachmentIds: [],
              },
            ],
          }
        : cityOutput(c),
    );
    const identity = await incoming(actor, "I live in Mumbai");
    const result = await r.service.build(actor, identity);
    expect(result.responseStatus).toBe("SUPPRESSED");
    expect((await workspace.load(actor)).data.contacts[0]?.city).toBe("Mumbai");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const rows = await admin.query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM loan.tool_audit WHERE workspace_id=$1 AND status='APPLIED'",
      [actor.workspaceId],
    );
    expect(rows.rows[0]?.n).toBe(1);
  });

  it("resumes a failed second model call without rerunning the first model or reapplying CRM writes", async () => {
    const actor = await active();
    let failure = true;
    const r = runtime(async (c, continuation) => {
      if (!continuation) return cityOutput(c);
      if (failure) {
        failure = false;
        throw new Error("second model temporarily unavailable");
      }
      return output(c);
    });
    const identity = await incoming(actor, "I live in Mumbai");
    await expect(r.service.build(actor, identity)).rejects.toThrow(
      "second model temporarily unavailable",
    );
    expect((await workspace.load(actor)).data.contacts[0]?.city).toBe("Mumbai");
    expect((await counts(actor)).audit).toBe(1);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.model.generate.mock.calls.filter((call) => !call[1])).toHaveLength(
      1,
    );
    expect(
      r.model.generate.mock.calls.filter((call) => call[1]?.round === 2),
    ).toHaveLength(2);
    expect((await counts(actor)).audit).toBe(1);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });

  it("recovers after the second tool batch commits without rerunning either model or duplicating either batch", async () => {
    const actor = await active();
    const realTools = new PostgresLoanToolService(uow, clock, ids);
    let crash = true;
    const r = runtime(
      async (c, continuation) =>
        continuation
          ? {
              ...output(c),
              proposedActions: [
                {
                  id: "amount",
                  tool: "update_lead_details",
                  arguments: { fields: { amount: 500000 } },
                  evidenceMessageIds: [c.identity.inboundMessageId],
                  evidenceAttachmentIds: [],
                },
              ],
            }
          : cityOutput(c),
      {
        tools: {
          execute: async (...args) => {
            const applied = await realTools.execute(...args);
            if (args[5]?.round === 2 && crash) {
              crash = false;
              throw new Error("interrupted after continuation tool commit");
            }
            return applied;
          },
        },
      },
    );
    const identity = await incoming(actor, "I live in Mumbai and need 500000");
    await expect(r.service.build(actor, identity)).rejects.toThrow(
      "interrupted after continuation tool commit",
    );
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 0,
    });
    expect((await workspace.load(actor)).data.applications[0]?.amount).toBe(
      500000,
    );
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SENT",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(await counts(actor)).toEqual({
      executions: 2,
      audit: 2,
      outbound: 1,
    });
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
  });

  it("withholds a continuation whose CRM snapshot changed during the second model call", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) => {
      if (!continuation) return cityOutput(c);
      const saved = await workspace.load(actor);
      const data = structuredClone(saved.data);
      data.applications[0]!.amount = 750000;
      await workspace.save(actor, { expectedRevision: saved.revision, data });
      return stageOutput(c, "Interested");
    });
    const identity = await incoming(actor, "I live in Mumbai");
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "SUPPRESSED",
    );
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const data = (await workspace.load(actor)).data;
    expect(data.applications[0]?.amount).toBe(750000);
    expect(data.applications[0]?.stage).toBe("New enquiry");
    expect((await counts(actor)).audit).toBe(1);
  });

  it("acknowledges handoff once, pauses new replies, and replays without another model call or send", async () => {
    const actor = await active();
    const r = runtime(async (c) => handoffOutput(c));
    const identity = await incoming(actor, "Please connect me to an advisor");
    const sent = await r.service.build(actor, identity);
    expect(sent).toMatchObject({
      responseStatus: "SENT",
      reason: "HANDOFF_ACKNOWLEDGED",
    });
    expect(await r.service.build(actor, identity)).toEqual(sent);
    expect(r.model.generate).toHaveBeenCalledTimes(1);
    expect(r.sender.sendText).toHaveBeenCalledExactlyOnceWith({
      accountId: "whap-account",
      recipient: "919999999999",
      text: "I've passed this conversation to a human advisor. Automated replies are now paused while they take over.",
    });
    const data = await workspace.load(actor);
    expect(
      data.messageSummaries.find((s) => s.contactId === "customer")
        ?.humanTakeover,
    ).toBe(true);
    const next = await whatsapp.admit(actor, {
      accountId: "whap-account",
      providerMessageId: randomUUID(),
      sender: "919999999999",
      text: "hi",
      occurredAt: new Date().toISOString(),
      payloadHash: "a".repeat(64),
    });
    expect(next).toMatchObject({
      status: "SUPPRESSED",
      reason: "HUMAN_TAKEOVER",
    });
    expect((await counts(actor)).outbound).toBe(1);
  });

  it("acknowledges a handoff in the final model round with no third call", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) =>
      continuation ? handoffOutput(c) : cityOutput(c),
    );
    expect(
      (
        await r.service.build(
          actor,
          await incoming(actor, "I live in Mumbai; connect me to a human"),
        )
      ).responseStatus,
    ).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
    expect(r.sender.sendText.mock.calls[0]?.[0].text).toContain(
      "human advisor",
    );
  });

  it("does not acknowledge a handoff when the same batch opts out", async () => {
    const actor = await active();
    const r = runtime(async (c) => ({
      ...handoffOutput(c),
      proposedActions: [
        ...handoffOutput(c).proposedActions,
        {
          id: "stop",
          tool: "record_contact_opt_out",
          arguments: { reason: "Stop automated messages" },
          evidenceMessageIds: [c.identity.inboundMessageId],
          evidenceAttachmentIds: [],
        },
      ],
    }));
    expect(
      (
        await r.service.build(
          actor,
          await incoming(
            actor,
            "Stop automated messages and let me speak to a human",
          ),
        )
      ).responseStatus,
    ).toBe("SUPPRESSED");
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });

  it("cancels a handoff receipt when an advisor returns to AI before sending", async () => {
    const actor = await active();
    const realTools = new PostgresLoanToolService(uow, clock, ids);
    const r = runtime(async (c) => handoffOutput(c), {
      tools: {
        execute: async (...args) => {
          const applied = await realTools.execute(...args);
          await returnToAi(actor);
          return applied;
        },
      },
    });
    expect(
      await r.service.build(
        actor,
        await incoming(actor, "Please connect me to an advisor"),
      ),
    ).toMatchObject({
      responseStatus: "SUPPRESSED",
      reason: "PRE_SEND_STATE_CHANGED",
    });
    expect(r.sender.sendText).not.toHaveBeenCalled();
  });

  it("keeps an uncertain handoff receipt UNKNOWN and never sends it again", async () => {
    const actor = await active();
    const r = runtime(async (c) => handoffOutput(c), {
      sender: {
        sendText: async () => {
          throw new Error("simulated delivery timeout");
        },
      },
    });
    const identity = await incoming(actor, "Please connect me to an advisor");
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "UNKNOWN",
    );
    expect((await r.service.build(actor, identity)).responseStatus).toBe(
      "UNKNOWN",
    );
    expect(r.sender.sendText).toHaveBeenCalledTimes(1);
    expect(r.model.generate).toHaveBeenCalledTimes(1);
  });

  it("rejects a repeated old handoff after resume and sends the corrected response to the new greeting", async () => {
    const actor = await active();
    const first = runtime(async (c) => handoffOutput(c));
    const old = await incoming(actor, "Please connect me to an advisor");
    await first.service.build(actor, old);
    await returnToAi(actor);
    const r = runtime(async (c, continuation) => {
      if (continuation) {
        expect(continuation.toolResult.results[0]).toMatchObject({
          status: "REJECTED",
          code: "HANDOFF_EVIDENCE_BEFORE_AI_RESUME",
        });
        return {
          ...output(c),
          replyDraft: {
            text: "Hello, how can I help with your home loan?",
            language: "en",
            evidenceRefs: [c.identity.inboundMessageId],
          },
        };
      }
      return {
        ...handoffOutput(c),
        proposedActions: handoffOutput(c).proposedActions.map((a) => ({
          ...a,
          evidenceMessageIds: [old.inboundMessageId],
        })),
      };
    });
    expect(
      (await r.service.build(actor, await incoming(actor, "hi")))
        .responseStatus,
    ).toBe("SENT");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).toHaveBeenCalledExactlyOnceWith({
      accountId: "whap-account",
      recipient: "919999999999",
      text: "Hello, how can I help with your home loan?",
    });
    expect(
      (await workspace.load(actor)).messageSummaries.find(
        (s) => s.contactId === "customer",
      )?.humanTakeover,
    ).toBe(false);
  });

  it("does not continue after the active campaign changes during the second model call", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) => {
      if (!continuation) return cityOutput(c);
      await whatsapp.activate(actor, {
        activationId: randomUUID(),
        contactId: "customer",
        campaignId: "campaign-b",
        leadId: "lead-b",
        expectedBindingVersion: "1",
      });
      return stageOutput(c, "Interested");
    });
    expect(
      (await r.service.build(actor, await incoming(actor, "I live in Mumbai")))
        .responseStatus,
    ).toBe("SUPPRESSED");
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    const saved = (await workspace.load(actor)).data;
    expect(saved.applications.find((lead) => lead.id === "lead-a")?.stage).toBe(
      "New enquiry",
    );
    expect(saved.applications.find((lead) => lead.id === "lead-b")?.stage).toBe(
      "New enquiry",
    );
    expect((await counts(actor)).audit).toBe(1);
  });

  it("rejects revoked authority before executing or sending the continuation", async () => {
    const actor = await active();
    const r = runtime(async (c, continuation) => {
      if (!continuation) return cityOutput(c);
      await admin.query(
        "UPDATE iam.workspace_memberships SET status='SUSPENDED' WHERE workspace_id=$1 AND principal_id=$2",
        [actor.workspaceId, principal],
      );
      return stageOutput(c, "Interested");
    });
    await expect(
      r.service.build(actor, await incoming(actor, "I live in Mumbai")),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/ACTOR_CHANGED|PERMISSION/) as unknown,
    });
    expect(r.model.generate).toHaveBeenCalledTimes(2);
    expect(r.sender.sendText).not.toHaveBeenCalled();
    expect((await counts(actor)).audit).toBe(1);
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
    "INSERT INTO iam.workspace_memberships (workspace_id,principal_id,role,permissions) VALUES ($1,$2,'OWNER',ARRAY['loan:read','loan:write','knowledge:read'])",
    [id, principal],
  );
  const actor: ActorContext = {
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "WEBHOOK",
    membershipRole: "OWNER",
    grantedPermissions: ["loan:read", "loan:write", "knowledge:read"],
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
        stages: ["New enquiry", "Interested", "Documents pending", "Closed"],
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

async function addReadableAttachment(
  actor: ActorContext,
  identity: LoanContextIdentity,
): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO loan.lead_attachments(workspace_id,attachment_id,admission_id,contact_id,inbound_message_id,campaign_id,lead_id,binding_version,provider_account_id,provider_media_id,provider_sender,original_filename,mime_type,status,storage_key,byte_size,sha256,received_at,extraction_status,extracted_text)
    VALUES($1,$2::uuid,$3,'customer',$4,'campaign-a','lead-a',1,'whap-account',$2::text,'919999999999','salary.pdf','application/pdf','READY',$2::text,100,$5,clock_timestamp(),'SUCCEEDED','Salary slip. Net salary: INR 90000.')`,
    [
      actor.workspaceId,
      id,
      identity.admissionId,
      identity.inboundMessageId,
      "b".repeat(64),
    ],
  );
  return id;
}
