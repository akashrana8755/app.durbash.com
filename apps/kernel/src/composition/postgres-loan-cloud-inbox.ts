import type {
  LoanTelemetrySink,
  LoanTelemetryCorrelation,
  LoanTelemetryEvent,
} from "../loan-observability/contracts.js";
import { noopLoanTelemetry } from "../loan-observability/telemetry.js";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  isApplicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";
import {
  canonicalInboundPartition,
  inboundFailureDisposition,
  inboundRetryDelayMs,
  type LoanInboundQueueState,
} from "../loan-whatsapp/inbound-queue-policy.js";

export interface LoanInboundTickResult {
  claimed: boolean;
  completed: boolean;
  state?: LoanInboundQueueState;
}
export interface LoanInboundQueueMetrics {
  pending: number;
  processing: number;
  deadLetter: number;
  unknown: number;
  oldestPendingAgeSeconds: number;
  activePartitions: number;
}
export interface LoanInboundQueueFailure {
  accountId: string;
  providerMessageId: string;
  state: "DEAD_LETTER" | "UNKNOWN";
  lastErrorCode: string | null;
  attempts: number;
  receivedAt: string;
  receiptSequence: string;
}
interface ClaimedInbound {
  trace_id: string;
  received_at: Date;
  message: VerifiedWhatsappMessage;
  attempts: number;
  max_attempts: number;
  partition_key: string;
  receipt_sequence: string;
  state: LoanInboundQueueState;
}

export interface CloudReceipt {
  accountId: string;
  providerMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  occurredAt: string;
  errorCode?: string | null;
}
/** Keeps webhook work bounded and recoverable across process restarts. */
export class PostgresLoanCloudInbox {
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly random: () => number;
  private readonly telemetry: LoanTelemetrySink;
  private readonly admit:
    | ((
        scope: TenantScope,
        actor: ActorContext,
        message: VerifiedWhatsappMessage,
      ) => Promise<unknown>)
    | undefined;
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    options: {
      leaseMs?: number;
      maxAttempts?: number;
      retryBaseMs?: number;
      retryMaxMs?: number;
      random?: () => number;
      telemetry?: LoanTelemetrySink;
      admit?: (
        scope: TenantScope,
        actor: ActorContext,
        message: VerifiedWhatsappMessage,
      ) => Promise<unknown>;
    } = {},
  ) {
    this.leaseMs = options.leaseMs ?? 300_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 10_000;
    this.retryMaxMs = options.retryMaxMs ?? 300_000;
    this.random = options.random ?? Math.random;
    this.telemetry = options.telemetry ?? noopLoanTelemetry;
    this.admit = options.admit;
    if (
      !Number.isInteger(this.leaseMs) ||
      this.leaseMs < 1000 ||
      this.leaseMs > 600_000 ||
      !Number.isInteger(this.maxAttempts) ||
      this.maxAttempts < 1 ||
      this.maxAttempts > 100 ||
      !Number.isInteger(this.retryBaseMs) ||
      this.retryBaseMs < 100 ||
      !Number.isInteger(this.retryMaxMs) ||
      this.retryMaxMs < this.retryBaseMs
    )
      throw new Error("Invalid inbound queue configuration");
  }
  async enqueue(
    actor: ActorContext,
    messages: readonly VerifiedWhatsappMessage[],
    accepted = true,
  ) {
    const received: LoanTelemetryEvent[] = [];
    const started = Date.now();
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      // Admission writes take the workspace lock before any partition lock;
      // accepting the inbox and its CRM transcript is one atomic transaction.
      if (this.admit)
        await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
          db,
        );
      // Cloud retirement takes the exclusive workspace lock. Queue-only Whap
      // ingestion has no Cloud dependency.
      else if (
        messages.some((message) => message.accountId.startsWith("meta:"))
      )
        await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR SHARE`.execute(
          db,
        );
      const ordered = messages
        .map((message, index) => ({
          message,
          index,
          partition: canonicalInboundPartition(message.sender),
        }))
        .sort(
          (a, b) => a.partition.localeCompare(b.partition) || a.index - b.index,
        );
      for (const { message, partition } of ordered) {
        await sql`INSERT INTO loan.inbound_partitions(workspace_id,partition_key) VALUES(${scope.workspaceId}::uuid,${partition}) ON CONFLICT DO NOTHING`.execute(
          db,
        );
        // Receipt sequence assignment and commit are ordered within a partition.
        // This also serializes two concurrent webhook batches for one customer.
        await sql`SELECT partition_key FROM loan.inbound_partitions WHERE workspace_id=${scope.workspaceId}::uuid AND partition_key=${partition} FOR UPDATE`.execute(
          db,
        );
        const retired = message.accountId.startsWith("meta:")
          ? await sql`SELECT 1 FROM loan.whatsapp_cloud_retired_connections WHERE workspace_id=${scope.workspaceId}::uuid AND ('meta:' || connection_id::text)=${message.accountId}`.execute(
              db,
            )
          : { rows: [] };
        const dispatch = accepted && retired.rows.length === 0;
        const rejection = retired.rows.length
          ? "WHATSAPP_CLOUD_RETIRED"
          : "WHATSAPP_CLOUD_DISABLED";
        const result = await sql<{
          payload_hash: string;
          state: LoanInboundQueueState;
          trace_id: string;
        }>`INSERT INTO loan.whatsapp_cloud_inbox(workspace_id,account_id,provider_message_id,payload_hash,message,state,last_error_code,max_attempts) VALUES(${scope.workspaceId}::uuid,${message.accountId},${message.providerMessageId},${message.payloadHash},${JSON.stringify(message)}::jsonb,${dispatch ? "PENDING" : "IGNORED"},${dispatch ? null : rejection},${this.maxAttempts}) ON CONFLICT(workspace_id,account_id,provider_message_id) DO UPDATE SET provider_message_id=excluded.provider_message_id RETURNING payload_hash,state,trace_id`.execute(
          db,
        );
        if (result.rows[0]?.payload_hash !== message.payloadHash)
          throw applicationFailure({
            code: "WHATSAPP_EVENT_CONFLICT",
            category: "CONFLICT",
            retryable: false,
            safeMessage: "Conflicting provider event",
          });
        let receiptOutcome: LoanTelemetryEvent["outcome"] = dispatch
          ? "succeeded"
          : "suppressed";
        let receiptErrorCode: string | undefined;
        if (dispatch && result.rows[0]?.state !== "IGNORED" && this.admit) {
          try {
            await this.admit(scope, actor, message);
          } catch (error) {
            // Sender resolution fails before any admission/transcript writes.
            // Retain this verified event for owner review rather than asking the
            // provider to redeliver it indefinitely. All other failures roll back.
            if (
              !isApplicationFailure(error) ||
              error.code !== "LOAN_WHATSAPP_SENDER_UNRESOLVED" ||
              error.retryable
            )
              throw error;
            receiptOutcome = "failed";
            receiptErrorCode = error.code;
            await sql`UPDATE loan.whatsapp_cloud_inbox SET state='DEAD_LETTER',last_error_code=${error.code},completed_at=clock_timestamp()
              WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${message.accountId} AND provider_message_id=${message.providerMessageId}
                AND lease_token IS NULL AND state IN ('PENDING','DEAD_LETTER')`.execute(
              db,
            );
          }
        }
        received.push({
          correlation: {
            workspaceId: actor.workspaceId,
            traceId: result.rows[0].trace_id,
            accountId: message.accountId,
            providerMessageId: message.providerMessageId,
          },
          stage: "receipt",
          outcome: receiptOutcome,
          occurredAt: new Date().toISOString(),
          durationMs: Date.now() - started,
          ...(receiptErrorCode ? { errorCode: receiptErrorCode } : {}),
        });
      }
      if (messages.length)
        await sql`SELECT pg_notify('loan_inbound_ready',${scope.workspaceId})`.execute(
          db,
        );
    });
    for (const event of received) this.telemetry.record(event);
  }
  async receipts(actor: ActorContext, receipts: readonly CloudReceipt[]) {
    await this.unitOfWork.withActor(actor, async (scope) => {
      for (const receipt of receipts)
        await sql`INSERT INTO loan.whatsapp_cloud_receipts(workspace_id,account_id,provider_message_id,status,occurred_at,error_code) VALUES(${scope.workspaceId}::uuid,${receipt.accountId},${receipt.providerMessageId},${receipt.status},${new Date(receipt.occurredAt)},${receipt.errorCode ?? null}) ON CONFLICT DO NOTHING`.execute(
          tenantDatabase(scope),
        );
    });
  }
  async tick(
    actor: ActorContext,
    handler: LoanWhatsappIncomingHandler,
  ): Promise<LoanInboundTickResult> {
    // Receipt overlays run separately from processing. No process-wide or
    // workspace-wide lock is held while a handler calls a provider.
    const lease = randomUUID();
    const claim = await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      const row = await sql<ClaimedInbound>`WITH candidate AS (
        SELECT p.workspace_id,p.partition_key,i.account_id,i.provider_message_id,i.receipt_sequence
        FROM loan.whatsapp_cloud_inbox i JOIN loan.inbound_partitions p ON p.workspace_id=i.workspace_id AND p.partition_key=i.partition_key
        WHERE i.workspace_id=${scope.workspaceId}::uuid AND (p.lease_until IS NULL OR p.lease_until<=clock_timestamp())
          AND i.state IN ('PENDING','PROCESSING') AND i.available_at<=clock_timestamp()
          AND NOT EXISTS(SELECT 1 FROM loan.whatsapp_cloud_inbox earlier WHERE earlier.workspace_id=i.workspace_id AND earlier.partition_key=i.partition_key
            AND earlier.receipt_sequence<i.receipt_sequence AND earlier.state IN ('PENDING','PROCESSING','DEAD_LETTER','UNKNOWN'))
        ORDER BY i.receipt_sequence LIMIT 1 FOR UPDATE OF p SKIP LOCKED
      ), partition_claim AS (
        UPDATE loan.inbound_partitions p SET lease_token=${lease}::uuid,lease_until=clock_timestamp()+${this.leaseMs}*interval '1 millisecond',active_receipt_sequence=c.receipt_sequence
        FROM candidate c WHERE p.workspace_id=c.workspace_id AND p.partition_key=c.partition_key RETURNING p.*
      ) UPDATE loan.whatsapp_cloud_inbox i SET state=CASE WHEN i.attempts>=i.max_attempts THEN 'DEAD_LETTER' ELSE 'PROCESSING' END,
        attempts=CASE WHEN i.attempts>=i.max_attempts THEN i.attempts ELSE i.attempts+1 END,lease_token=${lease}::uuid,available_at=p.lease_until
        FROM partition_claim p,candidate c WHERE i.workspace_id=p.workspace_id AND i.partition_key=p.partition_key
          AND i.account_id=c.account_id AND i.provider_message_id=c.provider_message_id
          AND i.state IN ('PENDING','PROCESSING') AND i.available_at<=clock_timestamp()
        RETURNING i.message,i.attempts,i.max_attempts,i.partition_key,i.receipt_sequence::text,i.state,i.trace_id,i.received_at`.execute(
        db,
      );
      if (row.rows[0]) return { item: row.rows[0], claimed: true };
      // A finishing worker may commit after this statement's snapshot. The
      // UPDATE rechecks current inbox state, so a stale head is never replayed.
      // Release that empty claim and let the bounded worker keep draining.
      const released =
        await sql`UPDATE loan.inbound_partitions SET lease_token=NULL,lease_until=NULL,active_receipt_sequence=NULL
        WHERE workspace_id=${scope.workspaceId}::uuid AND lease_token=${lease}::uuid RETURNING partition_key`.execute(
          db,
        );
      return { item: undefined, claimed: released.rows.length > 0 };
    });
    const item = claim.item;
    if (!item) return { claimed: claim.claimed, completed: false };
    const message = item.message;
    const correlation: LoanTelemetryCorrelation = {
      workspaceId: actor.workspaceId,
      traceId: item.trace_id,
      accountId: message.accountId,
      providerMessageId: message.providerMessageId,
      attempt: item.attempts,
    };
    const started = Date.now();
    this.telemetry.record({
      correlation,
      stage: "queue",
      outcome: "started",
      occurredAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - item.received_at.getTime()),
    });
    let state: LoanInboundQueueState =
        item.state === "DEAD_LETTER" ? "DEAD_LETTER" : "DONE",
      errorCode: string | null =
        item.state === "DEAD_LETTER" ? "INBOUND_ATTEMPTS_EXHAUSTED" : null;
    let throttled = false;
    let throttleDelayMs = 60_000;
    let renewing = false;
    const heartbeat = setInterval(
      () => {
        if (renewing) return;
        renewing = true;
        void this.unitOfWork
          .withActor(actor, async (scope) => {
            await sql`WITH renewed AS (
          UPDATE loan.inbound_partitions SET lease_until=clock_timestamp()+${this.leaseMs}*interval '1 millisecond'
          WHERE workspace_id=${scope.workspaceId}::uuid AND partition_key=${item.partition_key} AND lease_token=${lease}::uuid RETURNING lease_until
        ) UPDATE loan.whatsapp_cloud_inbox SET available_at=r.lease_until FROM renewed r
          WHERE workspace_id=${scope.workspaceId}::uuid AND receipt_sequence=${item.receipt_sequence}::bigint AND lease_token=${lease}::uuid`.execute(
              tenantDatabase(scope),
            );
          })
          .catch(() => {})
          .finally(() => {
            renewing = false;
          });
      },
      Math.max(250, Math.min(30_000, Math.floor(this.leaseMs / 3))),
    );
    heartbeat.unref();
    try {
      const result =
        item.state === "DEAD_LETTER"
          ? undefined
          : await this.telemetry.withCorrelation(correlation, () =>
              handler.receive(message, actor.requestId, actor.traceId),
            );
      if (result?.reason === "RESPONSE_DELIVERY_UNKNOWN") {
        state = "UNKNOWN";
        errorCode = "RESPONSE_DELIVERY_UNKNOWN";
      }
    } catch (error) {
      const failure = inboundFailureDisposition(error);
      errorCode = failure.code;
      throttled = failure.throttle;
      throttleDelayMs = failure.retryAfterMs ?? 60_000;
      state =
        failure.state === "PENDING" &&
        !throttled &&
        item.attempts >= item.max_attempts
          ? "DEAD_LETTER"
          : failure.state;
    } finally {
      clearInterval(heartbeat);
    }
    const delay = throttled
      ? throttleDelayMs
      : inboundRetryDelayMs(
          item.attempts,
          this.retryBaseMs,
          this.retryMaxMs,
          this.random,
        );
    const committed = await this.unitOfWork.withActor(actor, async (scope) => {
      const result = await sql<{
        state: LoanInboundQueueState;
      }>`WITH released AS (
        UPDATE loan.inbound_partitions SET lease_token=NULL,lease_until=NULL,active_receipt_sequence=NULL
        WHERE workspace_id=${scope.workspaceId}::uuid AND partition_key=${item.partition_key} AND lease_token=${lease}::uuid RETURNING workspace_id
      ) UPDATE loan.whatsapp_cloud_inbox i SET state=${state},last_error_code=${errorCode},lease_token=NULL,
        attempts=i.attempts-${throttled ? 1 : 0},available_at=clock_timestamp()+${delay}*interval '1 millisecond',
        completed_at=${state === "PENDING" ? sql`NULL` : sql`clock_timestamp()`}
        FROM released r WHERE i.workspace_id=r.workspace_id AND i.receipt_sequence=${item.receipt_sequence}::bigint AND i.lease_token=${lease}::uuid RETURNING i.state`.execute(
        tenantDatabase(scope),
      );
      return result.rows.length > 0;
    });
    if (committed)
      this.telemetry.record({
        correlation,
        stage: "queue",
        outcome:
          state === "DONE"
            ? "succeeded"
            : state === "UNKNOWN"
              ? "unknown"
              : state === "PENDING"
                ? throttled
                  ? "paused"
                  : "retry"
                : state === "IGNORED"
                  ? "suppressed"
                  : "failed",
        occurredAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        ...(errorCode ? { errorCode } : {}),
      });
    return {
      claimed: true,
      completed: committed && (state === "DONE" || state === "IGNORED"),
      state,
    };
  }

  async readMetrics(actor: ActorContext): Promise<LoanInboundQueueMetrics> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertQueueAccess(scope, actor, false);
      const rows = await sql<LoanInboundQueueMetrics>`SELECT
        count(*) FILTER(WHERE state='PENDING')::integer AS pending,
        count(*) FILTER(WHERE state='PROCESSING')::integer AS processing,
        count(*) FILTER(WHERE state='DEAD_LETTER')::integer AS "deadLetter",
        count(*) FILTER(WHERE state='UNKNOWN')::integer AS unknown,
        coalesce(extract(epoch FROM clock_timestamp()-min(received_at) FILTER(WHERE state IN ('PENDING','PROCESSING'))),0)::float8 AS "oldestPendingAgeSeconds",
        (SELECT count(*)::integer FROM loan.inbound_partitions p WHERE p.workspace_id=${scope.workspaceId}::uuid AND p.lease_until>clock_timestamp()) AS "activePartitions"
        FROM loan.whatsapp_cloud_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('PENDING','PROCESSING','DEAD_LETTER','UNKNOWN')`.execute(
        tenantDatabase(scope),
      );
      return rows.rows[0]!;
    });
  }

  async listFailures(
    actor: ActorContext,
    options: { after?: string; limit?: number } = {},
  ): Promise<{
    failures: LoanInboundQueueFailure[];
    nextCursor: string | null;
  }> {
    if (actor.membershipRole !== "OWNER") throw queueForbidden();
    const limit = options.limit ?? 25;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (options.after !== undefined &&
        (!/^\d{1,19}$/.test(options.after) ||
          BigInt(options.after) > 9223372036854775807n))
    )
      throw applicationFailure({
        code: "LOAN_INBOUND_FAILURE_QUERY_INVALID",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "Invalid queue failure page",
      });
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertQueueAccess(scope, actor, false);
      const result = await sql<
        Omit<LoanInboundQueueFailure, "receivedAt"> & { receivedAt: Date }
      >`SELECT account_id AS "accountId",provider_message_id AS "providerMessageId",state,last_error_code AS "lastErrorCode",attempts,received_at AS "receivedAt",receipt_sequence::text AS "receiptSequence"
        FROM loan.whatsapp_cloud_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('DEAD_LETTER','UNKNOWN')
          ${options.after === undefined ? sql`` : sql`AND receipt_sequence>${options.after}::bigint`}
        ORDER BY receipt_sequence LIMIT ${limit + 1}`.execute(
        tenantDatabase(scope),
      );
      const page = result.rows.slice(0, limit);
      return {
        failures: page.map((row) => ({
          ...row,
          receivedAt: row.receivedAt.toISOString(),
        })),
        nextCursor:
          result.rows.length > limit ? page.at(-1)!.receiptSequence : null,
      };
    });
  }

  async retry(
    actor: ActorContext,
    input: { accountId: string; providerMessageId: string; reason: string },
  ): Promise<void> {
    if (
      actor.membershipRole !== "OWNER" ||
      !input.reason.trim() ||
      input.reason.length > 1000
    )
      throw applicationFailure({
        code: "LOAN_INBOUND_RETRY_FORBIDDEN",
        category: "AUTHORIZATION",
        retryable: false,
        safeMessage: "An owner and a retry reason are required",
      });
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await assertQueueAccess(scope, actor, true);
      const changed = await sql<{
        provider_message_id: string;
      }>`UPDATE loan.whatsapp_cloud_inbox i SET
        state=CASE WHEN i.state='UNKNOWN' THEN 'DONE' ELSE 'PENDING' END,
        attempts=CASE WHEN i.state='DEAD_LETTER' THEN 0 ELSE i.attempts END,available_at=clock_timestamp(),
        completed_at=CASE WHEN i.state='UNKNOWN' THEN clock_timestamp() ELSE NULL END,last_error_code=NULL,retried_at=clock_timestamp(),retried_by_principal_id=${actor.principalId}::uuid
        WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.account_id=${input.accountId} AND i.provider_message_id=${input.providerMessageId}
          AND i.lease_token IS NULL
          AND (i.state='DEAD_LETTER' OR (i.state='UNKNOWN' AND EXISTS (
            SELECT 1 FROM loan.whatsapp_admissions a JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
            JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
            WHERE a.workspace_id=i.workspace_id AND a.account_id=i.account_id AND a.provider_message_id=i.provider_message_id
              AND t.status IN ('SENT','SUPPRESSED') AND o.status IN ('SENT','CANCELLED')
          ))) RETURNING i.provider_message_id`.execute(db);
      if (!changed.rows.length)
        throw applicationFailure({
          code: "LOAN_INBOUND_RETRY_NOT_ALLOWED",
          category: "CONFLICT",
          retryable: false,
          safeMessage:
            "Only dead-letter processing or a reconciled delivery barrier may be recovered",
        });
      await sql`INSERT INTO audit.audit_events(workspace_id,actor_type,actor_principal_id,action,target_type,target_id,request_id,correlation_id,metadata) VALUES(${scope.workspaceId}::uuid,${actor.principalType},${actor.principalId}::uuid,'loan.inbound.owner_retry','inbound_message',${input.providerMessageId},${actor.requestId},${actor.traceId},${JSON.stringify({ reason: input.reason })}::jsonb)`.execute(
        db,
      );
      await sql`SELECT pg_notify('loan_inbound_ready',${scope.workspaceId})`.execute(
        db,
      );
    });
  }
  async applyReceipts(actor: ActorContext) {
    const observations: LoanTelemetryEvent[] = [];
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      const rows = await sql<{
        account_id: string;
        provider_message_id: string;
        status: CloudReceipt["status"];
        occurred_at: Date;
        error_code: string | null;
      }>`SELECT r.* FROM loan.whatsapp_cloud_receipts r WHERE r.workspace_id=${scope.workspaceId}::uuid AND NOT r.applied AND (EXISTS(SELECT 1 FROM loan.outbound_commands c WHERE c.workspace_id=r.workspace_id AND c.account_id=r.account_id AND c.provider_message_id=r.provider_message_id) OR EXISTS(SELECT 1 FROM loan.response_outbox o WHERE o.workspace_id=r.workspace_id AND o.account_id=r.account_id AND o.provider_message_id=r.provider_message_id)) ORDER BY r.occurred_at LIMIT 100 FOR UPDATE OF r SKIP LOCKED`.execute(
        db,
      );
      let changed = false;
      for (const receipt of rows.rows) {
        const targets = await sql<{
          message_id: string;
          campaign_id: string;
          contact_id: string;
          kind: string;
          lead_id: string;
          trace_id: string;
        }>`SELECT outbound_message_id AS message_id,campaign_id,contact_id,kind,lead_id,replace(command_id::text,'-','') AS trace_id FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${receipt.account_id} AND provider_message_id=${receipt.provider_message_id}
          UNION ALL SELECT o.outbound_message_id,a.campaign_id,t.contact_id,'RESPONSE' AS kind,a.lead_id,COALESCE(i.trace_id,replace(t.turn_id::text,'-','')) AS trace_id
          FROM loan.response_outbox o JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id JOIN loan.whatsapp_admissions a ON a.workspace_id=t.workspace_id AND a.admission_id=t.admission_id
          LEFT JOIN loan.whatsapp_cloud_inbox i ON i.workspace_id=a.workspace_id AND i.account_id=a.account_id AND i.provider_message_id=a.provider_message_id
          WHERE o.workspace_id=${scope.workspaceId}::uuid AND o.account_id=${receipt.account_id} AND o.provider_message_id=${receipt.provider_message_id}`.execute(
          db,
        );
        if (!targets.rows.length) continue;
        for (const target of targets.rows) {
          observations.push({
            correlation: {
              workspaceId: actor.workspaceId,
              traceId: target.trace_id,
              accountId: receipt.account_id,
              providerMessageId: receipt.provider_message_id,
              contactId: target.contact_id,
              campaignId: target.campaign_id,
              leadId: target.lead_id,
            },
            stage: "delivery",
            outcome: receipt.status === "failed" ? "failed" : "succeeded",
            occurredAt: receipt.occurred_at.toISOString(),
            ...(receipt.status === "failed"
              ? { errorCode: "LOAN_DELIVERY_FAILED" }
              : {}),
          });
          // Receipt state overlays the immutable transcript when it is read.
          if (target.kind === "LAUNCH" && receipt.status !== "sent") {
            const label =
              receipt.status === "read"
                ? "Read"
                : receipt.status === "delivered"
                  ? "Delivered"
                  : "Failed";
            await sql`UPDATE loan.campaigns SET payload=jsonb_set(payload,'{leads}',(SELECT jsonb_agg(CASE WHEN member->>'contactId'=${target.contact_id} AND (CASE member->>'delivery' WHEN 'Read' THEN 3 WHEN 'Delivered' THEN 2 WHEN 'Failed' THEN 1 ELSE 0 END)<=(CASE ${receipt.status}::text WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 ELSE 1 END) THEN jsonb_set(member,'{delivery}',${JSON.stringify(label)}::jsonb) ELSE member END ORDER BY ordinal) FROM jsonb_array_elements(payload->'leads') WITH ORDINALITY AS members(member,ordinal))) WHERE workspace_id=${scope.workspaceId}::uuid AND id=${target.campaign_id}`.execute(
              db,
            );
          }
        }
        await sql`UPDATE loan.whatsapp_cloud_receipts SET applied=true WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${receipt.account_id} AND provider_message_id=${receipt.provider_message_id} AND status=${receipt.status}`.execute(
          db,
        );
        changed = true;
      }
      if (changed)
        await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
          db,
        );
    });
    for (const event of observations) this.telemetry.record(event);
  }
}

function queueForbidden(): Error {
  return applicationFailure({
    code: "LOAN_INBOUND_QUEUE_FORBIDDEN",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "Current workspace queue access is required",
  });
}
async function assertQueueAccess(
  scope: TenantScope,
  actor: ActorContext,
  write: boolean,
): Promise<void> {
  const permissions = write ? ["loan:read", "loan:write"] : ["loan:read"];
  const result = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},${permissions}::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!result.rows[0]?.allowed) throw queueForbidden();
}
