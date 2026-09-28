import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import { applicationFailure, type TenantScope } from "@durbash/shared";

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
  if (!whapAccount)
    throw cloudRoutingFailure("WHATSAPP_CAMPAIGN_NOT_CONNECTED");
  return whapAccount;
}
