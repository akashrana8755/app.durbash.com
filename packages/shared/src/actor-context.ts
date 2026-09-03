import type { PrincipalId, RequestId, TraceId, WorkspaceId } from "./ids.js";

export type PrincipalType = "HUMAN" | "SERVICE";
export type AuthenticationMethod = "DEV_JWT" | "OIDC" | "API_KEY" | "WEBHOOK";
export type MembershipRole = "OWNER" | "OPERATOR" | "SERVICE";

export interface ActorContext {
  readonly requestId: RequestId;
  readonly traceId: TraceId;
  readonly workspaceId: WorkspaceId;
  readonly principalId: PrincipalId;
  readonly principalType: PrincipalType;
  readonly authenticationMethod: AuthenticationMethod;
  readonly membershipRole: MembershipRole;
  readonly grantedPermissions: readonly string[];
  readonly permissionsVersion: number;
}

export interface VerifiedIdentity {
  readonly requestId: RequestId;
  readonly traceId: TraceId;
  readonly workspaceId: WorkspaceId;
  readonly principalId: PrincipalId;
  readonly principalType: PrincipalType;
  readonly authenticationMethod: AuthenticationMethod;
}
