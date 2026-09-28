import type {
  ActorContext,
  RequestId,
  TraceId,
  VerifiedIdentity,
} from "@durbash/shared";

export type StaffRole = "OWNER" | "MANAGER" | "ADVISOR";
export interface StaffMember {
  readonly principalId: string;
  readonly displayName: string;
  readonly email: string;
  readonly role: StaffRole;
  readonly status: "ACTIVE" | "SUSPENDED";
  readonly lastLoginAt: string | null;
}
export interface StaffInvitation {
  readonly id: string;
  readonly email: string;
  readonly role: StaffRole;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly status: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
}
export interface StaffAuditEvent {
  readonly id: string;
  readonly actorPrincipalId: string;
  readonly action: string;
  readonly targetPrincipalId: string | null;
  readonly details: Record<string, unknown>;
  readonly createdAt: string;
}
export interface OidcLoginAttempt {
  readonly stateHash: string;
  readonly browserHash: string;
  readonly verifier: string;
  readonly nonceHash: string;
  readonly invitationHash: string | null;
}
export interface StaffIdentityClaims {
  readonly subject: string;
  readonly email: string;
  readonly displayName: string;
}
export interface StaffSession {
  readonly user: StaffMember;
  readonly expiresAt: string;
}
export interface LoanStaffRepository {
  saveLoginAttempt(attempt: OidcLoginAttempt): Promise<void>;
  consumeLoginAttempt(
    stateHash: string,
    browserHash: string,
  ): Promise<OidcLoginAttempt | null>;
  createSession(
    claims: StaffIdentityClaims,
    invitationHash: string | null,
    sessionHash: string,
  ): Promise<void>;
  findSession(sessionHash: string): Promise<StaffSession | null>;
  revokeSession(sessionHash: string): Promise<void>;
  updateProfile(actor: ActorContext, displayName: string): Promise<StaffMember>;
  members(actor: ActorContext): Promise<readonly StaffMember[]>;
  invitations(actor: ActorContext): Promise<readonly StaffInvitation[]>;
  invite(
    actor: ActorContext,
    email: string,
    role: StaffRole,
    tokenHash: string,
  ): Promise<StaffInvitation>;
  revokeInvitation(actor: ActorContext, id: string): Promise<void>;
  updateMember(
    actor: ActorContext,
    principalId: string,
    changes: { role?: StaffRole; status?: "ACTIVE" | "SUSPENDED" },
  ): Promise<StaffMember>;
  revokeSessions(actor: ActorContext, principalId: string): Promise<void>;
  audit(actor: ActorContext): Promise<readonly StaffAuditEvent[]>;
}
export interface StaffAuthenticator {
  authenticateCookie(
    cookie: string | undefined,
    requestId: RequestId,
    traceId: TraceId,
  ): Promise<VerifiedIdentity>;
}
