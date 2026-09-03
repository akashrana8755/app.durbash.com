import type { PrincipalId, PrincipalType, WorkspaceId } from "@durbash/shared";

export interface FederatedIdentityCandidate {
  readonly workspaceId: WorkspaceId;
  readonly issuer: string;
  readonly subject: string;
}

export interface ActiveFederatedPrincipal {
  readonly principalId: PrincipalId;
  readonly principalType: PrincipalType;
}

export interface FederatedIdentityRepository {
  findActive(
    candidate: FederatedIdentityCandidate,
  ): Promise<ActiveFederatedPrincipal | null>;
}
