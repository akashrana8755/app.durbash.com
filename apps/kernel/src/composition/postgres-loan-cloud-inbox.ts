import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";
import type { LoanWhatsappIncomingHandler } from "../loan-whatsapp/incoming-handler.js";

export interface CloudReceipt {
  accountId: string;
  providerMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  occurredAt: string;
  errorCode?: string | null;
}
/** Keeps webhook work bounded and recoverable across process restarts. */
export class PostgresLoanCloudInbox {
  constructor(private readonly unitOfWork: TenantUnitOfWork) {}
  async enqueue(
    actor: ActorContext,
    messages: readonly VerifiedWhatsappMessage[],
    accepted = true,
  ) {
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      // Serialize callback snapshots against replacement: a callback resolved just
      // before retirement must not leave newly queued work for the retired account.
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      for (const message of messages) {
        const retired =
          await sql`SELECT 1 FROM loan.whatsapp_cloud_retired_connections WHERE workspace_id=${scope.workspaceId}::uuid AND ('meta:' || connection_id::text)=${message.accountId}`.execute(
            db,
          );
        const dispatch = accepted && retired.rows.length === 0;
        const result = await sql<{
          payload_hash: string;
        }>`INSERT INTO loan.whatsapp_cloud_inbox(workspace_id,account_id,provider_message_id,payload_hash,message,state,last_error_code) VALUES(${scope.workspaceId}::uuid,${message.accountId},${message.providerMessageId},${message.payloadHash},${JSON.stringify(message)}::jsonb,${dispatch ? "PENDING" : "IGNORED"},${dispatch ? null : "WHATSAPP_CLOUD_DISABLED"}) ON CONFLICT(workspace_id,account_id,provider_message_id) DO UPDATE SET provider_message_id=excluded.provider_message_id RETURNING payload_hash`.execute(
          db,
        );
        if (result.rows[0]?.payload_hash !== message.payloadHash)
          throw applicationFailure({
            code: "WHATSAPP_EVENT_CONFLICT",
            category: "CONFLICT",
            retryable: false,
            safeMessage: "Conflicting provider event",
          });
      }
    });
  }
  async receipts(actor: ActorContext, receipts: readonly CloudReceipt[]) {
    await this.unitOfWork.withActor(actor, async (scope) => {
      for (const receipt of receipts)
        await sql`INSERT INTO loan.whatsapp_cloud_receipts(workspace_id,account_id,provider_message_id,status,occurred_at,error_code) VALUES(${scope.workspaceId}::uuid,${receipt.accountId},${receipt.providerMessageId},${receipt.status},${new Date(receipt.occurredAt)},${receipt.errorCode ?? null}) ON CONFLICT DO NOTHING`.execute(
          tenantDatabase(scope),
        );
    });
  }
  async tick(actor: ActorContext, handler: LoanWhatsappIncomingHandler) {
    await this.applyReceipts(actor);
    // One worker per process; a DB lease also fences concurrent processes.
    const lease = randomUUID();
    const message = await this.unitOfWork.withActor(actor, async (scope) => {
      const row = await sql<{
        message: VerifiedWhatsappMessage;
      }>`WITH next AS (SELECT workspace_id,account_id,provider_message_id FROM loan.whatsapp_cloud_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('PENDING','PROCESSING') AND available_at<=clock_timestamp() ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE loan.whatsapp_cloud_inbox i SET state='PROCESSING',attempts=attempts+1,lease_token=${lease}::uuid,available_at=clock_timestamp()+interval '5 minutes' FROM next n WHERE i.workspace_id=n.workspace_id AND i.account_id=n.account_id AND i.provider_message_id=n.provider_message_id RETURNING i.message`.execute(
        tenantDatabase(scope),
      );
      return row.rows[0]?.message;
    });
    if (!message) return;
    let state = "DONE",
      errorCode: string | null = null;
    try {
      await handler.receive(message, actor.requestId, actor.traceId);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "PROCESSING_FAILED";
      errorCode = /^[A-Z0-9_]{1,100}$/.test(code) ? code : "PROCESSING_FAILED";
      state = [
        "LOAN_WHATSAPP_SENDER_UNRESOLVED",
        "WHATSAPP_CONNECTION_MISMATCH",
        "WHATSAPP_CAMPAIGN_NOT_CONNECTED",
        "WHATSAPP_CLOUD_DISABLED",
        "WHATSAPP_CLOUD_RETIRED",
      ].includes(errorCode)
        ? "IGNORED"
        : "PENDING";
    }
    await this.unitOfWork.withActor(actor, async (scope) => {
      await sql`UPDATE loan.whatsapp_cloud_inbox SET state=${state},last_error_code=${errorCode},available_at=clock_timestamp()+least(attempts*10,300)*interval '1 second',lease_token=NULL WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${message.accountId} AND provider_message_id=${message.providerMessageId} AND lease_token=${lease}::uuid`.execute(
        tenantDatabase(scope),
      );
    });
  }
  async applyReceipts(actor: ActorContext) {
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
        }>`SELECT outbound_message_id AS message_id,campaign_id,contact_id,kind FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${receipt.account_id} AND provider_message_id=${receipt.provider_message_id} UNION ALL SELECT o.outbound_message_id,a.campaign_id,t.contact_id,'RESPONSE' AS kind FROM loan.response_outbox o JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id JOIN loan.whatsapp_admissions a ON a.workspace_id=t.workspace_id AND a.admission_id=t.admission_id WHERE o.workspace_id=${scope.workspaceId}::uuid AND o.account_id=${receipt.account_id} AND o.provider_message_id=${receipt.provider_message_id}`.execute(
          db,
        );
        if (!targets.rows.length) continue;
        for (const target of targets.rows) {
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
  }
}
