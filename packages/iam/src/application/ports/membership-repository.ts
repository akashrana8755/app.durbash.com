import type { PrincipalId, TenantScope, WorkspaceId } from "@durbash/shared";

import type { ActiveMembership } from "../../domain/membership.js";

export interface MembershipRepository {
  findActive(
    scope: TenantScope,
    workspaceId: WorkspaceId,
    principalId: PrincipalId,
  ): Promise<ActiveMembership | null>;
}
