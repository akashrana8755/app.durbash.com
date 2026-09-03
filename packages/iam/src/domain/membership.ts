import type {
  MembershipRole,
  PrincipalId,
  PrincipalType,
  WorkspaceId,
} from "@durbash/shared";

export type MembershipStatus = "ACTIVE" | "SUSPENDED";

export interface ActiveMembership {
  readonly workspaceId: WorkspaceId;
  readonly principalId: PrincipalId;
  readonly principalType: PrincipalType;
  readonly role: MembershipRole;
  readonly permissions: readonly string[];
  readonly permissionsVersion: number;
}
