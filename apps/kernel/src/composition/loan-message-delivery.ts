import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import type { TenantScope } from "@durbash/shared";
import type { LoanMessage } from "@durbash/contracts";

/** Delivery is mutable metadata; the original transcript remains append-only. */
export async function withCloudDelivery(
  scope: TenantScope,
  messages: readonly LoanMessage[],
): Promise<LoanMessage[]> {
  const ids = messages
    .filter((m) => m.direction === "outbound" && m.channel === "whatsapp-cloud")
    .map((m) => m.id);
  if (!ids.length) return [...messages];
  const result = await sql<{
    message_id: string;
    status: NonNullable<LoanMessage["deliveryStatus"]>;
    occurred_at: Date;
  }>`WITH targets AS (
    SELECT outbound_message_id AS message_id,account_id,provider_message_id FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND outbound_message_id=ANY(${ids}::text[])
    UNION ALL SELECT outbound_message_id AS message_id,account_id,provider_message_id FROM loan.response_outbox WHERE workspace_id=${scope.workspaceId}::uuid AND outbound_message_id=ANY(${ids}::text[])
  ) SELECT DISTINCT ON(t.message_id) t.message_id,r.status,r.occurred_at FROM targets t JOIN loan.whatsapp_cloud_receipts r ON r.workspace_id=${scope.workspaceId}::uuid AND r.account_id=t.account_id AND r.provider_message_id=t.provider_message_id ORDER BY t.message_id,(CASE r.status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END) DESC,r.occurred_at DESC`.execute(
    tenantDatabase(scope),
  );
  const receipts = new Map(result.rows.map((r) => [r.message_id, r]));
  return messages.map((message) => {
    const r = receipts.get(message.id);
    return r
      ? {
          ...message,
          deliveryStatus: r.status,
          deliveryUpdatedAt: r.occurred_at.toISOString(),
        }
      : message;
  });
}
