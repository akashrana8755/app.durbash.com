import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import { applicationFailure, type TenantScope } from "@durbash/shared";
import type { LoanWhatsappCloudRuntime } from "./contracts.js";

export function cloudRoutingFailure(code: string) {
  return Object.assign(
    applicationFailure({
      code,
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "The campaign is not enabled for this messaging connection",
    }),
    { providerAttempted: false as const },
  );
}

/** Provider timestamps have second precision; only a disabled-to-enabled transition advances this fence. */
export function assertCloudAdmissionEnabled(
  connection:
    Pick<LoanWhatsappCloudRuntime, "enabled" | "enabledAt"> | undefined,
  occurredAt: string,
): void {
  if (
    !connection?.enabled ||
    !connection.enabledAt ||
    Date.parse(occurredAt) <
      Math.floor(Date.parse(connection.enabledAt) / 1000) * 1000
  )
    throw cloudRoutingFailure("WHATSAPP_CLOUD_DISABLED");
}
/** Called under the workspace transaction fence. Assignments survive disabling. */
export async function campaignMessagingAccount(
  scope: TenantScope,
  campaignId: string,
  whapAccount?: string,
): Promise<string> {
  const result = await sql<{
    connection_id: string;
    enabled: boolean;
    campaign_ids: string[];
  }>`SELECT connection_id,enabled,campaign_ids FROM loan.whatsapp_cloud_settings WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
    tenantDatabase(scope),
  );
  const row = result.rows[0];
  if (row?.campaign_ids.includes(campaignId)) {
    if (!row.enabled) throw cloudRoutingFailure("WHATSAPP_CLOUD_DISABLED");
    return `meta:${row.connection_id}`;
  }
  const retired =
    await sql`SELECT 1 FROM loan.whatsapp_cloud_retired_connections WHERE workspace_id=${scope.workspaceId}::uuid AND ${campaignId}=ANY(campaign_ids)`.execute(
      tenantDatabase(scope),
    );
  if (retired.rows.length) throw cloudRoutingFailure("WHATSAPP_CLOUD_RETIRED");
  if (!whapAccount)
    throw cloudRoutingFailure("WHATSAPP_CAMPAIGN_NOT_CONNECTED");
  return whapAccount;
}
