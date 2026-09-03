import { sql } from "kysely";

import { principalId, workspaceId, type TenantScope } from "@durbash/shared";
import { tenantDatabase } from "@durbash/infra/postgres";

import type { MembershipRepository } from "../../application/ports/membership-repository.js";
import type { ActiveMembership } from "../../domain/membership.js";

interface MembershipRow {
  workspace_id: string;
  principal_id: string;
  principal_type: "HUMAN" | "SERVICE";
  role: "OWNER" | "OPERATOR" | "SERVICE";
  permissions: string[];
  permissions_version: string | number;
}

export class PostgresMembershipRepository implements MembershipRepository {
  async findActive(
    scope: TenantScope,
    requestedWorkspaceId: ReturnType<typeof workspaceId>,
    requestedPrincipalId: ReturnType<typeof principalId>,
  ): Promise<ActiveMembership | null> {
    const result = await sql<MembershipRow>`
      SELECT membership.workspace_id,
             membership.principal_id,
             principal.principal_type,
             membership.role,
             membership.permissions,
             membership.permissions_version
      FROM iam.workspace_memberships AS membership
      JOIN iam.principals AS principal
        ON principal.principal_id = membership.principal_id
      JOIN platform.workspaces AS workspace
        ON workspace.workspace_id = membership.workspace_id
      WHERE membership.workspace_id = ${scope.workspaceId}::uuid
        AND membership.workspace_id = ${requestedWorkspaceId}::uuid
        AND membership.principal_id = ${requestedPrincipalId}::uuid
        AND membership.status = 'ACTIVE'
        AND principal.status = 'ACTIVE'
        AND workspace.status = 'ACTIVE'
        AND workspace.deleted_at IS NULL
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    if (row === undefined) return null;

    return {
      workspaceId: workspaceId(row.workspace_id),
      principalId: principalId(row.principal_id),
      principalType: row.principal_type,
      role: row.role,
      permissions: Object.freeze([...row.permissions]),
      permissionsVersion: Number(row.permissions_version),
    };
  }
}
