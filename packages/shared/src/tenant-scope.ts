import type { ActorContext, VerifiedIdentity } from "./actor-context.js";
import type { PrincipalId, WorkspaceId } from "./ids.js";

const tenantScopeBrand: unique symbol = Symbol("TenantScope");

export interface TenantScope {
  readonly workspaceId: WorkspaceId;
  readonly principalId: PrincipalId;
  readonly [tenantScopeBrand]: true;
}

export function createTenantScope(
  identity: Pick<
    VerifiedIdentity | ActorContext,
    "workspaceId" | "principalId"
  >,
): TenantScope {
  return Object.freeze({
    workspaceId: identity.workspaceId,
    principalId: identity.principalId,
    [tenantScopeBrand]: true as const,
  });
}

export interface TenantUnitOfWork {
  withIdentity<T>(
    identity: VerifiedIdentity,
    work: (scope: TenantScope) => Promise<T>,
  ): Promise<T>;
  withActor<T>(
    actor: ActorContext,
    work: (scope: TenantScope) => Promise<T>,
  ): Promise<T>;
}
