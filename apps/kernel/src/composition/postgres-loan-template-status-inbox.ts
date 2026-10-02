import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type { CloudTemplateStatusEvent } from "../loan-whatsapp-cloud/webhook.js";

/** Stores signed events before acknowledgment; idle ticks never call Meta. */
export class PostgresLoanTemplateStatusInbox {
  constructor(private readonly unitOfWork: TenantUnitOfWork) {}
  async enqueue(
    actor: ActorContext,
    events: readonly CloudTemplateStatusEvent[],
  ) {
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      const settings = await sql<{
        connection_id: string;
        waba_id: string;
      }>`SELECT connection_id,waba_id FROM loan.whatsapp_cloud_settings WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        db,
      );
      for (const event of events) {
        if (
          !/^[a-f0-9]{64}$/u.test(event.payloadHash) ||
          !/^[1-9][0-9]{0,31}$/u.test(event.providerTemplateId)
        )
          throw applicationFailure({
            code: "WHATSAPP_TEMPLATE_EVENT_INVALID",
            category: "VALIDATION",
            retryable: false,
            safeMessage: "Invalid template event.",
          });
        const active =
          settings.rows[0]?.connection_id === event.connectionId &&
          settings.rows[0]?.waba_id === event.wabaId;
        await sql`INSERT INTO loan.whatsapp_template_status_inbox(workspace_id,connection_id,provider_template_id,payload_hash,event,state,last_error_code) VALUES(${scope.workspaceId}::uuid,${event.connectionId}::uuid,${event.providerTemplateId},${event.payloadHash},${JSON.stringify(event)}::jsonb,${active ? "PENDING" : "IGNORED"},${active ? null : "TEMPLATE_CONFIGURATION_CHANGED"}) ON CONFLICT DO NOTHING`.execute(
          db,
        );
      }
    });
  }
  async tick(
    actor: ActorContext,
    synchronize: (
      actor: ActorContext,
      event: CloudTemplateStatusEvent,
    ) => Promise<unknown>,
  ) {
    const lease = randomUUID();
    const event = await this.unitOfWork.withActor(actor, async (scope) => {
      const result = await sql<{
        event: CloudTemplateStatusEvent;
      }>`WITH next AS (SELECT workspace_id,connection_id,payload_hash FROM loan.whatsapp_template_status_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('PENDING','PROCESSING') AND available_at<=clock_timestamp() ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE loan.whatsapp_template_status_inbox i SET state='PROCESSING',attempts=attempts+1,lease_token=${lease}::uuid,available_at=clock_timestamp()+interval '5 minutes' FROM next n WHERE i.workspace_id=n.workspace_id AND i.connection_id=n.connection_id AND i.payload_hash=n.payload_hash RETURNING i.event`.execute(
        tenantDatabase(scope),
      );
      return result.rows[0]?.event;
    });
    if (!event) return;
    let state = "DONE",
      errorCode: string | null = null;
    try {
      await synchronize(actor, event);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "TEMPLATE_SYNC_FAILED";
      errorCode = /^[A-Z0-9_]{1,100}$/u.test(code)
        ? code
        : "TEMPLATE_SYNC_FAILED";
      state =
        errorCode === "TEMPLATE_CONFIGURATION_CHANGED" ? "IGNORED" : "PENDING";
    }
    await this.unitOfWork.withActor(actor, async (scope) => {
      await sql`UPDATE loan.whatsapp_template_status_inbox SET state=${state},last_error_code=${errorCode},lease_token=NULL,available_at=clock_timestamp()+least(attempts*10,300)*interval '1 second' WHERE workspace_id=${scope.workspaceId}::uuid AND connection_id=${event.connectionId}::uuid AND payload_hash=${event.payloadHash} AND lease_token=${lease}::uuid`.execute(
        tenantDatabase(scope),
      );
    });
  }
}
