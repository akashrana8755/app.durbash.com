import { sql } from "kysely";

import { workspaceId, type TenantScope } from "@durbash/shared";
import { tenantDatabase } from "@durbash/infra/postgres";

import type { WorkspaceRepository } from "../../application/ports/workspace-repository.js";
import type { Workspace, WorkspaceStatus } from "../../domain/workspace.js";

interface WorkspaceRow {
  workspace_id: string;
  slug: string;
  status: WorkspaceStatus;
  capabilities_version: string | number;
  created_at: Date;
  updated_at: Date;
}

export class PostgresWorkspaceRepository implements WorkspaceRepository {
  async findActive(
    scope: TenantScope,
    requestedWorkspaceId: ReturnType<typeof workspaceId>,
  ): Promise<Workspace | null> {
    const result = await sql<WorkspaceRow>`
      SELECT workspace_id,
             slug,
             status,
             capabilities_version,
             created_at,
             updated_at
      FROM platform.workspaces
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND workspace_id = ${requestedWorkspaceId}::uuid
        AND status = 'ACTIVE'
        AND deleted_at IS NULL
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    if (row === undefined) return null;

    return {
      workspaceId: workspaceId(row.workspace_id),
      slug: row.slug,
      status: row.status,
      capabilitiesVersion: Number(row.capabilities_version),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
