import {
  assignedLeadSql,
  lockStaffAccess,
  staffAdvisorNameSql,
} from "../loan-staff/access-policy.js";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type Clock,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  HumanReplyQueueItem,
  HumanReplyQueuePage,
  HumanReplyQueueService,
} from "../loan-workspace/human-reply-queue.js";

/** A read-only projection of unanswered inbound work, not a second task state
 * machine. Opening a row or changing takeover ownership cannot resolve it. */
export class PostgresLoanHumanReplyQueueService implements HumanReplyQueueService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly clock: Clock = { now: () => new Date() },
  ) {}

  async list(
    actor: ActorContext,
    query: { limit?: number; offset?: number } = {},
  ): Promise<HumanReplyQueuePage> {
    const limit = query.limit ?? 50,
      offset = query.offset ?? 0;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 999999
    )
      throw failure("INPUT_INVALID", "VALIDATION");
    if (!actor.grantedPermissions.includes("loan:read"))
      throw failure("FORBIDDEN", "AUTHORIZATION");
    const asOf = this.clock.now().toISOString();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      const db = tenantDatabase(scope);
      const allowed = await sql<{
        allowed: boolean;
      }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY['loan:read']::text[]) AS allowed`.execute(
        db,
      );
      if (!allowed.rows[0]?.allowed)
        throw failure("FORBIDDEN", "AUTHORIZATION");
      const page = await sql<{ total: number; items: HumanReplyQueueItem[] }>`
        WITH active AS (
          SELECT b.*,c.name AS contact_name,${staffAdvisorNameSql(actor, sql`b.lead_id`, sql`c.payload->>'owner'`)} AS advisor,p.payload->>'name' AS campaign_name
          FROM loan.whatsapp_bindings b
          JOIN loan.contacts c ON c.workspace_id=b.workspace_id AND c.id=b.contact_id
          JOIN loan.campaigns p ON p.workspace_id=b.workspace_id AND p.id=b.campaign_id
          JOIN loan.applications l ON l.workspace_id=b.workspace_id AND l.id=b.lead_id AND l.contact_id=b.contact_id
          WHERE b.workspace_id=${scope.workspaceId}::uuid AND ${assignedLeadSql(actor, sql`b.lead_id`)} AND b.active AND p.status IN ('Active','Paused')
            AND c.payload->>'consent'='Opted in' AND NOT(l.payload ? 'closure') AND l.stage NOT IN ('Closed','Disbursed')
            AND EXISTS(SELECT 1 FROM jsonb_array_elements(p.payload->'leads') member WHERE member->>'contactId'=b.contact_id AND member->>'applicationId'=b.lead_id)
        ), inbound AS (
          SELECT b.contact_id,b.contact_name,b.advisor,b.campaign_id,b.campaign_name,b.lead_id,
            a.admission_id,a.admitted_at,a.admitted_through_position,a.status AS admission_status,a.reason AS admission_reason,
            t.status AS turn_status,t.reason AS turn_reason,
            COALESCE(handoff.reason,'') AS handoff_reason,COALESCE(handoff.intent,'') AS handoff_intent,
            handoff.reason IS NOT NULL AS applied_handoff,
            (a.status IN ('ADMITTED','FAILED','PROCESSING') AND COALESCE(t.status,'NEW') NOT IN ('SENT','SUPPRESSED','UNKNOWN')) AS processing_blocked,
            EXISTS(SELECT 1 FROM loan.outbound_commands o WHERE o.workspace_id=a.workspace_id AND o.contact_id=a.contact_id AND o.campaign_id=a.campaign_id AND o.lead_id=a.lead_id
              AND o.binding_version=a.binding_version AND o.kind='ADVISOR' AND o.status='SENT' AND o.created_at>=a.admitted_at) AS advisor_replied,
            EXISTS(SELECT 1 FROM loan.whatsapp_admissions later JOIN loan.response_turns sent ON sent.workspace_id=later.workspace_id AND sent.admission_id=later.admission_id AND sent.status='SENT' AND sent.reason IS DISTINCT FROM 'HANDOFF_ACKNOWLEDGED'
              WHERE later.workspace_id=a.workspace_id AND later.contact_id=a.contact_id AND later.campaign_id=a.campaign_id AND later.lead_id=a.lead_id AND later.binding_version=a.binding_version
                AND later.admitted_through_position>=a.admitted_through_position) AS ai_replied
          FROM active b JOIN loan.whatsapp_admissions a ON a.workspace_id=b.workspace_id AND a.contact_id=b.contact_id AND a.campaign_id=b.campaign_id AND a.lead_id=b.lead_id AND a.binding_version=b.binding_version
          LEFT JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
          LEFT JOIN LATERAL (
            SELECT action->'arguments'->>'reason' AS reason, output->'intent'->>'primary' AS intent
            FROM loan.tool_executions e JOIN loan.tool_audit audit ON audit.workspace_id=e.workspace_id AND audit.execution_id=e.execution_id AND audit.tool_name='handoff_to_advisor' AND audit.status='APPLIED'
            CROSS JOIN LATERAL (VALUES(t.model_output,1),(t.continuation_output,2)) AS outputs(output,output_round)
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(output->'proposedActions','[]'::jsonb)) action
            WHERE e.workspace_id=a.workspace_id AND e.admission_id=a.admission_id AND e.round=output_round AND action->>'id'=audit.action_id AND action->>'tool'='handoff_to_advisor'
            LIMIT 1
          ) handoff ON true
          -- A handoff acknowledgment confirms routing, not an advisor's answer.
          WHERE (COALESCE(t.status,'NEW') NOT IN ('SENT','UNKNOWN')
            OR (t.status='SENT' AND t.reason='HANDOFF_ACKNOWLEDGED' AND handoff.reason IS NOT NULL))
            AND NOT EXISTS(SELECT 1 FROM loan.response_contact_locks live WHERE live.workspace_id=b.workspace_id AND live.contact_id=b.contact_id AND live.lease_until>clock_timestamp())
            AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_admissions live WHERE live.workspace_id=b.workspace_id AND live.contact_id=b.contact_id AND live.status='PROCESSING' AND live.lease_until>clock_timestamp())
            AND NOT EXISTS(SELECT 1 FROM loan.outbound_commands live WHERE live.workspace_id=b.workspace_id AND live.contact_id=b.contact_id AND live.status='SENDING' AND live.created_at>clock_timestamp()-interval '30 seconds')
        ), pending AS (
          SELECT contact_id,contact_name,advisor,campaign_id,campaign_name,lead_id,admitted_at AS waiting_since,
            CASE WHEN admission_reason='HUMAN_TAKEOVER' OR applied_handoff THEN
              CASE WHEN handoff_intent ~* '(request.*(human|advisor|agent)|speak.*(human|advisor|agent)|human.*request|callback)' OR handoff_reason ~* '(customer|user).*(request|ask)' THEN 'CUSTOMER_REQUEST' ELSE 'AI_HANDOFF' END
              ELSE 'REPLY_FAILED' END AS category,
            CASE WHEN admission_reason='HUMAN_TAKEOVER' OR applied_handoff THEN 'HUMAN_REPLY_NEEDED' ELSE 'REPLY_PROCESSING_FAILED' END AS reason_code,
            CASE WHEN applied_handoff THEN left(handoff_reason,500) WHEN admission_reason='HUMAN_TAKEOVER' THEN 'The customer is waiting for an advisor reply.'
              WHEN processing_blocked THEN 'Response processing failed or was interrupted. Recover the saved message before AI can continue.'
              ELSE 'The automatic reply was withheld. Review the conversation and reply to the customer.' END AS reason,
            false AS reconciliation_required,processing_blocked
          FROM inbound WHERE
            (processing_blocked AND (admission_status IN ('FAILED','PROCESSING') OR turn_reason IS NOT NULL OR admitted_at<=clock_timestamp()-interval '5 minutes'))
            OR (NOT advisor_replied AND NOT ai_replied AND (admission_reason='HUMAN_TAKEOVER' OR applied_handoff
              OR (turn_status='SUPPRESSED' AND turn_reason IN ('SOURCE_CHANGED_AFTER_ACTIONS','CONTEXT_REBUILD_LIMIT','CONTEXT_BLOCKED','CONTINUATION_CONTEXT_BLOCKED','CONTINUATION_STATE_CHANGED','PRE_SEND_STATE_CHANGED','SEND_CANCELLED_BY_OWNER','TOOL_REPLY_WITHHELD','CONTINUATION_TOOL_REPLY_WITHHELD'))
              OR admission_status='FAILED'))
        ), uncertain AS (
          -- Delivery ambiguity is contact-wide and must remain attributed to
          -- its original lead even after a campaign switch or closure.
          SELECT o.contact_id,o.campaign_id,o.lead_id,o.created_at AS waiting_since
          FROM loan.outbound_commands o WHERE o.workspace_id=${scope.workspaceId}::uuid AND ${assignedLeadSql(actor, sql`o.lead_id`)} AND (o.status='UNKNOWN' OR (o.status='SENDING' AND o.created_at<=clock_timestamp()-interval '30 seconds'))
          UNION ALL
          SELECT t.contact_id,a.campaign_id,a.lead_id,a.admitted_at
          FROM loan.response_turns t JOIN loan.whatsapp_admissions a ON a.workspace_id=t.workspace_id AND a.admission_id=t.admission_id
          LEFT JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
          WHERE t.workspace_id=${scope.workspaceId}::uuid AND ${assignedLeadSql(actor, sql`a.lead_id`)} AND (t.status='UNKNOWN' OR (o.status='SENDING' AND o.created_at<=clock_timestamp()-interval '4 minutes' AND (t.lease_until IS NULL OR t.lease_until<=clock_timestamp())))
        ), events AS (
          SELECT * FROM pending
          UNION ALL
          SELECT u.contact_id,c.name,${staffAdvisorNameSql(actor, sql`u.lead_id`, sql`c.payload->>'owner'`)},u.campaign_id,p.payload->>'name',u.lead_id,u.waiting_since,
            'REPLY_FAILED','DELIVERY_REQUIRES_RECONCILIATION','A message has uncertain delivery. Reconcile it before sending another reply.',true,false
          FROM uncertain u JOIN loan.contacts c ON c.workspace_id=${scope.workspaceId}::uuid AND c.id=u.contact_id
          JOIN loan.campaigns p ON p.workspace_id=c.workspace_id AND p.id=u.campaign_id
          JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id=u.lead_id AND l.contact_id=u.contact_id
        ), grouped AS (
          SELECT contact_id,campaign_id,lead_id,min(waiting_since) AS waiting_since,bool_or(reconciliation_required) AS reconciliation_required,bool_or(processing_blocked) AS processing_blocked,
            (array_agg(contact_name ORDER BY waiting_since))[1] AS contact_name,(array_agg(campaign_name ORDER BY waiting_since))[1] AS campaign_name,(array_agg(advisor ORDER BY waiting_since))[1] AS advisor,
            (array_agg(category ORDER BY reconciliation_required DESC,processing_blocked DESC,(category='CUSTOMER_REQUEST') DESC,waiting_since))[1] AS category,
            (array_agg(reason_code ORDER BY reconciliation_required DESC,processing_blocked DESC,(category='CUSTOMER_REQUEST') DESC,waiting_since))[1] AS reason_code,
            (array_agg(reason ORDER BY reconciliation_required DESC,processing_blocked DESC,(category='CUSTOMER_REQUEST') DESC,waiting_since))[1] AS reason
          FROM events GROUP BY contact_id,campaign_id,lead_id
        ), queued AS (
          SELECT g.*,due.due_at,due.due_at<${asOf}::timestamptz AS overdue
          FROM grouped g LEFT JOIN LATERAL (
            SELECT min(CASE WHEN pg_input_is_valid(task.payload->>'due','timestamp with time zone') THEN (task.payload->>'due')::timestamptz END) AS due_at FROM loan.tasks task
            WHERE task.workspace_id=${scope.workspaceId}::uuid AND task.contact_id=g.contact_id AND task.application_id=g.lead_id
              AND task.payload->>'completed'='false' AND task.payload->>'kind' IN ('Reply needed','Follow-up')
          ) due ON true
        ), page AS (
          SELECT jsonb_build_object('id',jsonb_build_array(contact_id,campaign_id,lead_id)::text,
            'contactId',contact_id,'contactName',contact_name,'leadId',lead_id,'campaignId',campaign_id,'campaignName',campaign_name,
            'category',category,'reason',reason,'reasonCode',reason_code,'waitingSince',waiting_since,'dueAt',due_at,'overdue',COALESCE(overdue,false),
            'advisor',COALESCE(advisor,''),'reconciliationRequired',reconciliation_required,'processingBlocked',processing_blocked) AS item,
            reconciliation_required,overdue,waiting_since,contact_id,campaign_id,lead_id
          FROM queued ORDER BY reconciliation_required DESC,COALESCE(overdue,false) DESC,waiting_since,contact_id,campaign_id,lead_id LIMIT ${limit} OFFSET ${offset}
        ) SELECT (SELECT count(*)::integer FROM queued) AS total,COALESCE(jsonb_agg(item ORDER BY reconciliation_required DESC,COALESCE(overdue,false) DESC,waiting_since,contact_id,campaign_id,lead_id),'[]'::jsonb) AS items FROM page
      `.execute(db);
      const result = page.rows[0]!;
      return {
        items: result.items.map((item) => ({
          ...item,
          waitingSince: new Date(item.waitingSince).toISOString(),
          dueAt:
            item.dueAt === null ? null : new Date(item.dueAt).toISOString(),
        })),
        total: result.total,
        limit,
        offset,
        hasMore: offset + result.items.length < result.total,
        asOf,
      };
    });
  }
}

function failure(code: string, category: "VALIDATION" | "AUTHORIZATION") {
  return applicationFailure({
    code: `LOAN_HUMAN_REPLY_QUEUE_${code}`,
    category,
    retryable: false,
    safeMessage: "The human reply queue could not be read",
  });
}
