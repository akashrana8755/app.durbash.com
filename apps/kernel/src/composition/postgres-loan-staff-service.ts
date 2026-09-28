import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  requestId,
  traceId,
  type ActorContext,
  type PrincipalId,
  type TenantScope,
  type TenantUnitOfWork,
  type VerifiedIdentity,
  type WorkspaceId,
} from "@durbash/shared";
import type { LoanStaffConfig } from "../loan-staff/config.js";
import type {
  LoanStaffRepository,
  OidcLoginAttempt,
  StaffAuditEvent,
  StaffIdentityClaims,
  StaffInvitation,
  StaffMember,
  StaffRole,
  StaffSession,
} from "../loan-staff/contracts.js";
import { authenticationFailure } from "../auth/bearer-credential.js";

const memberColumns = sql`b.principal_id::text AS "principalId", b.display_name AS "displayName", b.email,
 CASE WHEN m.role='OWNER' THEN 'OWNER' WHEN 'staff:manager'=ANY(m.permissions) THEN 'MANAGER' ELSE 'ADVISOR' END AS role,
 m.status, b.last_login_at::text AS "lastLoginAt"`;
const invitationColumns = sql`id::text,email,role,expires_at::text AS "expiresAt",created_at::text AS "createdAt",
 CASE WHEN accepted_at IS NOT NULL THEN 'ACCEPTED' WHEN revoked_at IS NOT NULL THEN 'REVOKED' WHEN expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE 'PENDING' END AS status`;

export class PostgresLoanStaffService implements LoanStaffRepository {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly config: LoanStaffConfig,
    private readonly scope: {
      readonly workspaceId: WorkspaceId;
      readonly principalId: PrincipalId;
    },
  ) {}
  private preauth<T>(callback: (scope: TenantScope) => Promise<T>): Promise<T> {
    const identity: VerifiedIdentity = {
      ...this.scope,
      principalType: "HUMAN",
      authenticationMethod: "OIDC",
      requestId: requestId(randomUUID()),
      traceId: traceId(randomUUID()),
    };
    return this.unitOfWork.withIdentity(identity, callback);
  }
  async saveLoginAttempt(attempt: OidcLoginAttempt): Promise<void> {
    await this.preauth(async (scope) => {
      const db = tenantDatabase(scope);
      await sql`DELETE FROM loan.staff_login_attempts WHERE workspace_id=${scope.workspaceId}::uuid AND expires_at<clock_timestamp()`.execute(
        db,
      );
      await sql`INSERT INTO loan.staff_login_attempts(workspace_id,state_hash,browser_hash,nonce_hash,verifier,invitation_hash,expires_at)
       VALUES(${scope.workspaceId}::uuid,${attempt.stateHash},${attempt.browserHash},${attempt.nonceHash},${attempt.verifier},${attempt.invitationHash},clock_timestamp()+interval '10 minutes')`.execute(
        db,
      );
    });
  }
  consumeLoginAttempt(
    stateHash: string,
    browserHash: string,
  ): Promise<OidcLoginAttempt | null> {
    return this.preauth(async (scope) => {
      const result =
        await sql<OidcLoginAttempt>`DELETE FROM loan.staff_login_attempts WHERE workspace_id=${scope.workspaceId}::uuid AND state_hash=${stateHash} AND browser_hash=${browserHash} AND expires_at>clock_timestamp()
        RETURNING state_hash AS "stateHash",browser_hash AS "browserHash",nonce_hash AS "nonceHash",verifier,invitation_hash AS "invitationHash"`.execute(
          tenantDatabase(scope),
        );
      return result.rows[0] ?? null;
    });
  }
  async createSession(
    claims: StaffIdentityClaims,
    invitationHash: string | null,
    sessionHash: string,
  ): Promise<void> {
    try {
      await this.preauth(async (scope) => {
        const db = tenantDatabase(scope);
        const result = await sql<{
          principal_id: string;
        }>`SELECT loan.staff_admit_identity(${this.config.issuer},${claims.subject},${claims.email},${claims.displayName},${invitationHash},${this.scope.principalId}::uuid,${this.config.bootstrapOwnerEmail})::text AS principal_id`.execute(
          db,
        );
        const principal = result.rows[0]!.principal_id;
        await sql`INSERT INTO loan.staff_sessions(workspace_id,token_hash,principal_id,expires_at) VALUES(${scope.workspaceId}::uuid,${sessionHash},${principal}::uuid,clock_timestamp()+${this.config.sessionSeconds}*interval '1 second')`.execute(
          db,
        );
        await recordAudit(scope, principal, "STAFF_LOGIN", principal, {});
      });
    } catch {
      throw authenticationFailure();
    }
  }
  findSession(sessionHash: string): Promise<StaffSession | null> {
    return this.preauth(async (scope) => {
      const result = await sql<
        StaffMember & { expiresAt: string }
      >`SELECT ${memberColumns},s.expires_at::text AS "expiresAt" FROM loan.staff_sessions s
       JOIN loan.staff_bindings b USING(workspace_id,principal_id) JOIN iam.workspace_memberships m USING(workspace_id,principal_id)
       JOIN iam.principals p ON p.principal_id=s.principal_id JOIN platform.workspaces w ON w.workspace_id=s.workspace_id
       WHERE s.workspace_id=${scope.workspaceId}::uuid AND s.token_hash=${sessionHash} AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
       AND m.status='ACTIVE' AND p.status='ACTIVE' AND p.principal_type='HUMAN' AND w.status='ACTIVE'`.execute(
        tenantDatabase(scope),
      );
      const row = result.rows[0];
      if (!row) return null;
      const { expiresAt, ...user } = row;
      return { user, expiresAt };
    });
  }
  async revokeSession(sessionHash: string): Promise<void> {
    await this.preauth(async (scope) => {
      const result = await sql<{
        principal_id: string;
      }>`UPDATE loan.staff_sessions SET revoked_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND token_hash=${sessionHash} AND revoked_at IS NULL RETURNING principal_id::text`.execute(
        tenantDatabase(scope),
      );
      if (result.rows[0])
        await recordAudit(
          scope,
          result.rows[0].principal_id,
          "STAFF_LOGOUT",
          result.rows[0].principal_id,
          {},
        );
    });
  }
  async updateProfile(
    actor: ActorContext,
    displayName: string,
  ): Promise<StaffMember> {
    const permission = actor.grantedPermissions.find((value) =>
      ["staff:owner", "staff:manager", "staff:advisor"].includes(value),
    );
    if (
      actor.principalType !== "HUMAN" ||
      actor.authenticationMethod !== "OIDC" ||
      !permission
    )
      throw denied();
    if (
      typeof displayName !== "string" ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(displayName) ||
      displayName.trim().length < 1 ||
      displayName.trim().length > 160
    )
      throw applicationFailure({
        code: "STAFF_PROFILE_INVALID",
        category: "VALIDATION",
        retryable: false,
        safeMessage:
          "Enter a name between 1 and 160 characters without control characters.",
      });
    const name = displayName.trim();
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('loan-staff:' || ${scope.workspaceId}::text,0))`.execute(
        db,
      );
      const access = await sql<{
        allowed: boolean;
        bound: boolean;
      }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},'HUMAN',ARRAY[${permission},'loan:read']::text[]) AS allowed,EXISTS(SELECT 1 FROM loan.staff_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${actor.principalId}::uuid) AS bound`.execute(
        db,
      );
      if (!access.rows[0]?.allowed || !access.rows[0].bound) throw denied();
      await sql`SELECT loan.staff_update_profile(${name},${actor.permissionsVersion})`.execute(
        db,
      );
      await recordAudit(
        scope,
        actor.principalId,
        "PROFILE_UPDATED",
        actor.principalId,
        {},
      );
      const result =
        await sql<StaffMember>`SELECT ${memberColumns} FROM loan.staff_bindings b JOIN iam.workspace_memberships m USING(workspace_id,principal_id) WHERE b.workspace_id=${scope.workspaceId}::uuid AND b.principal_id=${actor.principalId}::uuid`.execute(
          db,
        );
      return result.rows[0]!;
    });
  }
  members(actor: ActorContext): Promise<readonly StaffMember[]> {
    requireManager(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, false);
      return (
        await sql<StaffMember>`SELECT ${memberColumns} FROM loan.staff_bindings b JOIN iam.workspace_memberships m USING(workspace_id,principal_id) WHERE b.workspace_id=${scope.workspaceId}::uuid ORDER BY b.display_name LIMIT 1000`.execute(
          tenantDatabase(scope),
        )
      ).rows;
    });
  }
  invitations(actor: ActorContext): Promise<readonly StaffInvitation[]> {
    requireOwner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, false);
      return (
        await sql<StaffInvitation>`SELECT ${invitationColumns} FROM loan.staff_invitations WHERE workspace_id=${scope.workspaceId}::uuid ORDER BY created_at DESC LIMIT 200`.execute(
          tenantDatabase(scope),
        )
      ).rows;
    });
  }
  invite(
    actor: ActorContext,
    email: string,
    role: StaffRole,
    tokenHash: string,
  ): Promise<StaffInvitation> {
    requireOwner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      const db = tenantDatabase(scope);
      const exists = await sql<{
        found: boolean;
      }>`SELECT EXISTS(SELECT 1 FROM loan.staff_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND email=${email}) AS found`.execute(
        db,
      );
      if (exists.rows[0]?.found)
        throw conflict("That email already belongs to a staff member");
      await sql`UPDATE loan.staff_invitations SET revoked_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND email=${email} AND accepted_at IS NULL AND revoked_at IS NULL`.execute(
        db,
      );
      const result =
        await sql<StaffInvitation>`INSERT INTO loan.staff_invitations(workspace_id,id,email,role,token_hash,invited_by_principal_id,expires_at) VALUES(${scope.workspaceId}::uuid,${randomUUID()}::uuid,${email},${role},${tokenHash},${actor.principalId}::uuid,clock_timestamp()+interval '24 hours') RETURNING ${invitationColumns}`.execute(
          db,
        );
      await recordAudit(scope, actor.principalId, "STAFF_INVITED", null, {
        email,
        role,
      });
      return result.rows[0]!;
    });
  }
  async revokeInvitation(actor: ActorContext, id: string): Promise<void> {
    requireOwner(actor);
    await this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      await sql`UPDATE loan.staff_invitations SET revoked_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid AND accepted_at IS NULL AND revoked_at IS NULL`.execute(
        tenantDatabase(scope),
      );
      await recordAudit(
        scope,
        actor.principalId,
        "STAFF_INVITATION_REVOKED",
        null,
        { invitationId: id },
      );
    });
  }
  async updateMember(
    actor: ActorContext,
    principalId: string,
    changes: { role?: StaffRole; status?: "ACTIVE" | "SUSPENDED" },
  ): Promise<StaffMember> {
    requireOwner(actor);
    try {
      return await this.unitOfWork.withActor(actor, async (scope) => {
        await fence(scope, actor, true);
        const db = tenantDatabase(scope);
        const previous = (
          await sql<StaffMember>`SELECT ${memberColumns} FROM loan.staff_bindings b JOIN iam.workspace_memberships m USING(workspace_id,principal_id) WHERE b.workspace_id=${scope.workspaceId}::uuid AND b.principal_id=${principalId}::uuid`.execute(
            db,
          )
        ).rows[0];
        if (!previous) throw conflict("Staff member was not found");
        await sql`SELECT loan.staff_update_member(${principalId}::uuid,${changes.role ?? previous.role},${changes.status ?? previous.status})`.execute(
          db,
        );
        await recordAudit(
          scope,
          actor.principalId,
          "STAFF_UPDATED",
          principalId,
          { ...changes },
        );
        return { ...previous, ...changes };
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "23514"
      )
        throw conflict("The last active owner cannot be suspended or demoted");
      throw error;
    }
  }
  async revokeSessions(
    actor: ActorContext,
    principalId: string,
  ): Promise<void> {
    requireOwner(actor);
    await this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, true);
      const member = await sql<{
        present: boolean;
      }>`SELECT EXISTS (SELECT 1 FROM loan.staff_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${principalId}::uuid) AS present`.execute(
        tenantDatabase(scope),
      );
      if (!member.rows[0]?.present)
        throw conflict("Staff member was not found");
      await sql`UPDATE loan.staff_sessions SET revoked_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${principalId}::uuid AND revoked_at IS NULL`.execute(
        tenantDatabase(scope),
      );
      await recordAudit(
        scope,
        actor.principalId,
        "STAFF_SESSIONS_REVOKED",
        principalId,
        {},
      );
    });
  }
  audit(actor: ActorContext): Promise<readonly StaffAuditEvent[]> {
    requireOwner(actor);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await fence(scope, actor, false);
      return (
        await sql<StaffAuditEvent>`SELECT id::text,actor_principal_id::text AS "actorPrincipalId",action,target_principal_id::text AS "targetPrincipalId",details,created_at::text AS "createdAt" FROM loan.staff_audit WHERE workspace_id=${scope.workspaceId}::uuid ORDER BY created_at DESC LIMIT 200`.execute(
          tenantDatabase(scope),
        )
      ).rows;
    });
  }
}
function requireOwner(actor: ActorContext): void {
  if (actor.principalType !== "HUMAN" || actor.membershipRole !== "OWNER")
    throw denied();
}
function requireManager(actor: ActorContext): void {
  if (
    actor.principalType !== "HUMAN" ||
    (actor.membershipRole !== "OWNER" &&
      !actor.grantedPermissions.includes("staff:manager"))
  )
    throw denied();
}
function denied() {
  return applicationFailure({
    code: "STAFF_FORBIDDEN",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "You do not have permission to manage staff",
  });
}
function conflict(message: string) {
  return applicationFailure({
    code: "STAFF_CONFLICT",
    category: "CONFLICT",
    retryable: false,
    safeMessage: message,
  });
}
async function recordAudit(
  scope: TenantScope,
  actor: string,
  action: string,
  target: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  await sql`INSERT INTO loan.staff_audit(workspace_id,id,actor_principal_id,action,target_principal_id,details) VALUES(${scope.workspaceId}::uuid,${randomUUID()}::uuid,${actor}::uuid,${action},${target}::uuid,${JSON.stringify(details)}::jsonb)`.execute(
    tenantDatabase(scope),
  );
}

async function fence(
  scope: TenantScope,
  actor: ActorContext,
  write: boolean,
): Promise<void> {
  const db = tenantDatabase(scope);
  // Serialize staff lifecycle before taking any IAM locks. Resource transactions
  // independently hold IAM SHARE locks; no loan/platform lock upgrade is needed.
  if (write)
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('loan-staff:' || ${scope.workspaceId}::text,0))`.execute(
      db,
    );
  const permission =
    actor.membershipRole === "OWNER" ? "staff:manage" : "staff:manager";
  const result = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},'HUMAN',ARRAY[${permission}]::text[]) AS allowed`.execute(
    db,
  );
  if (!result.rows[0]?.allowed) throw denied();
}
