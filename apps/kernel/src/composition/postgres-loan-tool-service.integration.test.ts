import { randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";

import {
  createEmptyLoanWorkspaceData,
  type LoanMessage,
  type LoanWorkspaceData,
} from "@durbash/contracts";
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

import type {
  LoanContextIdentity,
  LoanContextPackage,
} from "../loan-context/types.js";
import type {
  LoanToolAction,
  LoanTurnOutput,
} from "../loan-tools/contracts.js";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanContextService } from "./postgres-loan-context-service.js";
import { PostgresLoanToolService } from "./postgres-loan-tool-service.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { readLoanContextDependencies } from "./postgres-loan-context-dependencies.js";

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
let service: PostgresLoanToolService;
let contexts: PostgresLoanContextService;

interface Fixture {
  actor: ActorContext;
  identity: LoanContextIdentity;
  messageIds: string[];
  positions: string[];
}
interface Prepared {
  context: LoanContextPackage;
  output: LoanTurnOutput;
  executionId: string;
  token: string;
  options?: { turnId: string; round: 2 };
}

function proposal(
  actions: readonly LoanToolAction[],
  evidence = "message-3",
): LoanTurnOutput {
  return {
    intent: {
      primary: "provide_loan_details",
      secondary: [],
      confidence: 0.9,
      evidenceMessageIds: [evidence],
    },
    sentiment: {
      label: "NEUTRAL",
      confidence: 0.9,
      evidenceMessageIds: [evidence],
    },
    replyDraft: {
      text: "Thank you for the information.",
      language: "en",
      evidenceRefs: [evidence],
    },
    proposedActions: actions,
  };
}
function action<T extends LoanToolAction["tool"]>(
  tool: T,
  args: Extract<LoanToolAction, { tool: T }>["arguments"],
  evidence = "message-3",
  attachments: string[] = [],
): LoanToolAction {
  return {
    id: tool,
    tool,
    arguments: args,
    evidenceMessageIds: [evidence],
    evidenceAttachmentIds: attachments,
  } as LoanToolAction;
}

describe("PostgreSQL admitted loan tool execution", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      `INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','loan-tool-test',$1::text,'Loan tool test')`,
      [principal],
    );
    database = new PostgresConnection({
      url: config.database.url,
      poolMin: 0,
      poolMax: 3,
      applicationName: "loan-tool-integration",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 5000,
    });
    await database.assertRuntimeRole("durbash_app");
    unitOfWork = new PostgresTenantUnitOfWork(database);
    workspace = new PostgresLoanWorkspaceService(unitOfWork);
    service = new PostgresLoanToolService(unitOfWork, clock, ids);
    contexts = new PostgresLoanContextService(
      unitOfWork,
      {
        search: async () => ({
          status: "EMPTY",
          matches: [],
          sourceFingerprint: "no-campaign-document-matches",
        }),
      },
      clock,
      ids,
      { enableTools: true },
    );
  });

  afterAll(async () => {
    await database?.destroy();
    if (workspaceIds.length)
      await admin.query(
        "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
        [workspaceIds],
      );
    await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
      principal,
    ]);
    await admin.end();
  });

  it("atomically applies CRM, document classification, stage, callback and summary with unverified provenance and one audit per action", async () => {
    const fixture = await createFixture();
    const attachment = await addAttachment(fixture);
    const prepared = await prepare(fixture, [
      action("update_contact_details", {
        fields: { name: "Rahul Sharma", city: "Mumbai" },
      }),
      action("update_lead_details", {
        fields: { amount: 650000, monthlyIncome: 85000, existingEmi: 0 },
      }),
      action(
        "classify_lead_document",
        {
          attachmentId: attachment,
          documentType: "Salary slip",
          checklistItem: "Salary slip",
        },
        "message-3",
        [attachment],
      ),
      action("change_funnel_stage", {
        stage: "Documents pending",
        reason: "Customer has shared the first document",
      }),
      action("set_next_action", {
        description: "Advisor callback requested",
        dueAt: "2026-09-26T10:00:00+05:30",
      }),
      action("save_conversation_summary", {
        throughPosition: fixture.identity.admittedThroughPosition,
        segments: [
          {
            scope: "LEAD",
            text: "Customer requested 650000 and reported monthly income 85000 with no EMI.",
            evidenceMessageIds: ["message-3"],
          },
        ],
      }),
    ]);
    const result = await execute(fixture, prepared);
    expect(result.results).toHaveLength(6);
    expect(result.results.every((item) => item.status === "APPLIED")).toBe(
      true,
    );
    expect(result.summaryVersion).toBe(1);
    expect(result.suppressReply).toBe(false);
    const records = await readRecords(fixture);
    expect(records.contact.name).toBe("Rahul Sharma");
    expect(records.contact.city).toBe("Mumbai");
    expect(records.lead).toMatchObject({
      amount: 650000,
      stage: "Documents pending",
      details: {
        monthlyIncome: 85000,
        existingEmi: 0,
        nextAction: "Advisor callback requested",
      },
    });
    expect(records.lead.documents[0]).toMatchObject({ received: true });
    expect(records.lead.documents[0]?.verified).not.toBe(true);
    const files = await admin.query(
      `SELECT lead_id,campaign_id,verified,document_type,checklist_name FROM loan.lead_attachments WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(files.rows).toEqual([
      {
        lead_id: "lead-current",
        campaign_id: "campaign-current",
        verified: false,
        document_type: "Salary slip",
        checklist_name: "Salary slip",
      },
    ]);
    const tasks = await admin.query<{
      payload: LoanWorkspaceData["tasks"][number];
    }>(`SELECT payload FROM loan.tasks WHERE workspace_id=$1`, [
      fixture.actor.workspaceId,
    ]);
    expect(tasks.rows[0]?.payload).toMatchObject({
      applicationId: "lead-current",
      due: "2026-09-26T04:30:00.000Z",
      completed: false,
    });
    const sources = await admin.query<{ source: string }>(
      `SELECT entity_type,field_name,source,evidence_message_ids FROM loan.crm_field_sources WHERE workspace_id=$1 ORDER BY field_name`,
      [fixture.actor.workspaceId],
    );
    expect(sources.rows).toHaveLength(5);
    expect(sources.rows.every((row) => row.source === "CUSTOMER_MESSAGE")).toBe(
      true,
    );
    const audit = await admin.query<{
      status: string;
      evidence: { messageIds: string[] };
    }>(
      `SELECT tool_name,status,evidence,changes FROM loan.tool_audit WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(audit.rows).toHaveLength(6);
    expect(
      audit.rows.every(
        (row) =>
          row.status === "APPLIED" &&
          row.evidence.messageIds.includes("message-3"),
      ),
    ).toBe(true);
  });

  it("returns the committed result on duplicate execution without repeating writes and rejects a conflicting replay", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("set_next_action", {
        description: "Call back",
        dueAt: "2026-09-26T10:00:00Z",
      }),
    ]);
    const first = await execute(fixture, prepared);
    const replay = await execute(fixture, prepared);
    expect(replay).toEqual(first);
    const count = await admin.query(
      `SELECT (SELECT count(*)::int FROM loan.tasks WHERE workspace_id=$1) tasks,(SELECT count(*)::int FROM loan.tool_executions WHERE workspace_id=$1) executions,(SELECT count(*)::int FROM loan.tool_audit WHERE workspace_id=$1) audit`,
      [fixture.actor.workspaceId],
    );
    expect(count.rows[0]).toEqual({ tasks: 1, executions: 1, audit: 1 });
    await expect(
      execute(fixture, {
        ...prepared,
        output: proposal([
          action("set_next_action", {
            description: "Altered callback",
            dueAt: null,
          }),
        ]),
      }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_REPLAY_CONFLICT" });
  });

  it("executes a second attested batch against fresh post-tool context and replays either round independently", async () => {
    const fixture = await createFixture();
    const first = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
    ]);
    const firstResult = await execute(fixture, first);
    const second = await prepareContinuation(fixture, first, [
      action("update_lead_details", { fields: { amount: 650000 } }),
      action("save_conversation_summary", {
        throughPosition: fixture.identity.admittedThroughPosition,
        segments: [
          {
            scope: "LEAD",
            text: "Requested 650000.",
            evidenceMessageIds: ["message-3"],
          },
        ],
      }),
    ]);
    expect(second.context.buildId).not.toBe(first.context.buildId);
    const secondResult = await execute(fixture, second);
    expect(
      secondResult.results.every((item) => item.status === "APPLIED"),
    ).toBe(true);
    expect(secondResult.summaryVersion).toBe(1);
    expect(await execute(fixture, second)).toEqual(secondResult);
    expect(await execute(fixture, first)).toEqual(firstResult);
    const rows = await admin.query<{ round: number }>(
      "SELECT round FROM loan.tool_executions WHERE workspace_id=$1 ORDER BY round",
      [fixture.actor.workspaceId],
    );
    expect(rows.rows).toEqual([{ round: 1 }, { round: 2 }]);
    expect((await readRecords(fixture)).lead.amount).toBe(650000);
    const saved = await admin.query<{
      context_json: LoanContextPackage;
      model_output: LoanTurnOutput;
    }>(
      "SELECT context_json,model_output FROM loan.response_turns WHERE workspace_id=$1 AND turn_id=$2",
      [fixture.actor.workspaceId, first.executionId],
    );
    expect(saved.rows[0]?.context_json).toEqual(
      JSON.parse(JSON.stringify(first.context)),
    );
    expect(saved.rows[0]?.model_output).toEqual(first.output);
  });

  it("allows corrected previously rejected tools in the second batch", async () => {
    const fixture = await createFixture();
    const first = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
      action("change_funnel_stage", {
        stage: "Under review",
        reason: "Customer shared details",
      }),
    ]);
    expect(
      (await execute(fixture, first)).results.every(
        (item) => item.status === "REJECTED",
      ),
    ).toBe(true);
    const second = await prepareContinuation(fixture, first, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
      action("change_funnel_stage", {
        stage: "Documents pending",
        reason: "Customer is submitting documents",
      }),
    ]);
    expect(
      (await execute(fixture, second)).results.every(
        (item) => item.status === "APPLIED",
      ),
    ).toBe(true);
    const records = await readRecords(fixture);
    expect(records.contact.city).toBe("Mumbai");
    expect(records.lead.stage).toBe("Documents pending");
  });

  it("rejects the entire second batch when any tool already applied, preserving the first batch", async () => {
    const fixture = await createFixture();
    const initialAmount = (await readRecords(fixture)).lead.amount;
    const first = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
    ]);
    const second = await prepareContinuation(fixture, first, [
      action("update_contact_details", { fields: { city: "Pune" } }),
      action("update_lead_details", { fields: { amount: 650000 } }),
    ]);
    const result = await execute(fixture, second);
    expect(result.results).toHaveLength(2);
    expect(
      result.results.every(
        (item) =>
          item.status === "REJECTED" && item.code === "TOOL_ALREADY_APPLIED",
      ),
    ).toBe(true);
    expect(result.suppressReply).toBe(true);
    const records = await readRecords(fixture);
    expect(records.contact.city).toBe("Mumbai");
    expect(records.lead.amount).toBe(initialAmount);
  });

  it("rejects forged continuation proposals, execution identities and third rounds", async () => {
    const fixture = await createFixture();
    const first = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
    ]);
    const second = await prepareContinuation(fixture, first, [
      action("update_lead_details", { fields: { amount: 650000 } }),
    ]);
    await expect(
      execute(fixture, {
        ...second,
        output: proposal([
          action("update_lead_details", { fields: { amount: 1 } }),
        ]),
      }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_PROPOSAL_MISMATCH" });
    await expect(
      execute(fixture, { ...second, executionId: randomUUID() }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_PROPOSAL_MISMATCH" });
    await expect(
      execute(fixture, { ...second, context: first.context }),
    ).rejects.toMatchObject({ code: "LOAN_CONTEXT_SOURCE_CHANGED" });
    await expect(
      execute(fixture, { ...second, executionId: first.executionId }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_ROUND_INVALID" });
    await expect(
      execute(fixture, {
        ...second,
        options: {
          turnId: first.executionId,
          round: 3,
        } as unknown as NonNullable<Prepared["options"]>,
      }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_ROUND_INVALID" });
    await expect(
      execute(fixture, { ...second, token: randomUUID() }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_LEASE_LOST" });
    expect((await execute(fixture, second)).results[0]?.status).toBe("APPLIED");
    await expect(
      execute(fixture, { ...second, executionId: randomUUID() }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_REPLAY_CONFLICT" });
  });

  it("requires the persisted first result to match the committed first execution before continuing", async () => {
    const fixture = await createFixture();
    const first = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
    ]);
    const second = await prepareContinuation(fixture, first, [
      action("update_lead_details", { fields: { amount: 650000 } }),
    ]);
    for (const result of [
      null,
      {
        results: [],
        workspaceRevision: "1",
        summaryVersion: null,
        suppressReply: false,
      },
    ]) {
      await admin.query(
        "UPDATE loan.response_turns SET tool_result=$3::jsonb WHERE workspace_id=$1 AND turn_id=$2",
        [
          fixture.actor.workspaceId,
          first.executionId,
          result === null ? null : JSON.stringify(result),
        ],
      );
      await expect(execute(fixture, second)).rejects.toMatchObject({
        code: "LOAN_TOOL_PREVIOUS_ROUND_MISMATCH",
      });
    }
    const rows = await admin.query(
      "SELECT round FROM loan.tool_executions WHERE workspace_id=$1",
      [fixture.actor.workspaceId],
    );
    expect(rows.rows).toEqual([{ round: 1 }]);
  });

  it("reschedules the existing tool callback across turns without altering operator tasks or inventing cancellation", async () => {
    const fixture = await createFixture();
    const manualTask = {
      id: "operator-task",
      contactId: "contact-1",
      applicationId: "lead-current",
      title: "Operator review",
      kind: "Follow-up",
      due: "2026-09-26T09:00:00.000Z",
      completed: false,
    };
    await admin.query(
      `INSERT INTO loan.tasks(workspace_id,id,position,payload) VALUES($1,'operator-task',0,$2::jsonb)`,
      [fixture.actor.workspaceId, JSON.stringify(manualTask)],
    );
    const first = await prepare(fixture, [
      action("set_next_action", {
        description: "Callback tomorrow",
        dueAt: "2026-09-26T10:00:00Z",
      }),
    ]);
    expect((await execute(fixture, first)).results[0]?.status).toBe("APPLIED");
    const created = await admin.query<{
      id: string;
      position: number;
      payload: LoanWorkspaceData["tasks"][number];
    }>(
      `SELECT id,position,payload FROM loan.tasks WHERE workspace_id=$1 AND id<>'operator-task'`,
      [fixture.actor.workspaceId],
    );
    expect(created.rows).toHaveLength(1);
    const task = created.rows[0]!;

    const next = await nextMessage(
      fixture,
      "Please move the callback to September 27 at 11:00 UTC.",
    );
    const reschedule = await prepare(next, [
      action(
        "set_next_action",
        { description: "Rescheduled callback", dueAt: "2026-09-27T11:00:00Z" },
        next.identity.inboundMessageId,
      ),
    ]);
    expect((await execute(next, reschedule)).results[0]?.status).toBe(
      "APPLIED",
    );
    const tasks = await admin.query<{
      id: string;
      position: number;
      payload: LoanWorkspaceData["tasks"][number];
    }>(
      `SELECT id,position,payload FROM loan.tasks WHERE workspace_id=$1 ORDER BY position`,
      [fixture.actor.workspaceId],
    );
    expect(tasks.rows).toHaveLength(2);
    expect(tasks.rows[0]?.payload).toEqual(manualTask);
    expect(tasks.rows[1]).toMatchObject({
      id: task.id,
      position: task.position,
      payload: {
        id: task.id,
        title: "Rescheduled callback",
        due: "2026-09-27T11:00:00.000Z",
        completed: false,
      },
    });
    const audit = await admin.query<{
      changes: {
        entity: string;
        recordId: string;
        before: unknown;
        after: unknown;
      }[];
    }>(
      `SELECT changes FROM loan.tool_audit WHERE workspace_id=$1 AND execution_id=$2`,
      [fixture.actor.workspaceId, reschedule.executionId],
    );
    expect(
      audit.rows[0]?.changes.find((change) => change.entity === "TASK"),
    ).toMatchObject({
      recordId: task.id,
      before: task.payload,
      after: tasks.rows[1]?.payload,
    });

    const unspecified = await nextMessage(
      next,
      "I will confirm the next preferred time later.",
    );
    const pending = await prepare(unspecified, [
      action(
        "set_next_action",
        { description: "Await preferred time", dueAt: null },
        unspecified.identity.inboundMessageId,
      ),
    ]);
    expect((await execute(unspecified, pending)).results[0]?.status).toBe(
      "APPLIED",
    );
    const retained = await admin.query<{
      payload: LoanWorkspaceData["tasks"][number];
    }>(`SELECT payload FROM loan.tasks WHERE workspace_id=$1 AND id=$2`, [
      fixture.actor.workspaceId,
      task.id,
    ]);
    expect(retained.rows[0]?.payload).toEqual(tasks.rows[1]?.payload);
  });

  it("rejects an entire batch if a stage skips required steps and leaves valid CRM actions unapplied", async () => {
    const fixture = await createFixture();
    const before = await readRecords(fixture);
    const prepared = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Delhi" } }),
      action("change_funnel_stage", {
        stage: "Under review",
        reason: "Customer requests it",
      }),
    ]);
    const result = await execute(fixture, prepared);
    expect(
      result.results.every(
        (row) =>
          row.status === "REJECTED" &&
          row.code === "FUNNEL_TRANSITION_NOT_ALLOWED",
      ),
    ).toBe(true);
    expect(result.suppressReply).toBe(true);
    expect(await readRecords(fixture)).toEqual(before);
    const provenance = await admin.query(
      `SELECT * FROM loan.crm_field_sources WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(provenance.rows).toHaveLength(0);
  });

  it("does not treat an uploaded but unverified checklist document as permission to submit the application", async () => {
    const fixture = await createFixture(3, "Documents pending");
    const attachment = await addAttachment(fixture);
    const prepared = await prepare(fixture, [
      action(
        "classify_lead_document",
        {
          attachmentId: attachment,
          documentType: "Salary slip",
          checklistItem: "Salary slip",
        },
        "message-3",
        [attachment],
      ),
      action("change_funnel_stage", {
        stage: "Application submitted",
        reason: "File was uploaded",
      }),
    ]);
    const result = await execute(fixture, prepared);
    expect(
      result.results.every(
        (row) =>
          row.status === "REJECTED" && row.code === "FUNNEL_REQUIREMENTS_UNMET",
      ),
    ).toBe(true);
    expect((await readRecords(fixture)).lead.documents[0]?.received).toBe(
      false,
    );
    const file = await admin.query<{ document_type: string | null }>(
      `SELECT document_type FROM loan.lead_attachments WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(file.rows[0]?.document_type).toBeNull();
  });

  it.each([
    ["handoff_to_advisor", { reason: "Customer requested a human advisor" }],
    [
      "record_contact_opt_out",
      { reason: "Customer explicitly requested no more messages" },
    ],
    [
      "close_lead",
      { outcome: "Withdrawn", reason: "Customer withdrew the loan enquiry" },
    ],
  ] as const)(
    "applies terminal action %s and suppresses automated reply",
    async (tool, args) => {
      const fixture = await createFixture();
      const prepared = await prepare(fixture, [action(tool, args)]);
      const result = await execute(fixture, prepared);
      expect(result.results[0], JSON.stringify(result.results)).toMatchObject({
        status: "APPLIED",
      });
      expect(result.suppressReply).toBe(true);
      const records = await readRecords(fixture);
      if (tool === "record_contact_opt_out")
        expect(records.contact.consent).toBe("Opted out");
      if (tool === "close_lead")
        expect(records.lead).toMatchObject({
          stage: "Closed",
          closure: { outcome: "Withdrawn", previousStage: "Interested" },
        });
      if (tool === "handoff_to_advisor") {
        const notes = await admin.query<{
          is_handoff: boolean;
          payload: LoanMessage;
        }>(
          `SELECT is_handoff,payload FROM loan.messages WHERE workspace_id=$1 AND direction='note'`,
          [fixture.actor.workspaceId],
        );
        expect(notes.rows).toHaveLength(1);
        expect(notes.rows[0]?.is_handoff).toBe(true);
        expect(notes.rows[0]?.payload.text).toContain("assigned to advisor");
        expect(result.handoffMessageId).toBe(notes.rows[0]?.payload.id);
      }
    },
  );

  it.each([false, true])(
    "atomically rejects an already-handled handoff request after return to AI (mixed with a new greeting: %s)",
    async (includeGreeting) => {
      const initial = await nextMessage(
        await createFixture(),
        "Please connect me with a human agent.",
      );
      const originalRequest = initial.identity.inboundMessageId;
      await execute(
        initial,
        await prepare(initial, [
          action(
            "handoff_to_advisor",
            { reason: "Customer requested a human agent" },
            originalRequest,
          ),
        ]),
      );
      await appendControl(
        initial,
        "Conversation assigned to AI assistant for follow-ups.",
      );
      const resumed = await nextMessage(initial, "hi");
      const before = await readRecords(resumed);
      const handoff = action(
        "handoff_to_advisor",
        { reason: "Customer requested a human agent earlier" },
        originalRequest,
      );
      const prepared = await prepare(resumed, [
        action(
          "update_contact_details",
          { fields: { city: "Delhi" } },
          resumed.identity.inboundMessageId,
        ),
        {
          ...handoff,
          evidenceMessageIds: includeGreeting
            ? [originalRequest, resumed.identity.inboundMessageId]
            : [originalRequest],
        },
      ]);
      expect(prepared.context.trace.includedMessageIds).toContain(
        originalRequest,
      );
      const result = await execute(resumed, prepared);
      expect(result.results).toHaveLength(2);
      expect(
        result.results.every(
          (item) =>
            item.status === "REJECTED" &&
            item.code === "HANDOFF_EVIDENCE_BEFORE_AI_RESUME",
        ),
      ).toBe(true);
      expect(result.suppressReply).toBe(true);
      expect(result.handoffMessageId).toBeUndefined();
      expect(await readRecords(resumed)).toEqual(before);
      const notes = await admin.query(
        `SELECT 1 FROM loan.messages WHERE workspace_id=$1 AND is_handoff`,
        [resumed.actor.workspaceId],
      );
      expect(notes.rows).toHaveLength(2);
      const sources = await admin.query(
        `SELECT 1 FROM loan.crm_field_sources WHERE workspace_id=$1`,
        [resumed.actor.workspaceId],
      );
      expect(sources.rows).toHaveLength(0);
      const audits = await admin.query<{ status: string; changes: unknown[] }>(
        `SELECT status,changes FROM loan.tool_audit WHERE workspace_id=$1 AND execution_id=$2`,
        [resumed.actor.workspaceId, prepared.executionId],
      );
      expect(audits.rows).toEqual([
        { status: "REJECTED", changes: [] },
        { status: "REJECTED", changes: [] },
      ]);
    },
  );

  it.each([
    "Conversation assigned to AI assistant for follow-ups.",
    "Conversation assigned to AI",
  ])("accepts a fresh explicit human request after %s", async (resumeText) => {
    const initial = await createFixture();
    await appendControl(initial, "Conversation assigned to advisor Test.");
    await appendControl(initial, resumeText);
    const resumed = await nextMessage(
      initial,
      "Please connect me to a human again.",
    );
    const prepared = await prepare(resumed, [
      action(
        "handoff_to_advisor",
        { reason: "Customer made a new human-assistance request" },
        resumed.identity.inboundMessageId,
      ),
    ]);
    const result = await execute(resumed, prepared);
    expect(result.results[0]).toMatchObject({ status: "APPLIED", code: "OK" });
    expect(result.suppressReply).toBe(true);
    const notes = await admin.query<{ id: string; human: boolean }>(
      `SELECT id,(payload->>'text') LIKE '%advisor%' AS human FROM loan.messages WHERE workspace_id=$1 AND is_handoff ORDER BY position DESC LIMIT 1`,
      [resumed.actor.workspaceId],
    );
    expect(notes.rows[0]).toEqual({ id: result.handoffMessageId, human: true });
  });

  it("does not let attachments alone authorize a handoff after returning to AI", async () => {
    const initial = await createFixture();
    await appendControl(
      initial,
      "Conversation assigned to AI assistant for follow-ups.",
    );
    const resumed = await nextMessage(initial, "Here is my salary slip.");
    const attachment = await addAttachment(resumed);
    const prepared = await prepare(resumed, [
      {
        ...action("handoff_to_advisor", {
          reason: "Document mentions an advisor",
        }),
        evidenceMessageIds: [],
        evidenceAttachmentIds: [attachment],
      },
    ]);
    const before = await readRecords(resumed);
    const result = await execute(resumed, prepared);
    expect(result.results[0]).toMatchObject({
      status: "REJECTED",
      code: "CUSTOMER_EVIDENCE_REQUIRED",
    });
    expect(result.handoffMessageId).toBeUndefined();
    expect(await readRecords(resumed)).toEqual(before);
  });

  it("ignores another contact's resume when validating the admitted customer's request", async () => {
    const fixture = await createFixture();
    await appendControl(
      fixture,
      "Conversation assigned to AI assistant for follow-ups.",
      "contact-other",
    );
    const prepared = await prepare(fixture, [
      action("handoff_to_advisor", {
        reason: "Customer requested a human advisor",
      }),
    ]);
    const result = await execute(fixture, prepared);
    expect(result.results[0]).toMatchObject({ status: "APPLIED", code: "OK" });
    expect(result.handoffMessageId).toBeDefined();
  });

  it("rechecks the resume boundary when AI was resumed after context creation", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("handoff_to_advisor", {
        reason: "Customer requested a human advisor",
      }),
    ]);
    await appendControl(
      fixture,
      "Conversation assigned to AI assistant for follow-ups.",
    );
    const before = await readRecords(fixture);
    await expect(execute(fixture, prepared)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
    });
    expect(await readRecords(fixture)).toEqual(before);
  });

  it("rolls the summary forward with prior summary evidence outside the last eight messages", async () => {
    const fixture = await createFixture(15);
    await contexts.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[10]!,
      segments: [
        {
          scope: "LEAD",
          campaignId: "campaign-current",
          leadId: "lead-current",
          text: "Earlier evidence: customer requested a personal loan.",
          evidenceMessageIds: ["message-1"],
        },
      ],
    });
    const summary = action(
      "save_conversation_summary",
      {
        throughPosition: fixture.identity.admittedThroughPosition,
        segments: [
          {
            scope: "LEAD",
            text: "Customer requested a personal loan and supplied a new amount.",
            evidenceMessageIds: ["message-1", "message-15"],
          },
        ],
      },
      "message-15",
    );
    const prepared = await prepare(fixture, [
      { ...summary, evidenceMessageIds: ["message-1", "message-15"] },
    ]);
    expect(prepared.context.trace.includedMessageIds).not.toContain(
      "message-1",
    );
    expect(prepared.context.trace.summaryEvidenceMessageIds).toContain(
      "message-1",
    );
    const result = await execute(fixture, prepared);
    expect(result.results[0]?.status).toBe("APPLIED");
    expect(result.summaryVersion).toBe(2);
    const stored = await admin.query<{
      version: number;
      through_position: string;
      segments: readonly {
        leadId: string | null;
        campaignId: string | null;
        evidenceMessageIds: string[];
      }[];
    }>(
      `SELECT version,through_position::text,segments FROM loan.context_summaries WHERE workspace_id=$1 ORDER BY version`,
      [fixture.actor.workspaceId],
    );
    expect(stored.rows).toHaveLength(2);
    expect(stored.rows[1]?.through_position).toBe(
      fixture.identity.admittedThroughPosition,
    );
    expect(stored.rows[1]?.segments[0]).toMatchObject({
      leadId: "lead-current",
      campaignId: "campaign-current",
      evidenceMessageIds: ["message-1", "message-15"],
    });
  });

  it("rejects protected model fields before any audit or CRM write", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, []);
    const invalid = proposal([
      action("update_contact_details", { fields: { name: "Rahul" } }),
    ]);
    const tampered = {
      ...invalid,
      proposedActions: [
        {
          ...invalid.proposedActions[0],
          arguments: { fields: { phone: "+919000000000" } },
        },
      ],
    };
    await expect(
      service.execute(
        fixture.actor,
        prepared.context,
        tampered as unknown as LoanTurnOutput,
        prepared.executionId,
        prepared.token,
      ),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_OUTPUT_INVALID" });
    const audit = await admin.query(
      `SELECT * FROM loan.tool_executions WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(audit.rows).toHaveLength(0);
    expect((await readRecords(fixture)).contact.phone).toBe("+919998887777");
  });

  it("rechecks current membership permissions even when the passed actor still contains loan:write", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Delhi" } }),
    ]);
    await admin.query(
      `UPDATE iam.workspace_memberships SET permissions=ARRAY['loan:read']::text[] WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    await expect(execute(fixture, prepared)).rejects.toMatchObject({
      code: "LOAN_TOOL_PERMISSION_DENIED",
    });
    expect((await readRecords(fixture)).contact.city).toBe("Pune");
  });

  it("refuses to execute a valid but substituted proposal instead of the persisted model output", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
    ]);
    const replacement = proposal([
      action("update_contact_details", { fields: { city: "Delhi" } }),
    ]);
    await expect(
      execute(fixture, { ...prepared, output: replacement }),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_PROPOSAL_MISMATCH" });
    expect((await readRecords(fixture)).contact.city).toBe("Pune");
  });

  it("fences a summary written after the model snapshot before any CRM action commits", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Delhi" } }),
    ]);
    await contexts.saveSummary(fixture.actor, {
      contactId: "contact-1",
      expectedVersion: 0,
      throughPosition: fixture.positions[0]!,
      segments: [
        {
          scope: "LEAD",
          campaignId: "campaign-current",
          leadId: "lead-current",
          text: "An advisor updated this conversation summary.",
          evidenceMessageIds: ["message-1"],
        },
      ],
    });
    await expect(execute(fixture, prepared)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
    });
    expect((await readRecords(fixture)).contact.city).toBe("Pune");
  });

  it("does not relabel old-campaign evidence in the recent window as the active lead summary", async () => {
    const fixture = await createFixture();
    await admin.query(
      `UPDATE loan.whatsapp_admissions SET campaign_id='campaign-other',lead_id='lead-other',agent_id='agent-other' WHERE workspace_id=$1 AND inbound_message_id='message-1'`,
      [fixture.actor.workspaceId],
    );
    const summary = action(
      "save_conversation_summary",
      {
        throughPosition: fixture.identity.admittedThroughPosition,
        segments: [
          {
            scope: "LEAD",
            text: "A fact about the previous home-loan campaign.",
            evidenceMessageIds: ["message-1"],
          },
        ],
      },
      "message-1",
    );
    const prepared = await prepare(fixture, [summary]);
    expect(prepared.context.trace.includedMessageIds).toContain("message-1");
    const result = await execute(fixture, prepared);
    expect(result.results[0]).toMatchObject({
      status: "REJECTED",
      code: "SUMMARY_EVIDENCE_WRONG_LEAD",
    });
    const rows = await admin.query(
      `SELECT version FROM loan.context_summaries WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(rows.rows).toHaveLength(0);
  });

  it("rejects pending extraction and permits CRM observations only after a successful document read", async () => {
    for (const extracted of [false, true]) {
      const fixture = await createFixture();
      const attachment = await addAttachment(fixture);
      if (extracted) {
        await admin.query(
          `UPDATE loan.lead_attachments SET extraction_status='SUCCEEDED',extracted_text='Monthly income: 85000' WHERE workspace_id=$1 AND attachment_id=$2`,
          [fixture.actor.workspaceId, attachment],
        );
        await admin.query(
          `UPDATE loan.applications SET payload=payload #- '{details,monthlyIncome}' WHERE workspace_id=$1 AND id='lead-current'`,
          [fixture.actor.workspaceId],
        );
      }
      const actions = [
        action(
          "update_lead_details",
          { fields: { monthlyIncome: 85000 } },
          "message-3",
          [attachment],
        ),
      ];
      const prepared = extracted
        ? await prepareContinuation(
            fixture,
            await prepare(fixture, [
              action("search_customer_documents", {
                attachmentId: attachment,
                query: "Monthly income",
              }),
            ]),
            actions,
          )
        : await prepare(fixture, actions);
      const result = await execute(fixture, prepared);
      expect(result.results[0]?.status).toBe(
        extracted ? "APPLIED" : "REJECTED",
      );
      if (extracted) {
        const source = await admin.query<{
          source: string;
          evidence_attachment_ids: string[];
        }>(
          `SELECT source,evidence_attachment_ids FROM loan.crm_field_sources WHERE workspace_id=$1`,
          [fixture.actor.workspaceId],
        );
        expect(source.rows).toEqual([
          {
            source: "DOCUMENT_EXTRACTION",
            evidence_attachment_ids: [attachment],
          },
        ]);
      } else {
        expect(result.results[0]?.code).toBe("DOCUMENT_EXTRACTION_REQUIRED");
        expect((await readRecords(fixture)).lead.details?.monthlyIncome).toBe(
          55000,
        );
      }
    }
  });

  it("keeps existing CRM facts when document extraction proposes a conflicting value", async () => {
    const fixture = await createFixture();
    const attachment = await addAttachment(fixture);
    await admin.query(
      `UPDATE loan.lead_attachments SET extraction_status='SUCCEEDED',extracted_text='Monthly income: 85000' WHERE workspace_id=$1 AND attachment_id=$2`,
      [fixture.actor.workspaceId, attachment],
    );
    const first = await prepare(fixture, [
      action("search_customer_documents", {
        attachmentId: attachment,
        query: "Monthly income",
      }),
    ]);
    const prepared = await prepareContinuation(fixture, first, [
      action(
        "update_lead_details",
        { fields: { monthlyIncome: 85000 } },
        "message-3",
        [attachment],
      ),
    ]);
    const result = await execute(fixture, prepared);
    expect(result.results[0]).toMatchObject({
      status: "REJECTED",
      code: "DOCUMENT_VALUE_CONFLICT",
    });
    expect((await readRecords(fixture)).lead.details?.monthlyIncome).toBe(
      55000,
    );
    const sources = await admin.query(
      `SELECT 1 FROM loan.crm_field_sources WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    expect(sources.rows).toHaveLength(0);
  });

  it("does not authorize CRM facts from legacy OCR that was never shown to the model", async () => {
    const fixture = await createFixture();
    const attachment = await addAttachment(fixture);
    await admin.query(
      `UPDATE loan.lead_attachments SET extraction_status='SUCCEEDED',extracted_text='Monthly income: 85000' WHERE workspace_id=$1 AND attachment_id=$2`,
      [fixture.actor.workspaceId, attachment],
    );
    const prepared = await prepare(fixture, [
      action(
        "update_lead_details",
        { fields: { monthlyIncome: 85000 } },
        "message-3",
        [attachment],
      ),
    ]);
    expect(JSON.stringify(prepared.context.llmRequest)).not.toContain(
      "Monthly income: 85000",
    );
    const result = await execute(fixture, prepared);
    expect(result.results[0]).toMatchObject({
      status: "REJECTED",
      code: "DOCUMENT_EVIDENCE_NOT_IN_CONTEXT",
    });
    expect((await readRecords(fixture)).lead.details?.monthlyIncome).toBe(
      55000,
    );
  });

  it("rejects a mixed document read and CRM write atomically", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("get_customer_document_fields", {
        attachmentId: null,
        documentType: null,
        fieldKeys: ["netSalary"],
      }),
      action("update_lead_details", { fields: { monthlyIncome: 85000 } }),
    ]);
    const result = await execute(fixture, prepared);
    expect(result.results).toHaveLength(2);
    expect(
      result.results.every(
        (item) =>
          item.status === "REJECTED" &&
          item.code === "DOCUMENT_READ_REQUIRES_SEPARATE_ROUND",
      ),
    ).toBe(true);
    expect(result.documentReads).toBeUndefined();
    expect((await readRecords(fixture)).lead.details?.monthlyIncome).toBe(
      55000,
    );
  });

  it("allows summary maintenance alongside a read and prohibits another read in the second round", async () => {
    const fixture = await createFixture();
    const first = await prepare(fixture, [
      action("get_customer_document_fields", {
        attachmentId: null,
        documentType: null,
        fieldKeys: ["netSalary"],
      }),
      action("save_conversation_summary", {
        throughPosition: fixture.identity.admittedThroughPosition,
        segments: [
          {
            scope: "LEAD",
            text: "Customer reported monthly income 85000.",
            evidenceMessageIds: ["message-3"],
          },
        ],
      }),
    ]);
    const result = await execute(fixture, first);
    expect(result.results.every((item) => item.status === "APPLIED")).toBe(
      true,
    );
    expect(result.summaryVersion).toBe(1);
    expect(result.documentReads?.[0]?.status).toBe("EMPTY");
    const second = await prepareContinuation(fixture, first, [
      action("search_customer_documents", {
        attachmentId: null,
        query: "Monthly income",
      }),
    ]);
    const rejected = await execute(fixture, second);
    expect(rejected.results[0]).toMatchObject({
      status: "REJECTED",
      code: "DOCUMENT_READ_REQUIRES_SEPARATE_ROUND",
    });
  });

  it("rejects a file moved out of the admitted lead scope before classification", async () => {
    const fixture = await createFixture();
    const attachment = await addAttachment(fixture);
    const prepared = await prepare(fixture, [
      action(
        "classify_lead_document",
        {
          attachmentId: attachment,
          documentType: "Salary slip",
          checklistItem: "Salary slip",
        },
        "message-3",
        [attachment],
      ),
    ]);
    await admin.query(
      `UPDATE loan.lead_attachments SET lead_id='lead-other',campaign_id='campaign-other' WHERE workspace_id=$1 AND attachment_id=$2`,
      [fixture.actor.workspaceId, attachment],
    );
    await expect(execute(fixture, prepared)).rejects.toMatchObject({
      code: "LOAN_CONTEXT_SOURCE_CHANGED",
    });
    expect((await readRecords(fixture)).lead.documents[0]?.received).toBe(
      false,
    );
  });

  it("fences bad or expired leases, relevant CRM edits and switched campaign bindings", async () => {
    for (const mode of [
      "bad-token",
      "expired",
      "revision",
      "campaign",
    ] as const) {
      const fixture = await createFixture();
      const prepared = await prepare(fixture, [
        action("update_contact_details", { fields: { city: "Delhi" } }),
      ]);
      if (mode === "bad-token") prepared.token = randomUUID();
      if (mode === "expired")
        await admin.query(
          `UPDATE loan.response_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1`,
          [fixture.actor.workspaceId],
        );
      if (mode === "revision")
        await admin.query(
          `UPDATE loan.contacts SET payload=jsonb_set(payload,'{name}','"Changed by advisor"'::jsonb) WHERE workspace_id=$1 AND id='contact-1'`,
          [fixture.actor.workspaceId],
        );
      if (mode === "campaign")
        await admin.query(
          `UPDATE loan.whatsapp_bindings SET campaign_id='campaign-other',lead_id='lead-other',agent_id='agent-other',binding_version=2 WHERE workspace_id=$1`,
          [fixture.actor.workspaceId],
        );
      await expect(execute(fixture, prepared)).rejects.toMatchObject({
        code:
          mode === "revision"
            ? "LOAN_CONTEXT_SOURCE_CHANGED"
            : mode === "campaign"
              ? "LOAN_CONTEXT_STALE_SCOPE"
              : "LOAN_TOOL_LEASE_LOST",
      });
      expect((await readRecords(fixture)).contact.city).toBe("Pune");
    }
  });

  it("applies tools despite unrelated workspace revisions and attests its own CRM/provenance changes", async () => {
    const fixture = await createFixture();
    const prepared = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Mumbai" } }),
    ]);
    await admin.query(
      `UPDATE loan.applications SET payload=jsonb_set(payload,'{amount}','900000'::jsonb) WHERE workspace_id=$1 AND id='lead-other'`,
      [fixture.actor.workspaceId],
    );
    await admin.query(
      `UPDATE loan.campaigns SET payload=jsonb_set(payload,'{leads,0,replied}','true'::jsonb) WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    await admin.query(
      `UPDATE loan.workspaces SET revision=revision+1 WHERE workspace_id=$1`,
      [fixture.actor.workspaceId],
    );
    const result = await execute(fixture, prepared);
    expect(result.results[0]?.status).toBe("APPLIED");
    const current = await unitOfWork.withActor(fixture.actor, (scope) =>
      readLoanContextDependencies(scope, fixture.actor, fixture.identity),
    );
    expect(result.dependencyFingerprint).toBe(current.fingerprint);
    expect(result.dependencyFingerprint).not.toBe(
      prepared.context.sources.dependencyFingerprint,
    );
    expect(await execute(fixture, prepared)).toEqual(result);
  });

  it.each([
    ["applications", "lead-current", "amount", "950000"],
    [
      "campaigns",
      "campaign-current",
      "objective",
      '"Changed campaign instructions"',
    ],
    ["agents", "agent-current", "role", '"Changed agent instructions"'],
    ["funnels", "funnel-current", "name", '"Changed funnel configuration"'],
  ])(
    "rejects a relevant %s change even without a workspace revision bump",
    async (table, id, field, value) => {
      const fixture = await createFixture();
      const prepared = await prepare(fixture, [
        action("update_contact_details", { fields: { city: "Mumbai" } }),
      ]);
      // Identifiers come exclusively from the fixed test cases above.
      await admin.query(
        `UPDATE loan.${table} SET payload=jsonb_set(payload,ARRAY[$3]::text[],$4::jsonb) WHERE workspace_id=$1 AND id=$2`,
        [fixture.actor.workspaceId, id, field, value],
      );
      await expect(execute(fixture, prepared)).rejects.toMatchObject({
        code: "LOAN_CONTEXT_SOURCE_CHANGED",
      });
      expect((await readRecords(fixture)).contact.city).toBe("Pune");
    },
  );

  it("isolates tool audit and execution rows to the tenant and rejects cross-tenant execution", async () => {
    const fixture = await createFixture();
    const outsider = await createFixture();
    const prepared = await prepare(fixture, [
      action("update_contact_details", { fields: { city: "Delhi" } }),
    ]);
    await execute(fixture, prepared);
    await expect(
      service.execute(
        outsider.actor,
        prepared.context,
        prepared.output,
        prepared.executionId,
        prepared.token,
      ),
    ).rejects.toMatchObject({ code: "LOAN_TOOL_PERMISSION_DENIED" });
    await unitOfWork.withActor(outsider.actor, async (scope) => {
      const rows =
        await sql`SELECT execution_id FROM loan.tool_executions WHERE workspace_id=${fixture.actor.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        );
      const audit =
        await sql`SELECT execution_id FROM loan.tool_audit WHERE workspace_id=${fixture.actor.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        );
      expect(rows.rows).toHaveLength(0);
      expect(audit.rows).toHaveLength(0);
    });
  });
});

async function execute(fixture: Fixture, prepared: Prepared) {
  return service.execute(
    fixture.actor,
    prepared.context,
    prepared.output,
    prepared.executionId,
    prepared.token,
    prepared.options,
  );
}
async function prepareContinuation(
  fixture: Fixture,
  first: Prepared,
  actions: readonly LoanToolAction[],
): Promise<Prepared> {
  const result = await execute(fixture, first);
  const context = await contexts.build(fixture.actor, fixture.identity);
  const output = proposal(actions, fixture.identity.inboundMessageId);
  const executionId = randomUUID();
  await admin.query(
    `UPDATE loan.response_turns SET status='ACTIONS_DONE',tool_result=$3::jsonb,
      continuation_context=$4::jsonb,continuation_output=$5::jsonb,continuation_execution_id=$6
      WHERE workspace_id=$1 AND turn_id=$2`,
    [
      fixture.actor.workspaceId,
      first.executionId,
      JSON.stringify(result),
      JSON.stringify(context),
      JSON.stringify(output),
      executionId,
    ],
  );
  return {
    context,
    output,
    executionId,
    token: first.token,
    options: { turnId: first.executionId, round: 2 },
  };
}
async function prepare(
  fixture: Fixture,
  actions: readonly LoanToolAction[],
): Promise<Prepared> {
  const context = await contexts.build(fixture.actor, fixture.identity);
  expect(["READY", "DEGRADED"]).toContain(context.disposition);
  expect(context.llmRequest.availableTools).toHaveLength(12);
  const executionId = randomUUID(),
    token = randomUUID();
  const output = proposal(actions, fixture.identity.inboundMessageId);
  await admin.query(
    `INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id,status,processing_token,lease_until,context_json,model_output) VALUES($1,$2,$3,'contact-1','MODEL_READY',$4,clock_timestamp()+interval '10 minutes',$5::jsonb,$6::jsonb)`,
    [
      fixture.actor.workspaceId,
      executionId,
      fixture.identity.admissionId,
      token,
      JSON.stringify(context),
      JSON.stringify(output),
    ],
  );
  return { context, output, executionId, token };
}
async function addAttachment(fixture: Fixture): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO loan.lead_attachments(workspace_id,attachment_id,admission_id,contact_id,inbound_message_id,campaign_id,lead_id,binding_version,provider_account_id,provider_media_id,provider_sender,original_filename,mime_type,status,storage_key,byte_size,sha256,received_at) VALUES($1,$2::uuid,$3,'contact-1',$4,'campaign-current','lead-current',1,'tool-test-account',$2::text,'919998887777','salary.pdf','application/pdf','READY',$2::text,100,$5,clock_timestamp())`,
    [
      fixture.actor.workspaceId,
      id,
      fixture.identity.admissionId,
      fixture.identity.inboundMessageId,
      "b".repeat(64),
    ],
  );
  return id;
}
async function readRecords(fixture: Fixture): Promise<{
  contact: LoanWorkspaceData["contacts"][number];
  lead: LoanWorkspaceData["applications"][number];
}> {
  const rows = await admin.query<{
    contact: LoanWorkspaceData["contacts"][number];
    lead: LoanWorkspaceData["applications"][number];
  }>(
    `SELECT c.payload contact,l.payload lead FROM loan.contacts c JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id='lead-current' WHERE c.workspace_id=$1 AND c.id='contact-1'`,
    [fixture.actor.workspaceId],
  );
  return rows.rows[0]!;
}
async function createFixture(
  count = 3,
  stage: LoanWorkspaceData["applications"][number]["stage"] = "Interested",
): Promise<Fixture> {
  const id = workspaceId(randomUUID());
  workspaceIds.push(id);
  await admin.query(
    `INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Loan tool test')`,
    [id, `loan-tool-${id}`],
  );
  await admin.query(
    `INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write','knowledge:read','knowledge:write']::text[])`,
    [id, principal],
  );
  const actor: ActorContext = {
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
  const data = fixtureData();
  data.applications[0]!.stage = stage;
  data.messages = Array.from({ length: count }, (_, index): LoanMessage => ({
    id: `message-${index + 1}`,
    contactId: "contact-1",
    text:
      index === count - 1
        ? "My name is Rahul Sharma. I live in Mumbai. I request 650000; my monthly income is 85000 and I have no EMI. Please arrange an advisor callback tomorrow. Here is my salary slip."
        : `Customer information ${index + 1}`,
    direction: "inbound",
    sender: "Rahul",
    at: new Date(Date.parse(at) + index * 1000).toISOString(),
  }));
  await workspace.importWorkspace(actor, { expectedRevision: 0, data });
  await admin.query(
    `INSERT INTO loan.whatsapp_bindings(workspace_id,contact_id,campaign_id,lead_id,agent_id,binding_version,active,activation_id) VALUES($1,'contact-1','campaign-current','lead-current','agent-current',1,true,$2)`,
    [id, randomUUID()],
  );
  const messages = await admin.query<{ id: string; position: string }>(
    `SELECT id,position::text FROM loan.messages WHERE workspace_id=$1 ORDER BY position`,
    [id],
  );
  const last = messages.rows.at(-1)!;
  const identity: LoanContextIdentity = {
    admissionId: randomUUID(),
    workspaceId: id,
    contactId: "contact-1",
    campaignId: "campaign-current",
    leadId: "lead-current",
    agentId: "agent-current",
    bindingVersion: "1",
    inboundMessageId: last.id,
    admittedThroughPosition: last.position,
  };
  for (const row of messages.rows)
    await admin.query(
      `INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,campaign_id,lead_id,agent_id,binding_version,status) VALUES($1,$2,'tool-test-account',$3,$4,'contact-1',$3,$5,'campaign-current','lead-current','agent-current',1,$6)`,
      [
        id,
        row.id === last.id ? identity.admissionId : randomUUID(),
        row.id,
        "a".repeat(64),
        row.position,
        row.id === last.id ? "ADMITTED" : "COMPLETED",
      ],
    );
  return {
    actor,
    identity,
    messageIds: messages.rows.map((row) => row.id),
    positions: messages.rows.map((row) => row.position),
  };
}

async function nextMessage(fixture: Fixture, text: string): Promise<Fixture> {
  const id = `message-${fixture.messageIds.length + 1}`;
  await workspace.appendMessage(fixture.actor, {
    id,
    contactId: "contact-1",
    text,
    direction: "inbound",
    sender: "Rahul",
    at: new Date(
      Date.parse(at) + fixture.messageIds.length * 1000,
    ).toISOString(),
  });
  const rows = await admin.query<{ position: string }>(
    `SELECT position::text FROM loan.messages WHERE workspace_id=$1 AND id=$2`,
    [fixture.actor.workspaceId, id],
  );
  const position = rows.rows[0]!.position;
  const identity = {
    ...fixture.identity,
    admissionId: randomUUID(),
    inboundMessageId: id,
    admittedThroughPosition: position,
  };
  await admin.query(
    `INSERT INTO loan.whatsapp_admissions(workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,campaign_id,lead_id,agent_id,binding_version,status) VALUES($1,$2,'tool-test-account',$3,$4,'contact-1',$3,$5,'campaign-current','lead-current','agent-current',1,'ADMITTED')`,
    [
      fixture.actor.workspaceId,
      identity.admissionId,
      id,
      "a".repeat(64),
      position,
    ],
  );
  return {
    ...fixture,
    identity,
    messageIds: [...fixture.messageIds, id],
    positions: [...fixture.positions, position],
  };
}

async function appendControl(
  fixture: Fixture,
  text: string,
  contactId = "contact-1",
): Promise<void> {
  await workspace.appendMessage(fixture.actor, {
    id: randomUUID(),
    contactId,
    direction: "note",
    sender: "System",
    text,
    at,
  });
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
      stage: "Interested",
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
      stages: [
        "New enquiry",
        "Interested",
        "Documents pending",
        "Application submitted",
        "Under review",
        "Approved",
        "Disbursed",
        "Closed",
      ],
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
