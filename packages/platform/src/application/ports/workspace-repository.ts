import type { TenantScope, WorkspaceId } from "@durbash/shared";

import type { Workspace } from "../../domain/workspace.js";

export interface WorkspaceRepository {
  findActive(
    scope: TenantScope,
    workspaceId: WorkspaceId,
  ): Promise<Workspace | null>;
}
