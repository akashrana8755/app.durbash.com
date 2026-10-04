import { sql, type RawBuilder } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import type {
  LoanMessagingMetrics,
  LoanMessagingMetricsChannel,
  LoanMessagingMetricsQuery,
} from "@durbash/contracts";
import {
  applicationFailure,
  type ActorContext,
  type Clock,
  type TenantUnitOfWork,
} from "@durbash/shared";
import {
  assignedLeadSql,
  isStaffAdvisor,
  lockStaffAccess,
  staffForbidden,
} from "../loan-staff/access-policy.js";

const dayMs = 86_400_000;
const indiaOffsetMs = 19_800_000;

interface AggregateRow {
  sent: number;
  received: number;
  leadsReached: number;
  leadsReplied: number;
  delivered: number;
  failed: number;
  receiptsObserved: number;
  opening: number;
  followUp: number;
  aiReply: number;
  advisorReply: number;
  waiting: number;
  processing: number;
  queueFailed: number;
  uncertain: number;
  trend: LoanMessagingMetrics["trend"];
}

/** Counts durable provider operations without reading message bodies or customer identities. */
export class PostgresLoanMessagingMetricsService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly defaultChannel: LoanMessagingMetricsChannel,
    private readonly clock: Clock = { now: () => new Date() },
  ) {}

  async read(
    actor: ActorContext,
    query: LoanMessagingMetricsQuery = {},
  ): Promise<LoanMessagingMetrics> {
    if (!actor.grantedPermissions.includes("loan:read")) throw staffForbidden();
    validateQuery(query);
    const period = query.period ?? "7d";
    const channel = query.channel ?? this.defaultChannel;
    const now = this.clock.now();
    const lastDate = new Date(now.valueOf() + indiaOffsetMs)
      .toISOString()
      .slice(0, 10);
    const days = period === "today" ? 1 : period === "7d" ? 7 : 30;
    const from = new Date(
      Date.parse(`${lastDate}T00:00:00.000Z`) -
        indiaOffsetMs -
        (days - 1) * dayMs,
    );
    const firstDate = new Date(from.valueOf() + indiaOffsetMs)
      .toISOString()
      .slice(0, 10);

    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      const db = tenantDatabase(scope);
      if (
        actor.principalType !== "HUMAN" ||
        !actor.grantedPermissions.some((permission) =>
          permission.startsWith("staff:"),
        )
      ) {
        const current = await sql<{
          allowed: boolean;
        }>`SELECT loan.assert_current_actor(
          ${actor.permissionsVersion},${actor.principalType},ARRAY['loan:read']::text[]) AS allowed`.execute(
          db,
        );
        if (!current.rows[0]?.allowed) throw staffForbidden();
      }
      if (query.campaignId !== undefined) {
        // An inaccessible campaign and an absent campaign have the same response.
        const campaign = await sql`SELECT 1 FROM loan.campaigns c
          WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${query.campaignId}
          ${isStaffAdvisor(actor) ? sql`AND EXISTS(SELECT 1 FROM loan.campaign_leads l WHERE l.workspace_id=c.workspace_id AND l.campaign_id=c.id AND ${assignedLeadSql(actor, sql`l.application_id`)})` : sql``}`.execute(
          db,
        );
        if (!campaign.rows.length)
          throw applicationFailure({
            code: "LOAN_MESSAGING_CAMPAIGN_NOT_FOUND",
            category: "NOT_FOUND",
            retryable: false,
            safeMessage: "The selected campaign is unavailable.",
          });
      }

      const campaignFilter = (column: RawBuilder<unknown>) =>
        query.campaignId === undefined
          ? sql`true`
          : sql`${column}=${query.campaignId}`;
      const channelFilter = (column: RawBuilder<unknown>) =>
        channel === "whatsapp-cloud"
          ? sql`${column} LIKE 'meta:%'`
          : sql`${column} NOT LIKE 'meta:%'`;
      const includeUnattributedQueue =
        !isStaffAdvisor(actor) && query.campaignId === undefined;
      // RLS and stale campaign statistics can produce one-row estimates and repeated tenant scans.
      // Prefer set joins for this aggregate and restore the caller's local setting afterward.
      const planner = await sql<{
        previous: string;
      }>`SELECT current_setting('enable_nestloop') AS previous`.execute(db);
      await sql`SELECT set_config('enable_nestloop','off',true)`.execute(db);
      const result = await sql<AggregateRow>`WITH
        scoped_admissions AS (
          SELECT a.admission_id,a.account_id,a.provider_message_id,a.lead_id,a.campaign_id,a.admitted_at,
            m.occurred_at
          FROM loan.whatsapp_admissions a
          JOIN loan.messages m ON m.workspace_id=a.workspace_id AND m.id=a.inbound_message_id
          WHERE a.workspace_id=${scope.workspaceId}::uuid
            AND m.occurred_at>=${from} AND m.occurred_at<${now}
            AND ${channelFilter(sql`a.account_id`)}
            AND ${campaignFilter(sql`a.campaign_id`)}
            AND ${assignedLeadSql(actor, sql`a.lead_id`)}
        ),
        scoped_intents AS (
          SELECT c.outbound_message_id AS message_id,c.account_id,c.provider_message_id,
            c.campaign_id,c.lead_id,c.kind,c.status,c.sent_at
          FROM loan.outbound_commands c
          WHERE c.workspace_id=${scope.workspaceId}::uuid
            AND (c.status='UNKNOWN' OR (c.status='SENT' AND c.provider_message_id IS NOT NULL
              AND c.sent_at>=${from} AND c.sent_at<${now}))
            AND ${channelFilter(sql`c.account_id`)}
            AND ${campaignFilter(sql`c.campaign_id`)}
            AND ${assignedLeadSql(actor, sql`c.lead_id`)}
          UNION ALL
          SELECT o.outbound_message_id,o.account_id,o.provider_message_id,
            a.campaign_id,a.lead_id,'AI_REPLY',o.status,o.sent_at
          FROM loan.response_outbox o
          JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id
          JOIN loan.whatsapp_admissions a ON a.workspace_id=t.workspace_id AND a.admission_id=t.admission_id
          WHERE o.workspace_id=${scope.workspaceId}::uuid AND a.lead_id IS NOT NULL AND a.campaign_id IS NOT NULL
            AND (o.status='UNKNOWN' OR (o.status='SENT' AND o.provider_message_id IS NOT NULL
              AND o.sent_at>=${from} AND o.sent_at<${now}))
            AND ${channelFilter(sql`o.account_id`)}
            AND ${campaignFilter(sql`a.campaign_id`)}
            AND ${assignedLeadSql(actor, sql`a.lead_id`)}
        ),
        sent AS (
          SELECT DISTINCT ON(message_id) message_id,account_id,provider_message_id,
            campaign_id,lead_id,kind,sent_at
          FROM scoped_intents
          WHERE status='SENT' AND provider_message_id IS NOT NULL
            AND sent_at>=${from} AND sent_at<${now}
          ORDER BY message_id,sent_at
        ),
        received AS (
          SELECT * FROM scoped_admissions
        ),
        reached AS (
          SELECT lead_id,campaign_id,min(sent_at) AS first_sent FROM sent GROUP BY lead_id,campaign_id
        ),
        receipt_states AS (
          SELECT s.message_id,
            count(r.provider_message_id)>0 AS observed,
            coalesce(bool_or(r.status IN ('delivered','read')),false) AS delivered,
            coalesce(bool_or(r.status='failed'),false) AS failed
          FROM sent s LEFT JOIN loan.whatsapp_cloud_receipts r
            ON r.workspace_id=${scope.workspaceId}::uuid AND r.account_id=s.account_id
              AND r.provider_message_id=s.provider_message_id AND r.occurred_at<${now}
          GROUP BY s.message_id
        ),
        inbox_candidates AS (
          SELECT i.account_id,i.provider_message_id,i.state,a.admission_id
          FROM loan.whatsapp_cloud_inbox i
          LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=i.workspace_id
            AND a.account_id=i.account_id AND a.provider_message_id=i.provider_message_id
          WHERE i.workspace_id=${scope.workspaceId}::uuid
            AND i.state IN ('PENDING','PROCESSING','DEAD_LETTER','UNKNOWN')
            AND ${channelFilter(sql`i.account_id`)}
            AND ${campaignFilter(sql`a.campaign_id`)}
            AND ${includeUnattributedQueue ? sql`true` : sql`a.lead_id IS NOT NULL AND ${assignedLeadSql(actor, sql`a.lead_id`)}`}
          UNION ALL
          SELECT 'simulator:'||i.campaign_id,'simulator:'||i.command_id::text,
            CASE WHEN i.state='FAILED' THEN
              CASE WHEN i.error_code='RESPONSE_DELIVERY_UNKNOWN' OR i.result_reason='RESPONSE_DELIVERY_UNKNOWN'
                THEN 'UNKNOWN' ELSE 'DEAD_LETTER' END
              ELSE i.state END,a.admission_id
          FROM loan.simulator_inbox i
          LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=i.workspace_id
            AND a.account_id='simulator:'||i.campaign_id AND a.provider_message_id='simulator:'||i.command_id::text
          WHERE ${channel === "whap"} AND i.workspace_id=${scope.workspaceId}::uuid
            AND i.state IN ('PENDING','PROCESSING','FAILED')
            AND ${campaignFilter(sql`i.campaign_id`)}
            AND ${assignedLeadSql(actor, sql`i.lead_id`)}
        ),
        scoped_inbox AS (
          SELECT DISTINCT ON(account_id,provider_message_id) account_id,provider_message_id,state,admission_id
          FROM inbox_candidates ORDER BY account_id,provider_message_id,
            CASE state WHEN 'UNKNOWN' THEN 4 WHEN 'DEAD_LETTER' THEN 3 WHEN 'PROCESSING' THEN 2 ELSE 1 END DESC
        ),
        uncertain AS (
          SELECT message_id AS intent_id FROM scoped_intents WHERE status='UNKNOWN'
          UNION
          SELECT 'inbound:'||i.account_id||':'||i.provider_message_id FROM scoped_inbox i
          WHERE i.state='UNKNOWN' AND NOT EXISTS(
            SELECT 1 FROM loan.response_turns t JOIN loan.response_outbox o
              ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
            WHERE t.workspace_id=${scope.workspaceId}::uuid AND t.admission_id=i.admission_id AND o.status='UNKNOWN'
          )
        ),
        daily_sent AS (
          SELECT (sent_at AT TIME ZONE 'Asia/Kolkata')::date AS date,count(*)::integer AS count
          FROM sent GROUP BY 1
        ),
        daily_received AS (
          SELECT (occurred_at AT TIME ZONE 'Asia/Kolkata')::date AS date,count(*)::integer AS count
          FROM received GROUP BY 1
        )
        SELECT
          (SELECT count(*)::integer FROM sent) AS sent,
          (SELECT count(*)::integer FROM received) AS received,
          (SELECT count(DISTINCT lead_id)::integer FROM reached) AS "leadsReached",
          -- Provider inbound times have seconds precision. Server admission establishes order
          -- within that second; an older provider timestamp never becomes a reply on late retry.
          (SELECT count(DISTINCT r.lead_id)::integer FROM reached r WHERE EXISTS(
            SELECT 1 FROM received a WHERE a.lead_id=r.lead_id AND a.campaign_id=r.campaign_id
              AND a.admitted_at>r.first_sent AND a.occurred_at>=date_trunc('second',r.first_sent)
          )) AS "leadsReplied",
          (SELECT count(*) FILTER(WHERE delivered)::integer FROM receipt_states) AS delivered,
          (SELECT count(*) FILTER(WHERE failed AND NOT delivered)::integer FROM receipt_states) AS failed,
          (SELECT count(*) FILTER(WHERE observed)::integer FROM receipt_states) AS "receiptsObserved",
          (SELECT count(*) FILTER(WHERE kind='LAUNCH')::integer FROM sent) AS opening,
          (SELECT count(*) FILTER(WHERE kind='FOLLOW_UP')::integer FROM sent) AS "followUp",
          (SELECT count(*) FILTER(WHERE kind='AI_REPLY')::integer FROM sent) AS "aiReply",
          (SELECT count(*) FILTER(WHERE kind='ADVISOR')::integer FROM sent) AS "advisorReply",
          (SELECT count(*) FILTER(WHERE state='PENDING')::integer FROM scoped_inbox) AS waiting,
          (SELECT count(*) FILTER(WHERE state='PROCESSING')::integer FROM scoped_inbox) AS processing,
          (SELECT count(*) FILTER(WHERE state='DEAD_LETTER')::integer FROM scoped_inbox) AS "queueFailed",
          (SELECT count(*)::integer FROM uncertain) AS uncertain,
          (SELECT jsonb_agg(jsonb_build_object('date',d.date::text,'sent',coalesce(s.count,0),'received',coalesce(r.count,0)) ORDER BY d.date)
            FROM (SELECT generate_series(${firstDate}::date,${lastDate}::date,interval '1 day')::date AS date) d
            LEFT JOIN daily_sent s ON s.date=d.date LEFT JOIN daily_received r ON r.date=d.date) AS trend`.execute(
        db,
      );
      await sql`SELECT set_config('enable_nestloop',${planner.rows[0]!.previous},true)`.execute(
        db,
      );
      const row = result.rows[0]!;
      const receiptsAvailable =
        channel === "whatsapp-cloud" && row.receiptsObserved > 0;
      return {
        period,
        campaignId: query.campaignId ?? null,
        channel,
        simulated: channel === "whap",
        timeZone: "Asia/Kolkata",
        from: from.toISOString(),
        to: now.toISOString(),
        generatedAt: now.toISOString(),
        totals: {
          sent: row.sent,
          received: row.received,
          leadsReached: row.leadsReached,
          leadsReplied: row.leadsReplied,
          replyRate: percentage(row.leadsReplied, row.leadsReached),
          delivered: receiptsAvailable ? row.delivered : null,
          deliveryRate: receiptsAvailable
            ? percentage(row.delivered, row.sent)
            : null,
          failed: receiptsAvailable ? row.failed : null,
          receiptsObserved:
            channel === "whatsapp-cloud" ? row.receiptsObserved : 0,
        },
        breakdown: {
          opening: row.opening,
          followUp: row.followUp,
          aiReply: row.aiReply,
          advisorReply: row.advisorReply,
        },
        trend: row.trend,
        queue: {
          waiting: row.waiting,
          processing: row.processing,
          failed: row.queueFailed,
          uncertain: row.uncertain,
        },
      };
    });
  }
}

function percentage(count: number, total: number): number | null {
  return total === 0 ? null : Math.round((count / total) * 10_000) / 100;
}

function validateQuery(query: LoanMessagingMetricsQuery): void {
  if (
    (query.period !== undefined &&
      !["today", "7d", "30d"].includes(query.period)) ||
    (query.channel !== undefined &&
      !["whatsapp-cloud", "whap"].includes(query.channel)) ||
    (query.campaignId !== undefined &&
      (typeof query.campaignId !== "string" ||
        query.campaignId.length < 1 ||
        query.campaignId.length > 128))
  )
    throw applicationFailure({
      code: "LOAN_MESSAGING_METRICS_QUERY_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The message metrics filter is invalid.",
    });
}
