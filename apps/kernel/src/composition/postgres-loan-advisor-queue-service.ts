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
import {
  ADVISOR_INTENT_ALIASES,
  type AdvisorQueueItem,
  type AdvisorQueuePage,
  type AdvisorQueueQuery,
  type AdvisorQueueService,
} from "../loan-workspace/advisor-queue.js";

/** Read-only current-stage projection. Queue membership never transfers ownership. */
export class PostgresLoanAdvisorQueueService implements AdvisorQueueService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly clock: Clock = { now: () => new Date() },
  ) {}

  async list(
    actor: ActorContext,
    query: AdvisorQueueQuery = {},
  ): Promise<AdvisorQueuePage> {
    const limit = query.limit ?? 50,
      offset = query.offset ?? 0,
      sort = query.sort ?? "oldest",
      sentiment = query.sentiment ?? "all";
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 999999 ||
      !["oldest", "newest", "intent"].includes(sort) ||
      ![
        "all",
        "POSITIVE",
        "NEUTRAL",
        "NEGATIVE",
        "UNCERTAIN",
        "UNASSESSED",
      ].includes(sentiment)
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
      // Ordering is part of the SQL projection, before LIMIT/OFFSET, with stable ties.
      const order =
        sort === "intent"
          ? sql`intent_rank,ready_since ASC NULLS LAST,contact_id,campaign_id,lead_id`
          : sort === "newest"
            ? sql`ready_since DESC NULLS LAST,contact_id,campaign_id,lead_id`
            : sql`ready_since ASC NULLS LAST,contact_id,campaign_id,lead_id`;
      const page = await sql<{ total: number; items: AdvisorQueueItem[] }>`
        WITH active AS (
          SELECT b.workspace_id,b.contact_id,b.campaign_id,b.lead_id,b.binding_version,
            c.name AS contact_name,${staffAdvisorNameSql(actor, sql`b.lead_id`, sql`c.payload->>'owner'`)} AS advisor,p.payload->>'name' AS campaign_name,l.stage,
            CASE WHEN l.payload->>'stageEnteredAt' ~ '^\\d{4}-\\d{2}-\\d{2}T' AND pg_input_is_valid(l.payload->>'stageEnteredAt','timestamp with time zone')
              THEN (l.payload->>'stageEnteredAt')::timestamptz END AS ready_since
          FROM loan.whatsapp_bindings b
          JOIN loan.contacts c ON c.workspace_id=b.workspace_id AND c.id=b.contact_id
          JOIN loan.campaigns p ON p.workspace_id=b.workspace_id AND p.id=b.campaign_id
          JOIN loan.applications l ON l.workspace_id=b.workspace_id AND l.id=b.lead_id AND l.contact_id=b.contact_id
          JOIN loan.funnels f ON f.workspace_id=b.workspace_id AND f.id=p.payload->>'funnelId'
          WHERE b.workspace_id=${scope.workspaceId}::uuid AND ${assignedLeadSql(actor, sql`b.lead_id`)} AND b.active AND p.status IN ('Active','Paused')
            AND c.payload->>'consent'='Opted in' AND NOT(l.payload ? 'closure') AND l.stage NOT IN ('Closed','Disbursed')
            AND l.stage=f.payload->>'readyForAdvisorStage' AND (f.payload->'stages') ? l.stage
            AND EXISTS(SELECT 1 FROM jsonb_array_elements(p.payload->'leads') member WHERE member->>'contactId'=b.contact_id AND member->>'applicationId'=b.lead_id)
        ), analysis AS (
          SELECT b.*,latest.output->'intent'->>'primary' AS intent,(latest.output->'intent'->>'confidence')::numeric AS intent_confidence,
            latest.output->'sentiment'->>'label' AS sentiment,(latest.output->'sentiment'->>'confidence')::numeric AS sentiment_confidence,
            latest.analysis_at
          FROM active b LEFT JOIN LATERAL (
            SELECT selected.output,t.updated_at AS analysis_at
            FROM loan.whatsapp_admissions a
            JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id AND t.contact_id=a.contact_id
            CROSS JOIN LATERAL (SELECT COALESCE(t.continuation_output,t.model_output) AS output) selected
            WHERE a.workspace_id=b.workspace_id AND a.contact_id=b.contact_id AND a.campaign_id=b.campaign_id
              AND a.lead_id=b.lead_id AND a.binding_version=b.binding_version
              AND (t.status IN ('SENT','UNKNOWN') OR (t.status='SUPPRESSED' AND t.reason IN ('TOOL_REPLY_WITHHELD','CONTINUATION_TOOL_REPLY_WITHHELD')))
              AND COALESCE(t.continuation_result,t.tool_result) IS NOT NULL
              AND (t.continuation_output IS NULL OR t.continuation_result IS NOT NULL)
              AND jsonb_typeof(selected.output->'intent'->'primary')='string' AND length(selected.output->'intent'->>'primary') BETWEEN 1 AND 200
              AND CASE WHEN jsonb_typeof(selected.output->'intent'->'confidence')='number' THEN (selected.output->'intent'->>'confidence')::numeric BETWEEN 0 AND 1 ELSE false END
              AND selected.output->'sentiment'->>'label' IN ('POSITIVE','NEUTRAL','NEGATIVE','UNCERTAIN')
              AND CASE WHEN jsonb_typeof(selected.output->'sentiment'->'confidence')='number' THEN (selected.output->'sentiment'->>'confidence')::numeric BETWEEN 0 AND 1 ELSE false END
            ORDER BY a.admitted_through_position DESC,a.admitted_at DESC,t.turn_id DESC LIMIT 1
          ) latest ON true
        ), classified AS (
          SELECT *,CASE WHEN intent_confidence<0.6 THEN 3
            WHEN regexp_replace(lower(trim(intent)),'[[:space:]-]+','_','g') IN (${sql.join(ADVISOR_INTENT_ALIASES.HIGH)}) THEN 0
            WHEN regexp_replace(lower(trim(intent)),'[[:space:]-]+','_','g') IN (${sql.join(ADVISOR_INTENT_ALIASES.MEDIUM)}) THEN 1
            WHEN regexp_replace(lower(trim(intent)),'[[:space:]-]+','_','g') IN (${sql.join(ADVISOR_INTENT_ALIASES.LOW)}) THEN 2
            ELSE 3 END AS intent_rank
          FROM analysis
        ), filtered AS (
          SELECT * FROM classified WHERE ${sentiment}='all' OR sentiment=${sentiment} OR (${sentiment}='UNASSESSED' AND sentiment IS NULL)
        ), page AS (
          SELECT *,jsonb_build_object('id',jsonb_build_array(contact_id,campaign_id,lead_id)::text,
            'contactId',contact_id,'contactName',contact_name,'leadId',lead_id,'campaignId',campaign_id,'campaignName',campaign_name,
            'stage',stage,'readySince',ready_since,'advisor',advisor,'intent',intent,'intentConfidence',intent_confidence,
            'intentPriority',CASE intent_rank WHEN 0 THEN 'HIGH' WHEN 1 THEN 'MEDIUM' WHEN 2 THEN 'LOW' ELSE 'UNASSESSED' END,
            'sentiment',sentiment,'sentimentConfidence',sentiment_confidence,'analysisAt',analysis_at) AS item
          FROM filtered ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}
        ) SELECT (SELECT count(*)::integer FROM filtered) AS total,COALESCE(jsonb_agg(item ORDER BY ${order}),'[]'::jsonb) AS items FROM page
      `.execute(db);
      const result = page.rows[0]!;
      return {
        items: result.items.map((item) => ({
          ...item,
          readySince:
            item.readySince === null
              ? null
              : new Date(item.readySince).toISOString(),
          analysisAt:
            item.analysisAt === null
              ? null
              : new Date(item.analysisAt).toISOString(),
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
    code: `LOAN_ADVISOR_QUEUE_${code}`,
    category,
    retryable: false,
    safeMessage: "The advisor queue could not be read",
  });
}
