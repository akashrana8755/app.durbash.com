import { randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEmptyLoanWorkspaceData,
  type LoanMessage,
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

import type {
  LoanContextIdentity,
  LoanContextKnowledgeProvider,
  LoanContextSnapshot,
  LoanConversationSummary,
  LoanConversationControl,
} from "../loan-context/types.js";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanContextService } from "./postgres-loan-context-service.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";

const config = loadTestConfig();
const principal = principalId(randomUUID());
const workspaceIds: string[] = [];
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const at = "2026-09-25T12:00:00.000Z";
const clock = { now: () => new Date(at) };
const ids = { next: () => randomUUID() };
let database: PostgresConnection;
let unitOfWork: PostgresTenantUnitOfWork;
let workspace: PostgresLoanWorkspaceService;

function contextService(
  provider: LoanContextKnowledgeProvider = emptyKnowledge(),
) {
  return new PostgresLoanContextService(unitOfWork, provider, clock, ids);
}

function emptyKnowledge(): LoanContextKnowledgeProvider {
  return {
    search: async () => ({
      status: "EMPTY",
      matches: [],
      sourceFingerprint: "empty-knowledge-fixture",
    }),
  };
}

describe("PostgreSQL loan context engine", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      `INSERT INTO iam.principals
        (principal_id, principal_type, identity_provider, external_subject, display_name)
       VALUES ($1::uuid, 'HUMAN', 'loan-context-test', $1::text, 'Loan context test')`,
      [principal],
    );
    database = new PostgresConnection({
      url: config.database.url,
      poolMin: 0,
      poolMax: 3,
      applicationName: "loan-context-integration",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 5000,
    });
    await database.assertRuntimeRole("durbash_app");
    unitOfWork = new PostgresTenantUnitOfWork(database);
    workspace = new PostgresLoanWorkspaceService(unitOfWork);
  });

  afterAll(async () => {
    await database?.destroy();
    // This suite removes only its randomly allocated tenants, never shared data.
    if (workspaceIds.length) {
      await admin.query(
        "DELETE FROM platform.workspaces WHERE workspace_id = ANY($1::uuid[])",
        [workspaceIds],
      );
    }
    await admin.query("DELETE FROM iam.principals WHERE principal_id = $1", [
      principal,
    ]);
    await admin.end();
  });

  it("builds from a persisted admission with agent JSON, current CRM and every unsummarized message", async () => {
    const fixture = await createFixture(19);
    let captured: LoanContextSnapshot | undefined;
    const service = contextService({
      search: async (_actor, snapshot) => {
        captured = snapshot;
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "no-approved-matches",
        };
      },
    });

    const result = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(captured?.identity).toEqual(fixture.identity);
    expect(captured?.contact.name).toBe("Rahul Context");
    expect(captured?.lead.details?.monthlyIncome).toBe(55000);
    expect(captured?.lead.id).toBe("lead-current");
    expect(captured?.campaign.documentIds).toEqual(["document-current"]);
    expect(
      captured?.agent.configuration?.document.advanced_settings.advanced_prompt,
    ).toContain("CURRENT_AGENT_INSTRUCTIONS");
    expect(captured?.recentMessages).toHaveLength(8);
    expect(new Set(result.trace.includedMessageIds)).toEqual(
      new Set(fixture.messageIds),
    );
    expect(
      result.trace.includedMessageIds.filter(
        (id) => id === fixture.identity.inboundMessageId,
      ),
    ).toHaveLength(1);
    expect(result.llmRequest.availableTools).toEqual([]);
    const prompt = JSON.stringify(result.llmRequest);
    expect(prompt).toContain("CURRENT_AGENT_INSTRUCTIONS");
    expect(prompt).toContain("55000");
    expect(prompt).not.toContain("OTHER_CAMPAIGN_PRIVATE_INSTRUCTIONS");
    expect(prompt).not.toContain("OTHER_LEAD_PRIVATE_NOTES");
    expect(prompt).not.toContain("durableMemory");
    const trace = JSON.stringify(
      await service.getTrace(fixture.actor, result.buildId),
    );
    expect(trace).toContain("loan-context-v1");
    expect(trace).not.toContain("Rahul Context");
    expect(trace).not.toContain("55000");
    expect(trace).not.toContain("CURRENT_AGENT_INSTRUCTIONS");
    expect(trace).not.toContain("What documents are required");
    const replay = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(replay.buildId).toBe(result.buildId);
  });

  it("does not trust caller-supplied campaign, lead, epoch or transcript cutoff", async () => {
    const fixture = await createFixture(2);
    const service = contextService();
    for (const patch of [
      { campaignId: "campaign-other" },
      { leadId: "lead-other" },
      { agentId: "agent-other" },
      { bindingVersion: "99" },
      {
        admittedThroughPosition: (
          BigInt(fixture.identity.admittedThroughPosition) + 1n
        ).toString(),
      },
      { inboundMessageId: fixture.messageIds[0]! },
    ]) {
      await expect(
        service.build(fixture.actor, { ...fixture.identity, ...patch }),
      ).rejects.toMatchObject({ code: "LOAN_CONTEXT_STALE_SCOPE" });
    }
  });

  it("loads the latest resume outside the recent window without exposing private notes as evidence", async () => {
    const fixture = await createFixture(12, false, true);
    let captured: LoanContextSnapshot | undefined;
    const service = contextService({
      search: async (_actor, snapshot) => {
        captured = snapshot;
        return { status: "EMPTY", matches: [], sourceFingerprint: "resumed" };
      },
    });
    await service.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[0]!,
      segments: [
        {
          ...summarySegment(fixture.messageIds[0]!),
          text: "The customer requested a human agent earlier.",
        },
      ],
    });
    const built = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    const resume = await admin.query<{ position: string; at: string }>(
      `SELECT position::text,payload->>'at' AS at FROM loan.messages WHERE workspace_id=$1 AND id='resume-note'`,
      [fixture.actor.workspaceId],
    );
    const expected: LoanConversationControl = {
      mode: "AI",
      latestTransition: {
        kind: "RETURN_TO_AI",
        messageId: "resume-note",
        position: resume.rows[0]!.position,
        at: resume.rows[0]!.at,
      },
    };
    expect(captured?.conversationControl).toEqual(expected);
    expect(captured?.recentMessages.map((message) => message.id)).not.toContain(
      "resume-note",
    );
    expect(captured?.recentMessages).toHaveLength(8);
    const prompt = JSON.parse(built.llmRequest.messages[1]!.content) as {
      conversationControl: LoanConversationControl;
      summary: { segments: { text: string }[] };
    };
    expect(prompt.conversationControl).toEqual(expected);
    expect(prompt.summary.segments[0]?.text).toContain(
      "requested a human agent earlier",
    );
    expect(JSON.stringify(built.llmRequest)).not.toContain(
      "PRIVATE CONTROL NOTE",
    );
    expect(JSON.stringify(built.llmRequest)).not.toContain(
      "PRIVATE ORDINARY NOTE",
    );
    expect(built.trace.includedMessageIds).not.toContain("resume-note");
    expect(built.trace.summaryEvidenceMessageIds).toContain("message-1");
  });

  it("pins the control transition even when handoff and resume leave mode and CRM revision unchanged", async () => {
    const fixture = await createFixture(3);
    const previous = await contextService().buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    const service = contextService({
      search: async () => {
        for (const [id, text] of [
          ["handoff-during-build", "Conversation assigned to advisor Neha."],
          [
            "resume-during-build",
            "Conversation assigned to AI assistant for follow-ups.",
          ],
        ]) {
          await workspace.appendMessage(fixture.actor, {
            id: id!,
            contactId: "contact-1",
            direction: "note",
            text: text!,
            sender: "Advisor",
            at,
          });
        }
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "empty-knowledge-fixture",
        };
      },
    });
    await expect(
      service.buildAdmission(fixture.actor, fixture.identity.admissionId),
    ).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
      retryable: true,
    });
    const rebuilt = await contextService().buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(rebuilt.sources.workspaceRevision).toBe(
      previous.sources.workspaceRevision,
    );
    expect(rebuilt.sources.sourceFingerprint).not.toBe(
      previous.sources.sourceFingerprint,
    );
    expect(rebuilt.buildId).not.toBe(previous.buildId);
    expect(JSON.stringify(rebuilt.llmRequest)).toContain("resume-during-build");
  });

  it("rejects cross-workspace admissions and trace reads", async () => {
    const source = await createFixture(2);
    const outsider = await createFixture(1);
    const service = contextService();
    const built = await service.buildAdmission(
      source.actor,
      source.identity.admissionId,
    );
    await expect(
      service.buildAdmission(outsider.actor, source.identity.admissionId),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_NOT_FOUND" });
    await expect(
      service.build(outsider.actor, source.identity),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_STALE_SCOPE" });
    await expect(
      service.getTrace(outsider.actor, built.buildId),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_NOT_FOUND" });
  });

  it("uses summary coverage plus the last eight messages without losing the remaining raw delta", async () => {
    const fixture = await createFixture(22);
    let captured: LoanContextSnapshot | undefined;
    const service = contextService({
      search: async (_actor, snapshot) => {
        captured = snapshot;
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "summary-fixture",
        };
      },
    });
    await service.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[9]!,
      segments: [summarySegment(fixture.messageIds[0]!)],
    });

    const built = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(captured?.summary?.throughPosition).toBe(fixture.positions[9]);
    expect(captured?.recentMessages).toHaveLength(8);
    const included = new Set(built.trace.includedMessageIds);
    for (const id of fixture.messageIds.slice(10))
      expect(included.has(id)).toBe(true);
    expect(included.has(fixture.messageIds[0]!)).toBe(false);
    expect(built.sources.summaryVersion).toBe(1);
    expect(JSON.stringify(built.llmRequest)).toContain(
      "SUMMARY_FIRST_MESSAGES",
    );
  });

  it("rejects unknown, cross-contact and post-watermark summary evidence", async () => {
    const fixture = await createFixture(5);
    await workspace.appendMessage(fixture.actor, {
      id: "other-contact-message",
      contactId: "contact-other",
      direction: "inbound",
      text: "Information belonging to another customer.",
      sender: "Other customer",
      at,
    });
    const service = contextService();
    for (const evidenceId of [
      "unknown-message",
      "other-contact-message",
      fixture.messageIds[4]!,
    ]) {
      await expect(
        service.saveSummary(fixture.actor, {
          contactId: "contact-1",
          expectedVersion: 0,
          throughPosition: fixture.positions[2]!,
          segments: [summarySegment(evidenceId)],
        }),
      ).rejects.toMatchObject({
        code: "LOAN_CONTEXT_SUMMARY_EVIDENCE_INVALID",
      });
    }
    // Rejected candidates must not consume a summary version.
    await service.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[2]!,
      segments: [summarySegment(fixture.messageIds[0]!)],
    });
    const built = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(built.sources.summaryVersion).toBe(1);
  });

  it("fences concurrent summary writers and refuses coverage regression", async () => {
    const fixture = await createFixture(6);
    const service = contextService();
    const initial = {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[3]!,
      segments: [summarySegment(fixture.messageIds[0]!)],
    };
    await service.saveSummary(fixture.actor, initial);
    await expect(
      service.saveSummary(fixture.actor, {
        ...initial,
        throughPosition: fixture.positions[4]!,
      }),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_SUMMARY_CONFLICT" });
    await expect(
      service.saveSummary(fixture.actor, {
        ...initial,
        expectedVersion: 1,
        throughPosition: fixture.positions[1]!,
      }),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_SUMMARY_CONFLICT" });
    const built = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(built.sources.summaryVersion).toBe(1);
    expect(built.sources.summaryThroughPosition).toBe(fixture.positions[3]);
  });

  it("uses an older summary version when a later summary extends beyond this admitted message", async () => {
    const fixture = await createFixture(12);
    let captured: LoanContextSnapshot | undefined;
    const service = contextService({
      search: async (_actor, snapshot) => {
        captured = snapshot;
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "future-summary-fixture",
        };
      },
    });
    await service.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[4]!,
      segments: [summarySegment(fixture.messageIds[0]!)],
    });
    await workspace.appendMessage(fixture.actor, {
      id: "future-message",
      contactId: "contact-1",
      direction: "outbound",
      text: "FUTURE_TRANSCRIPT_INFORMATION",
      sender: "Advisor",
      at,
    });
    const future = await admin.query<{ position: string }>(
      "SELECT position::text FROM loan.messages WHERE workspace_id = $1 AND id = 'future-message'",
      [fixture.actor.workspaceId],
    );
    await service.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 1,
      throughPosition: future.rows[0]!.position,
      segments: [
        {
          scope: "CONTACT",
          campaignId: null,
          leadId: null,
          text: "FUTURE_SUMMARY_INFORMATION",
          evidenceMessageIds: ["future-message"],
        },
      ],
    });
    const built = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(captured?.summary?.version).toBe(1);
    expect(built.sources.summaryVersion).toBe(1);
    expect(built.trace.includedMessageIds).not.toContain("future-message");
    expect(JSON.stringify(built.llmRequest)).not.toContain(
      "FUTURE_SUMMARY_INFORMATION",
    );
    expect(JSON.stringify(built.llmRequest)).not.toContain(
      "FUTURE_TRANSCRIPT_INFORMATION",
    );
  });

  it("rejects evidence attributed to a different lead than its summary segment", async () => {
    const fixture = await createFixture(3);
    const service = contextService();
    await expect(
      service.saveSummary(fixture.actor, {
        contactId: "contact-1",
        expectedVersion: 0,
        throughPosition: fixture.positions[1]!,
        segments: [
          {
            scope: "LEAD",
            campaignId: "campaign-other",
            leadId: "lead-other",
            text: "This would wrongly relabel another loan's facts.",
            evidenceMessageIds: [fixture.messageIds[0]!],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_SUMMARY_EVIDENCE_INVALID" });
  });

  it("suppresses a context build when the active campaign changes during retrieval", async () => {
    const fixture = await createFixture(3);
    const service = contextService({
      search: async () => {
        await admin.query(
          `UPDATE loan.whatsapp_bindings
           SET campaign_id = 'campaign-other', lead_id = 'lead-other', agent_id = 'agent-other',
               binding_version = binding_version + 1, activation_id = $2
           WHERE workspace_id = $1 AND contact_id = 'contact-1'`,
          [fixture.actor.workspaceId, randomUUID()],
        );
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "stale-binding-fixture",
        };
      },
    });
    await expect(
      service.buildAdmission(fixture.actor, fixture.identity.admissionId),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_STALE_SCOPE" });
  });

  it("allows rebuilding the same admission when CRM facts change during retrieval", async () => {
    const fixture = await createFixture(3);
    const service = contextService({
      search: async () => {
        await admin.query(
          `UPDATE loan.applications
           SET payload = jsonb_set(payload, '{details,monthlyIncome}', '65000'::jsonb)
           WHERE workspace_id = $1 AND id = 'lead-current'`,
          [fixture.actor.workspaceId],
        );
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "stale-crm-fixture",
        };
      },
    });
    await expect(
      service.buildAdmission(fixture.actor, fixture.identity.admissionId),
    ).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
      retryable: true,
    });
    const rebuilt = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(rebuilt.disposition).toBe("DEGRADED");
    expect(JSON.stringify(rebuilt.llmRequest)).toContain("65000");
  });

  it("keeps the same attested context when other leads and campaign delivery statistics change", async () => {
    const fixture = await createFixture(3);
    const service = contextService();
    const before = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    await admin.query(
      `UPDATE loan.contacts SET payload=jsonb_set(payload,'{city}','"Mumbai"'::jsonb) WHERE workspace_id=$1 AND id='contact-other'`,
      [fixture.actor.workspaceId],
    );
    await admin.query(
      `UPDATE loan.applications SET payload=jsonb_set(payload,'{amount}','900000'::jsonb) WHERE workspace_id=$1 AND id='lead-other'`,
      [fixture.actor.workspaceId],
    );
    await admin.query(
      `UPDATE loan.campaigns SET payload=jsonb_set(jsonb_set(payload,'{leads,0,delivery}','"Read"'::jsonb),'{leads,0,replied}','true'::jsonb) WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    await admin.query(
      `UPDATE loan.workspaces SET revision=revision+1 WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    const after = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    expect(before.sources.dependencyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(after.buildId).toBe(before.buildId);
    expect(after.sources).toEqual(before.sources);
  });

  it("does not abandon retrieval because another customer's CRM changes during it", async () => {
    const fixture = await createFixture(3);
    const service = contextService({
      search: async () => {
        await admin.query(
          `UPDATE loan.contacts SET payload=jsonb_set(payload,'{city}','"Mumbai"'::jsonb) WHERE workspace_id=$1 AND id='contact-other'`,
          [fixture.actor.workspaceId],
        );
        await admin.query(
          `UPDATE loan.workspaces SET revision=revision+1 WHERE workspace_id=$1`,
          [fixture.actor.workspaceId],
        );
        return {
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "unrelated-edit",
        };
      },
    });
    await expect(
      service.buildAdmission(fixture.actor, fixture.identity.admissionId),
    ).resolves.toMatchObject({ disposition: "DEGRADED" });
  });

  it("retries source changes detected by the final in-transaction knowledge fingerprint", async () => {
    const fixture = await createFixture(3);
    const checked: string[] = [];
    const service = contextService({
      search: async () => ({
        status: "EMPTY",
        matches: [],
        sourceFingerprint: "retrieved-source-version",
      }),
      fingerprint: async () => {
        checked.push("external");
        return "retrieved-source-version";
      },
      fingerprintInScope: async (_actor, _snapshot, scope) => {
        expect(scope.workspaceId).toBe(fixture.actor.workspaceId);
        checked.push("in-transaction");
        return "new-publication-version";
      },
    });
    await expect(
      service.buildAdmission(fixture.actor, fixture.identity.admissionId),
    ).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
      retryable: true,
    });
    expect(checked).toEqual(["external", "in-transaction"]);
    const saved = await admin.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM loan.context_builds WHERE workspace_id=$1 AND admission_id=$2",
      [fixture.actor.workspaceId, fixture.identity.admissionId],
    );
    expect(saved.rows[0]?.count).toBe(0);
  });

  it("excludes inactive-lead summary segments and already summarized old messages", async () => {
    const fixture = await createFixture(12, true);
    const service = contextService();
    await service.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[2]!,
      segments: [
        {
          scope: "LEAD",
          campaignId: "campaign-other",
          leadId: "lead-other",
          text: "OLD_HOME_LOAN_ONLY_SUMMARY",
          evidenceMessageIds: [fixture.messageIds[0]!],
        },
        summarySegment(fixture.messageIds[1]!),
      ],
    });
    const built = await service.buildAdmission(
      fixture.actor,
      fixture.identity.admissionId,
    );
    const serialized = JSON.stringify(built.llmRequest);
    expect(serialized).toContain("SUMMARY_FIRST_MESSAGES");
    expect(serialized).not.toContain("OLD_HOME_LOAN_ONLY_SUMMARY");
    expect(serialized).not.toContain("OLD_HOME_LOAN_ONLY_MESSAGE");
  });
});

function summarySegment(
  evidenceId: string,
): LoanConversationSummary["segments"][number] {
  return {
    scope: "LEAD",
    campaignId: "campaign-current",
    leadId: "lead-current",
    text: "SUMMARY_FIRST_MESSAGES: Customer provided details about this personal loan.",
    evidenceMessageIds: [evidenceId],
  };
}

interface Fixture {
  readonly actor: ActorContext;
  readonly identity: LoanContextIdentity;
  readonly messageIds: string[];
  readonly positions: string[];
}

async function createFixture(
  count: number,
  priorCampaign = false,
  controlHistory = false,
): Promise<Fixture> {
  const actor = await createActor();
  const data = fixtureData();
  data.messages = Array.from({ length: count }, (_, index): LoanMessage => ({
    id: `message-${index + 1}`,
    contactId: "contact-1",
    text:
      controlHistory && index === 0
        ? "Connect me with a human agent"
        : priorCampaign && index === 0
          ? "OLD_HOME_LOAN_ONLY_MESSAGE"
          : index === count - 1
            ? "What documents are required for my personal loan?"
            : `Customer detail ${index + 1}; preserve this unsummarized correction.`,
    direction: "inbound",
    sender: "Rahul",
    at: new Date(Date.parse(at) + index * 1000).toISOString(),
  }));
  if (controlHistory) {
    data.messages.splice(
      1,
      0,
      ...[
        [
          "handoff-note",
          "Conversation assigned to advisor Neha. PRIVATE CONTROL NOTE",
        ],
        [
          "resume-note",
          "Conversation assigned to AI assistant for follow-ups. PRIVATE CONTROL NOTE",
        ],
        ["ordinary-note", "PRIVATE ORDINARY NOTE"],
      ].map(([id, text], index): LoanMessage => ({
        id: id!,
        contactId: "contact-1",
        direction: "note",
        text: text!,
        sender: "Advisor",
        at: new Date(Date.parse(at) + (index + 1) * 100).toISOString(),
      })),
    );
  }
  await workspace.importWorkspace(actor, { expectedRevision: 0, data });
  await admin.query(
    `INSERT INTO loan.whatsapp_bindings
      (workspace_id, contact_id, campaign_id, lead_id, agent_id,
       binding_version, active, activation_id)
     VALUES ($1, 'contact-1', 'campaign-current', 'lead-current', 'agent-current', $3, true, $2)`,
    [actor.workspaceId, randomUUID(), priorCampaign ? 2 : 1],
  );
  const messages = await admin.query<{ id: string; position: string }>(
    `SELECT id, position::text FROM loan.messages WHERE workspace_id = $1 AND direction<>'note' ORDER BY loan.messages.position`,
    [actor.workspaceId],
  );
  const final = messages.rows.at(-1)!;
  const identity: LoanContextIdentity = {
    admissionId: randomUUID(),
    workspaceId: actor.workspaceId,
    contactId: "contact-1",
    campaignId: "campaign-current",
    leadId: "lead-current",
    agentId: "agent-current",
    bindingVersion: priorCampaign ? "2" : "1",
    inboundMessageId: final.id,
    admittedThroughPosition: final.position,
  };
  for (const row of messages.rows) {
    const prior = priorCampaign && row.id === messages.rows[0]!.id;
    const campaign = prior ? "other" : "current";
    await admin.query(
      `INSERT INTO loan.whatsapp_admissions
        (workspace_id, admission_id, account_id, provider_message_id, payload_hash,
         contact_id, inbound_message_id, admitted_through_position,
         campaign_id, lead_id, agent_id, binding_version, status)
       VALUES ($1, $2, 'context-test-account', $3, $4,
         'contact-1', $3, $5, $7, $8, $9, $10, $6)`,
      [
        actor.workspaceId,
        row.id === final.id ? identity.admissionId : randomUUID(),
        row.id,
        "a".repeat(64),
        row.position,
        row.id === final.id ? "ADMITTED" : "COMPLETED",
        `campaign-${campaign}`,
        `lead-${campaign}`,
        `agent-${campaign}`,
        prior ? "1" : identity.bindingVersion,
      ],
    );
  }
  return {
    actor,
    identity,
    messageIds: messages.rows.map((row) => row.id),
    positions: messages.rows.map((row) => row.position),
  };
}

async function createActor(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  await admin.query(
    "INSERT INTO platform.workspaces (workspace_id, slug, display_name) VALUES ($1, $2, 'Loan context test')",
    [id, `context-test-${id}`],
  );
  workspaceIds.push(id);
  await admin.query(
    "INSERT INTO iam.workspace_memberships (workspace_id, principal_id, role) VALUES ($1, $2, 'OWNER')",
    [id, principal],
  );
  return {
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "DEV_JWT",
    membershipRole: "OWNER",
    grantedPermissions: [
      "loan:read",
      "loan:write",
      "knowledge:read",
      "knowledge:write",
    ],
    permissionsVersion: 1,
  };
}

function fixtureData(): LoanWorkspaceData {
  const data = createEmptyLoanWorkspaceData();
  data.contacts = [
    {
      id: "contact-1",
      name: "Rahul Context",
      phone: "+919998887777",
      city: "Pune",
      language: "Hindi",
      group: "Context fixture",
      consent: "Opted in",
      owner: "AI",
      occupation: "Engineer",
      employer: "Example employer",
    },
    {
      id: "contact-other",
      name: "Other customer",
      phone: "+919998887776",
      city: "Pune",
      language: "Hindi",
      group: "Context fixture",
      consent: "Opted in",
      owner: "AI",
    },
  ];
  for (const label of ["current", "other"] as const) {
    const product = label === "current" ? "Personal loan" : "Home loan";
    data.applications.push({
      id: `lead-${label}`,
      contactId: "contact-1",
      product,
      amount: 700000,
      stage: "Documents pending",
      stageEnteredAt: at,
      lender: "Example lender",
      documents: [{ name: "Salary slip", received: false }],
      details: {
        monthlyIncome: 55000,
        notes:
          label === "current" ? "Current request" : "OTHER_LEAD_PRIVATE_NOTES",
      },
    });
    data.agents.push({
      id: `agent-${label}`,
      name: `Agent ${label}`,
      role: "Loan assistance",
      initials: "LA",
      active: true,
      languages: ["Hindi"],
      handoff: "Advisor",
      configuration: {
        fileName: `agent-${label}.json`,
        importedAt: at,
        revision: 1,
        document: {
          id: `graph-${label}`,
          title: `Loan agent ${label}`,
          ai_name: "Loan assistant",
          type: "whatsapp",
          lang: "hi",
          version: 1,
          advanced_settings: {
            advanced_prompt:
              label === "current"
                ? "CURRENT_AGENT_INSTRUCTIONS: Explain required documents using campaign evidence."
                : "OTHER_CAMPAIGN_PRIVATE_INSTRUCTIONS",
          },
          flow: {
            id: `flow-${label}`,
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
                  prompt: "Explain the required loan documents.",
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
                  prompt: "Finish the current assistance step.",
                  outcomes: [],
                },
              },
            ],
            edges: [
              {
                id: "edge-1",
                source: "start",
                target: "end",
                sourceHandle: "Complete",
              },
            ],
          },
        },
      },
    });
    data.funnels.push({
      id: `funnel-${label}`,
      name: `Funnel ${label}`,
      product,
      stages: ["New enquiry", "Documents pending", "Closed"],
    });
    data.documents.push({
      id: `document-${label}`,
      name: `Document guide ${label}`,
      product,
      purpose: "Agent reference",
      size: "1 KB",
      updatedAt: at,
    });
    data.campaigns.push({
      id: `campaign-${label}`,
      name: `Campaign ${label}`,
      product,
      objective: "Collect documents",
      status: "Active",
      agentId: `agent-${label}`,
      owner: "Advisor",
      audience: "Context fixture",
      leads: [
        {
          contactId: "contact-1",
          applicationId: `lead-${label}`,
          delivery: "Read",
          replied: true,
        },
      ],
      documentIds: [`document-${label}`],
      funnelId: `funnel-${label}`,
      templateId: "template-1",
      schedule: "Now",
      createdAt: at,
    });
  }
  data.templates = [
    {
      id: "template-1",
      name: "Documents",
      language: "Hindi",
      category: "Utility",
      status: "Approved",
      body: "Please share your documents.",
    },
  ];
  return data;
}
