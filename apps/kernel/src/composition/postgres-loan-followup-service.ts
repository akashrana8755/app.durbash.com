import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { LoanWorkspaceData } from "@durbash/contracts";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type Clock,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import { loanFollowUpConfigHash } from "../loan-outbound/contracts.js";
import {
  nextLoanFollowUpAt,
  type LoanFollowUpConfiguration,
} from "../loan-followups/schedule.js";
import type { PostgresLoanOutboundService } from "./postgres-loan-outbound-service.js";

type Sequence = {
  sequence_id: string;
  contact_id: string;
  campaign_id: string;
  lead_id: string;
  binding_version: string;
  stage: string;
  stage_entered_at: Date;
  baseline_inbound_position: string;
  configuration: LoanFollowUpConfiguration;
  next_step: number;
  previous_sent_at: Date;
  command_id: string;
};
type Current = {
  contact: LoanWorkspaceData["contacts"][number];
  campaign: LoanWorkspaceData["campaigns"][number];
  lead: LoanWorkspaceData["applications"][number];
  agent: LoanWorkspaceData["agents"][number];
  funnel: LoanWorkspaceData["funnels"][number];
  binding_version: string;
  active: boolean;
  human: boolean;
  latest_inbound_position: string;
  recent_outbound: Date[];
};
type Claim = { sequence: Sequence; token: string };
export interface LoanFollowUpTickResult {
  examined: number;
  sent: number;
  cancelled: number;
  paused: number;
  completed: number;
  unknown: number;
}

/** Local service worker: claims survive restarts, sends are delegated to the durable
 * outbound service, and final send eligibility is fenced again at the provider boundary. */
export class PostgresLoanFollowUpService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly outbound: Pick<
      PostgresLoanOutboundService,
      "sendFollowUp"
    >,
    private readonly clock: Clock,
  ) {}

  async tick(
    actor: ActorContext,
    options: { limit?: number } = {},
  ): Promise<LoanFollowUpTickResult> {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("Invalid follow-up batch size");
    const cancelled = await this.synchronize(actor);
    const result: LoanFollowUpTickResult = {
      examined: 0,
      sent: 0,
      cancelled,
      paused: 0,
      completed: 0,
      unknown: 0,
    };
    for (let i = 0; i < limit; i++) {
      const prepared = await this.claim(actor);
      if (!prepared) break;
      result.examined++;
      if (typeof prepared === "string") {
        if (prepared !== "deferred") result[prepared]++;
        continue;
      }
      const { sequence, token } = prepared;
      const step = sequence.configuration.steps[sequence.next_step]!;
      try {
        const sent = await this.outbound.sendFollowUp(actor, {
          commandId: sequence.command_id,
          contactId: sequence.contact_id,
          campaignId: sequence.campaign_id,
          leadId: sequence.lead_id,
          bindingVersion: sequence.binding_version,
          templateId: step.templateId,
          stage: sequence.stage,
          stageEnteredAt: sequence.stage_entered_at.toISOString(),
          baselineInboundPosition: sequence.baseline_inbound_position,
          sendingWindow: sequence.configuration.sendingWindow,
          stepId: step.id,
          followUpConfigHash: loanFollowUpConfigHash(sequence.configuration),
        });
        await this.unitOfWork.withActor(actor, async (scope) => {
          await lock(scope, actor);
          const db = tenantDatabase(scope);
          if (sent.status === "SENT") {
            const messages = await sql<{
              occurred_at: Date;
            }>`SELECT occurred_at FROM loan.messages
              WHERE workspace_id=${scope.workspaceId}::uuid AND id=${sent.messageId ?? ""} AND contact_id=${sequence.contact_id} AND direction='outbound'`.execute(
              db,
            );
            const at = messages.rows[0]?.occurred_at;
            // Never advance after a provider acknowledgement lacking a durable transcript.
            if (!at) {
              await finish(
                scope,
                sequence.sequence_id,
                token,
                "UNKNOWN",
                "SENT_TRANSCRIPT_UNAVAILABLE",
                this.clock.now(),
              );
              result.unknown++;
              return;
            }
            const next = sequence.next_step + 1;
            const due = nextLoanFollowUpAt(
              sequence.configuration,
              next,
              at.getTime(),
              this.clock.now().getTime(),
              [],
            );
            await sql`UPDATE loan.followup_sequences SET next_step=${next},previous_sent_at=${at},next_due_at=${new Date(due)},command_id=${randomUUID()}::uuid,
              status='ACTIVE',processing_token=NULL,lease_until=NULL,reason=NULL,updated_at=clock_timestamp()
              WHERE workspace_id=${scope.workspaceId}::uuid AND sequence_id=${sequence.sequence_id}::uuid AND processing_token=${token}::uuid`.execute(
              db,
            );
            result.sent++;
          } else if (sent.status === "SENDING") {
            await finish(
              scope,
              sequence.sequence_id,
              token,
              "PAUSED",
              "SEND_IN_PROGRESS",
              new Date(this.clock.now().getTime() + 60_000),
            );
            result.paused++;
          } else if (sent.status === "UNKNOWN") {
            await finish(
              scope,
              sequence.sequence_id,
              token,
              "UNKNOWN",
              sent.reason ?? "DELIVERY_UNKNOWN",
              this.clock.now(),
            );
            result.unknown++;
          } else if (isTemporarySendReason(sent.reason)) {
            // A cancelled intent is confirmed unsent. A new command can be scheduled safely.
            await sql`UPDATE loan.followup_sequences SET command_id=${randomUUID()}::uuid,status='PAUSED',next_due_at=${new Date(this.clock.now().getTime() + 60_000)},
              processing_token=NULL,lease_until=NULL,reason=${sent.reason ?? "DEFERRED"},updated_at=clock_timestamp()
              WHERE workspace_id=${scope.workspaceId}::uuid AND sequence_id=${sequence.sequence_id}::uuid AND processing_token=${token}::uuid`.execute(
              db,
            );
            result.paused++;
          } else {
            await finish(
              scope,
              sequence.sequence_id,
              token,
              "CANCELLED",
              sent.reason ?? "SEND_CANCELLED",
              this.clock.now(),
            );
            result.cancelled++;
          }
        });
      } catch (error) {
        // Replay uses the same command. The sender recovers committed success or
        // returns UNKNOWN instead of repeating an ambiguous provider request.
        await this.unitOfWork.withActor(actor, async (scope) => {
          await lock(scope, actor);
          const code =
            typeof error === "object" && error !== null && "code" in error
              ? String(error.code)
              : undefined;
          const permanent = [
            "STALE_BINDING",
            "STAGE_CHANGED",
            "REPLIED",
            "ACTION_COMPLETED",
            "FOLLOW_UP_CHANGED",
            "LEAD_CLOSED",
            "PRODUCT_MISMATCH",
            "LEAD_AMBIGUOUS",
            "COMMAND_CONFLICT",
          ].includes(code?.replace(/^LOAN_OUTBOUND_/, "") ?? "");
          await finish(
            scope,
            sequence.sequence_id,
            token,
            permanent ? "CANCELLED" : "PAUSED",
            code ?? "SEND_RETRY_PENDING",
            new Date(this.clock.now().getTime() + 60_000),
          );
          if (permanent) result.cancelled++;
          else result.paused++;
        });
      }
    }
    return result;
  }

  private synchronize(actor: ActorContext): Promise<number> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, actor);
      const db = tenantDatabase(scope);
      const stale =
        await sql`UPDATE loan.followup_sequences s SET status='CANCELLED',reason='BINDING_OR_STAGE_CHANGED',processing_token=NULL,lease_until=NULL,updated_at=clock_timestamp()
        WHERE s.workspace_id=${scope.workspaceId}::uuid AND s.status IN ('ACTIVE','PAUSED') AND NOT EXISTS (
          SELECT 1 FROM loan.whatsapp_bindings b JOIN loan.applications l ON l.workspace_id=b.workspace_id AND l.id=b.lead_id
          WHERE b.workspace_id=s.workspace_id AND b.contact_id=s.contact_id AND b.active AND b.binding_version=s.binding_version
            AND b.campaign_id=s.campaign_id AND b.lead_id=s.lead_id AND l.stage=s.stage
            AND (l.payload->>'stageEnteredAt')::timestamptz=s.stage_entered_at) RETURNING s.sequence_id`.execute(
          db,
        );
      // Only explicit, server-owned stage-entry timestamps are scheduled. Launch
      // and stage-change commands establish these before automation becomes active.
      await sql`INSERT INTO loan.followup_sequences
        (workspace_id,sequence_id,contact_id,campaign_id,lead_id,binding_version,stage,stage_entered_at,baseline_inbound_position,configuration,previous_sent_at,next_due_at,command_id)
        SELECT b.workspace_id,gen_random_uuid(),b.contact_id,b.campaign_id,b.lead_id,b.binding_version,l.stage,
          (l.payload->>'stageEnteredAt')::timestamptz,
          COALESCE((SELECT max(m.position) FROM loan.messages m WHERE m.workspace_id=b.workspace_id AND m.contact_id=b.contact_id AND m.direction='inbound'
            AND m.occurred_at<=greatest((l.payload->>'stageEnteredAt')::timestamptz,b.activated_at)),-1),
          f.payload->'followUps'->l.stage,greatest((l.payload->>'stageEnteredAt')::timestamptz,b.activated_at),${this.clock.now()},gen_random_uuid()
        FROM loan.whatsapp_bindings b JOIN loan.applications l ON l.workspace_id=b.workspace_id AND l.id=b.lead_id AND l.contact_id=b.contact_id
        JOIN loan.campaigns c ON c.workspace_id=b.workspace_id AND c.id=b.campaign_id
        JOIN loan.funnels f ON f.workspace_id=c.workspace_id AND f.id=c.funnel_id
        WHERE b.workspace_id=${scope.workspaceId}::uuid AND b.active AND l.payload->>'stageEnteredAt' IS NOT NULL
          AND l.stage NOT IN ('Closed','Disbursed') AND l.payload->'closure' IS NULL
          AND f.payload->'followUps'->l.stage->>'enabled'='true'
        ON CONFLICT (workspace_id,contact_id,binding_version,stage,stage_entered_at) DO NOTHING`.execute(
        db,
      );
      // Cancel promptly on every poll, including sequences whose next message is
      // days away. Eligibility is checked once more by the sender for in-flight races.
      const stopped =
        await sql`UPDATE loan.followup_sequences s SET status='CANCELLED',
        reason=CASE WHEN c.payload->>'consent'='Opted out' THEN 'OPTED_OUT'
          WHEN l.stage IN ('Closed','Disbursed') OR l.payload ? 'closure' THEN 'LEAD_CLOSED'
          WHEN EXISTS (SELECT 1 FROM loan.messages m WHERE m.workspace_id=s.workspace_id AND m.contact_id=s.contact_id AND m.direction='inbound' AND m.position>s.baseline_inbound_position) THEN 'CUSTOMER_REPLIED'
          WHEN l.stage='Documents pending' AND jsonb_array_length(l.payload->'documents')>0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(l.payload->'documents') d WHERE d->>'received'<>'true') THEN 'ACTION_COMPLETED'
          ELSE 'FOLLOW_UP_CHANGED' END,
        processing_token=NULL,lease_until=NULL,updated_at=clock_timestamp()
        FROM loan.contacts c,loan.applications l,loan.campaigns p,loan.funnels f
        WHERE s.workspace_id=${scope.workspaceId}::uuid AND s.status IN ('ACTIVE','PAUSED')
          AND c.workspace_id=s.workspace_id AND c.id=s.contact_id
          AND l.workspace_id=s.workspace_id AND l.id=s.lead_id
          AND p.workspace_id=s.workspace_id AND p.id=s.campaign_id
          AND f.workspace_id=p.workspace_id AND f.id=p.funnel_id
          AND (c.payload->>'consent'='Opted out' OR l.stage IN ('Closed','Disbursed') OR l.payload ? 'closure'
            OR EXISTS (SELECT 1 FROM loan.messages m WHERE m.workspace_id=s.workspace_id AND m.contact_id=s.contact_id AND m.direction='inbound' AND m.position>s.baseline_inbound_position)
            OR (l.stage='Documents pending' AND jsonb_array_length(l.payload->'documents')>0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(l.payload->'documents') d WHERE d->>'received'<>'true'))
            OR f.payload->'followUps'->l.stage IS DISTINCT FROM s.configuration)
        RETURNING s.sequence_id`.execute(db);
      return stale.rows.length + stopped.rows.length;
    });
  }

  private claim(
    actor: ActorContext,
  ): Promise<Claim | "cancelled" | "paused" | "completed" | "deferred" | null> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, actor);
      const db = tenantDatabase(scope);
      const now = this.clock.now();
      const rows =
        await sql<Sequence>`SELECT *,binding_version::text,baseline_inbound_position::text FROM loan.followup_sequences
        WHERE workspace_id=${scope.workspaceId}::uuid AND status IN ('ACTIVE','PAUSED') AND next_due_at<=${now}
          AND (lease_until IS NULL OR lease_until<=${now}) ORDER BY next_due_at,sequence_id LIMIT 1 FOR UPDATE`.execute(
          db,
        );
      const sequence = rows.rows[0];
      if (!sequence) return null;
      const current = await readCurrent(scope, sequence);
      let cancelled: string | undefined;
      let paused: string | undefined;
      if (
        !current ||
        !current.active ||
        current.binding_version !== sequence.binding_version ||
        current.lead.stage !== sequence.stage ||
        current.lead.stageEnteredAt === undefined ||
        Date.parse(current.lead.stageEnteredAt) !==
          sequence.stage_entered_at.getTime()
      )
        cancelled = "BINDING_OR_STAGE_CHANGED";
      else if (current.contact.consent === "Opted out") cancelled = "OPTED_OUT";
      else if (
        current.lead.product !== current.campaign.product ||
        current.campaign.leads.filter(
          (lead) => lead.contactId === sequence.contact_id,
        ).length !== 1 ||
        !current.campaign.leads.some(
          (lead) =>
            lead.contactId === sequence.contact_id &&
            lead.applicationId === sequence.lead_id,
        )
      )
        cancelled = "CAMPAIGN_MEMBERSHIP_CHANGED";
      else if (
        current.lead.closure ||
        ["Closed", "Disbursed"].includes(current.lead.stage)
      )
        cancelled = "LEAD_CLOSED";
      else if (
        current.latest_inbound_position !== sequence.baseline_inbound_position
      )
        cancelled = "CUSTOMER_REPLIED";
      else if (
        current.lead.stage === "Documents pending" &&
        current.lead.documents.length > 0 &&
        current.lead.documents.every((document) => document.received)
      )
        cancelled = "ACTION_COMPLETED";
      else if (
        loanFollowUpConfigHash(
          current.funnel.followUps?.[current.lead.stage],
        ) !== loanFollowUpConfigHash(sequence.configuration)
      )
        cancelled = "FOLLOW_UP_CHANGED";
      else if (current.contact.consent !== "Opted in")
        paused = "CONSENT_REQUIRED";
      else if (current.campaign.status !== "Active")
        paused = "CAMPAIGN_INACTIVE";
      else if (!current.agent.active) paused = "AGENT_INACTIVE";
      else if (current.human) paused = "HUMAN_TAKEOVER";
      if (cancelled || paused) {
        await finish(
          scope,
          sequence.sequence_id,
          null,
          cancelled ? "CANCELLED" : "PAUSED",
          cancelled ?? paused!,
          new Date(now.getTime() + 60_000),
        );
        return cancelled ? "cancelled" : "paused";
      }
      const due = nextLoanFollowUpAt(
        sequence.configuration,
        sequence.next_step,
        sequence.previous_sent_at.getTime(),
        now.getTime(),
        current!.recent_outbound.map((at) => new Date(at).getTime()),
      );
      if (due > now.getTime()) {
        await finish(
          scope,
          sequence.sequence_id,
          null,
          "ACTIVE",
          null,
          new Date(due),
        );
        return "deferred";
      }
      if (sequence.next_step >= sequence.configuration.steps.length) {
        if (sequence.configuration.afterLast.action === "task") {
          const task = {
            id: sequence.command_id,
            contactId: sequence.contact_id,
            applicationId: sequence.lead_id,
            title: `Review ${sequence.stage.toLowerCase()} lead after unanswered follow-ups`,
            kind: "Follow-up",
            due: now.toISOString(),
            completed: false,
          };
          await sql`INSERT INTO loan.tasks(workspace_id,id,position,payload)
            SELECT ${scope.workspaceId}::uuid,${task.id},COALESCE(max(position),-1)+1,${JSON.stringify(task)}::jsonb
            FROM loan.tasks WHERE workspace_id=${scope.workspaceId}::uuid ON CONFLICT(workspace_id,id) DO NOTHING`.execute(
            db,
          );
          await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid
            WHERE workspace_id=${scope.workspaceId}::uuid`.execute(db);
        }
        await finish(
          scope,
          sequence.sequence_id,
          null,
          "COMPLETED",
          sequence.configuration.afterLast.action === "task"
            ? "ADVISOR_TASK_CREATED"
            : "SEQUENCE_FINISHED",
          now,
        );
        return "completed";
      }
      const token = randomUUID();
      await sql`UPDATE loan.followup_sequences SET status='ACTIVE',processing_token=${token}::uuid,lease_until=${new Date(now.getTime() + 240_000)},reason=NULL,updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND sequence_id=${sequence.sequence_id}::uuid`.execute(
        db,
      );
      return { sequence, token };
    });
  }
}

async function lock(scope: TenantScope, actor: ActorContext): Promise<void> {
  const allowed = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},${["loan:read", "loan:write"]}::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!allowed.rows[0]?.allowed)
    throw applicationFailure({
      code: "LOAN_FOLLOW_UP_FORBIDDEN",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "Follow-up access is not permitted",
    });
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
    tenantDatabase(scope),
  );
}

function isTemporarySendReason(reason: string | undefined): boolean {
  return [
    "RATE_LIMIT",
    "WINDOW_CLOSED",
    "RESPONSE_BUSY",
    "EARLIER_DELIVERY_PENDING",
    "HUMAN_TAKEOVER",
    "CAMPAIGN_INACTIVE",
    "CONSENT_REQUIRED",
  ].includes(reason?.replace(/^LOAN_OUTBOUND_/, "") ?? "");
}

async function finish(
  scope: TenantScope,
  sequenceId: string,
  token: string | null,
  status: string,
  reason: string | null,
  due: Date,
): Promise<void> {
  await sql`UPDATE loan.followup_sequences SET status=${status},reason=${reason},next_due_at=${due},processing_token=NULL,lease_until=NULL,updated_at=clock_timestamp()
    WHERE workspace_id=${scope.workspaceId}::uuid AND sequence_id=${sequenceId}::uuid ${token === null ? sql`` : sql`AND processing_token=${token}::uuid`}`.execute(
    tenantDatabase(scope),
  );
}

async function readCurrent(
  scope: TenantScope,
  sequence: Sequence,
): Promise<Current | undefined> {
  const rows =
    await sql<Current>`SELECT c.payload AS contact,p.payload AS campaign,l.payload AS lead,a.payload AS agent,f.payload AS funnel,b.binding_version::text,b.active,
    COALESCE((SELECT (m.payload->>'text') LIKE '%advisor%' FROM loan.messages m WHERE m.workspace_id=c.workspace_id AND m.contact_id=c.id AND m.is_handoff ORDER BY m.position DESC LIMIT 1),false) AS human,
    COALESCE((SELECT max(m.position) FROM loan.messages m WHERE m.workspace_id=c.workspace_id AND m.contact_id=c.id AND m.direction='inbound'),-1)::text AS latest_inbound_position,
    COALESCE((SELECT array_agg(recent.occurred_at) FROM (SELECT m.occurred_at FROM loan.messages m WHERE m.workspace_id=c.workspace_id AND m.contact_id=c.id AND m.direction='outbound' ORDER BY m.occurred_at DESC,m.position DESC LIMIT 2) recent),ARRAY[]::timestamptz[]) AS recent_outbound
    FROM loan.contacts c JOIN loan.whatsapp_bindings b ON b.workspace_id=c.workspace_id AND b.contact_id=c.id AND b.campaign_id=${sequence.campaign_id} AND b.lead_id=${sequence.lead_id}
    JOIN loan.campaigns p ON p.workspace_id=b.workspace_id AND p.id=b.campaign_id
    JOIN loan.applications l ON l.workspace_id=b.workspace_id AND l.id=b.lead_id AND l.contact_id=c.id
    JOIN loan.agents a ON a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.id=b.agent_id
    JOIN loan.funnels f ON f.workspace_id=p.workspace_id AND f.id=p.funnel_id
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${sequence.contact_id}`.execute(
      tenantDatabase(scope),
    );
  return rows.rows[0];
}
