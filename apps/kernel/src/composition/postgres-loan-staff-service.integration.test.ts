import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import { ResolveActor } from "@durbash/iam";
import { PostgresMembershipRepository } from "@durbash/iam/postgres";
import {
  principalId,
  workspaceId,
  requestId,
  traceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanStaffService } from "./postgres-loan-staff-service.js";
import { hashStaffToken } from "../loan-staff/oidc.js";
import type { LoanStaffConfig } from "../loan-staff/config.js";

const databaseConfig = loadTestConfig();
const ownerId = principalId(randomUUID()),
  tenant = workspaceId(randomUUID());
const config: LoanStaffConfig = {
  applicationOrigin: "https://app.example.com",
  issuer: `https://identity.example.com/${randomUUID()}`,
  authorizationEndpoint: "https://identity.example.com/authorize",
  tokenEndpoint: "https://identity.example.com/token",
  jwksUrl: "https://identity.example.com/keys",
  clientId: "client",
  clientSecret: "test-only",
  bootstrapOwnerEmail: `owner-${randomUUID()}@example.com`,
  secureCookies: true,
  sessionSeconds: 28800,
};
const admin = new pg.Client({
  connectionString: databaseConfig.database.migrationUrl!,
});
let connection: PostgresConnection,
  uow: PostgresTenantUnitOfWork,
  service: PostgresLoanStaffService,
  resolver: ResolveActor;
let owner: ActorContext;
const allocatedPrincipals: string[] = [ownerId];
async function actor(id: string) {
  return resolver.execute({
    workspaceId: tenant,
    principalId: principalId(id),
    principalType: "HUMAN",
    authenticationMethod: "OIDC",
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  });
}
async function invite(role: "OWNER" | "MANAGER" | "ADVISOR" = "ADVISOR") {
  const email = `staff-${randomUUID()}@example.com`,
    subject = randomUUID(),
    token = randomUUID(),
    sessionToken = randomUUID();
  const invitation = await service.invite(
    owner,
    email,
    role,
    hashStaffToken(token),
  );
  await service.createSession(
    { subject, email, displayName: "Test staff" },
    hashStaffToken(token),
    hashStaffToken(sessionToken),
  );
  const session = await service.findSession(hashStaffToken(sessionToken));
  allocatedPrincipals.push(session!.user.principalId);
  return { email, subject, token, sessionToken, invitation, session: session! };
}
describe("PostgreSQL invite-only staff lifecycle", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Staff test')",
      [tenant, `staff-${tenant}`],
    );
    await admin.query("INSERT INTO loan.workspaces(workspace_id) VALUES($1)", [
      tenant,
    ]);
    await admin.query(
      "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','staff-bootstrap',$1::text,'Original operator')",
      [ownerId],
    );
    await admin.query(
      "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OPERATOR',ARRAY['loan:read','loan:write'])",
      [tenant, ownerId],
    );
    connection = new PostgresConnection({
      url: databaseConfig.database.url,
      poolMin: 0,
      poolMax: 4,
      applicationName: "staff-integration",
      statementTimeoutMs: 10000,
      lockTimeoutMs: 5000,
    });
    uow = new PostgresTenantUnitOfWork(connection);
    resolver = new ResolveActor(uow, new PostgresMembershipRepository());
    service = new PostgresLoanStaffService(uow, config, {
      workspaceId: tenant,
      principalId: ownerId,
    });
  });
  afterAll(async () => {
    await connection?.destroy();
    await admin.query("DELETE FROM platform.workspaces WHERE workspace_id=$1", [
      tenant,
    ]);
    await admin.query(
      "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
      [allocatedPrincipals],
    );
    await admin.end();
  });
  it("rejects arbitrary signups and mismatched bootstrap email", async () => {
    await expect(
      service.createSession(
        {
          subject: "attacker",
          email: "attacker@example.com",
          displayName: "Attacker",
        },
        null,
        hashStaffToken("bad"),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("binds only the verified configured owner and promotes the prior operator exactly once", async () => {
    await service.createSession(
      {
        subject: "bootstrap-owner",
        email: config.bootstrapOwnerEmail,
        displayName: "Owner",
      },
      null,
      hashStaffToken("owner-session"),
    );
    const session = await service.findSession(hashStaffToken("owner-session"));
    expect(session?.user).toMatchObject({
      principalId: ownerId,
      role: "OWNER",
    });
    owner = await actor(ownerId);
    await expect(
      service.createSession(
        {
          subject: "other-subject",
          email: config.bootstrapOwnerEmail,
          displayName: "Imposter",
        },
        null,
        hashStaffToken("imposter"),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("updates only the owner's preferred workspace name and preserves it across later OIDC logins", async () => {
    const updated = await service.updateProfile(owner, "  Akash Rana  ");
    expect(updated).toMatchObject({
      principalId: ownerId,
      displayName: "Akash Rana",
      email: config.bootstrapOwnerEmail,
      role: "OWNER",
      status: "ACTIVE",
    });
    expect(
      (await service.findSession(hashStaffToken("owner-session")))?.user
        .displayName,
    ).toBe("Akash Rana");
    await service.createSession(
      {
        subject: "bootstrap-owner",
        email: config.bootstrapOwnerEmail,
        displayName: config.bootstrapOwnerEmail,
      },
      null,
      hashStaffToken("after-profile-login"),
    );
    expect(
      (await service.findSession(hashStaffToken("after-profile-login")))?.user
        .displayName,
    ).toBe("Akash Rana");
    const identity = await admin.query<{ display_name: string }>(
      "SELECT display_name FROM iam.principals WHERE principal_id=$1",
      [ownerId],
    );
    expect(identity.rows[0]!.display_name).toBe("Original operator");
    expect(
      (await service.audit(owner)).filter(
        (event) => event.action === "PROFILE_UPDATED",
      ),
    ).toMatchObject([
      { actorPrincipalId: ownerId, targetPrincipalId: ownerId, details: {} },
    ]);
  });
  it("lets managers and advisors rename only their own workspace profile", async () => {
    for (const role of ["MANAGER", "ADVISOR"] as const) {
      const member = await invite(role),
        memberActor = await actor(member.session.user.principalId);
      const otherWorkspace = workspaceId(randomUUID());
      await admin.query(
        "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Other staff workspace')",
        [otherWorkspace, `profile-${otherWorkspace}`],
      );
      try {
        await admin.query(
          "INSERT INTO loan.staff_bindings(workspace_id,principal_id,issuer,subject,email,display_name) VALUES($1,$2,$3,$4,$5,'Other workspace name')",
          [
            otherWorkspace,
            member.session.user.principalId,
            config.issuer,
            member.subject,
            member.email,
          ],
        );
        expect(
          await service.updateProfile(memberActor, `Preferred ${role}`),
        ).toMatchObject({
          principalId: member.session.user.principalId,
          displayName: `Preferred ${role}`,
          email: member.email,
          role,
          status: "ACTIVE",
        });
        const other = await admin.query<{ display_name: string }>(
          "SELECT display_name FROM loan.staff_bindings WHERE workspace_id=$1 AND principal_id=$2",
          [otherWorkspace, member.session.user.principalId],
        );
        expect(other.rows[0]!.display_name).toBe("Other workspace name");
        expect(
          (await service.findSession(hashStaffToken("owner-session")))?.user
            .displayName,
        ).toBe("Akash Rana");
      } finally {
        await admin.query(
          "DELETE FROM platform.workspaces WHERE workspace_id=$1",
          [otherWorkspace],
        );
      }
    }
  });
  it("rejects control characters, blank or oversized names and legacy/service actors", async () => {
    for (const name of [
      "  ",
      "a".repeat(161),
      "Name\nOther",
      "\u202eName",
      "Name\u200f",
      "Name\u0000",
      "Name\u2066Other",
    ]) {
      await expect(service.updateProfile(owner, name)).rejects.toMatchObject({
        code: "STAFF_PROFILE_INVALID",
      });
    }
    for (const untrusted of [
      { ...owner, authenticationMethod: "API_KEY" as const },
      { ...owner, principalType: "SERVICE" as const },
      { ...owner, grantedPermissions: ["loan:read"] },
    ])
      await expect(
        service.updateProfile(untrusted, "Changed"),
      ).rejects.toMatchObject({ code: "STAFF_FORBIDDEN" });
    expect(
      (await service.findSession(hashStaffToken("owner-session")))?.user
        .displayName,
    ).toBe("Akash Rana");
  });
  it("rejects an in-flight profile change after membership suspension", async () => {
    const member = await invite(),
      memberActor = await actor(member.session.user.principalId);
    await service.updateMember(owner, member.session.user.principalId, {
      status: "SUSPENDED",
    });
    await expect(
      service.updateProfile(memberActor, "Stale name"),
    ).rejects.toMatchObject({ code: "STAFF_FORBIDDEN" });
    const row = await admin.query<{ display_name: string }>(
      "SELECT display_name FROM loan.staff_bindings WHERE workspace_id=$1 AND principal_id=$2",
      [tenant, member.session.user.principalId],
    );
    expect(row.rows[0]!.display_name).toBe("Test staff");
  });
  it("atomically consumes browser-bound OIDC state and rejects replay", async () => {
    const attempt = {
      stateHash: hashStaffToken("state"),
      browserHash: hashStaffToken("browser"),
      nonceHash: hashStaffToken("nonce"),
      verifier: "a".repeat(43),
      invitationHash: null,
    };
    await service.saveLoginAttempt(attempt);
    expect(
      await service.consumeLoginAttempt(
        attempt.stateHash,
        hashStaffToken("other-browser"),
      ),
    ).toBeNull();
    expect(
      await service.consumeLoginAttempt(attempt.stateHash, attempt.browserHash),
    ).toEqual(attempt);
    expect(
      await service.consumeLoginAttempt(attempt.stateHash, attempt.browserHash),
    ).toBeNull();
  });
  it("requires matching verified email and invitation and rejects reuse for another subject", async () => {
    const email = `invite-${randomUUID()}@example.com`,
      token = hashStaffToken(randomUUID());
    await service.invite(owner, email, "ADVISOR", token);
    await expect(
      service.createSession(
        {
          subject: randomUUID(),
          email: "wrong@example.com",
          displayName: "Wrong",
        },
        token,
        hashStaffToken(randomUUID()),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    const sessionHash = hashStaffToken(randomUUID());
    await service.createSession(
      { subject: randomUUID(), email, displayName: "Advisor" },
      token,
      sessionHash,
    );
    const session = await service.findSession(sessionHash);
    allocatedPrincipals.push(session!.user.principalId);
    expect(session?.user.role).toBe("ADVISOR");
    await expect(
      service.createSession(
        { subject: randomUUID(), email, displayName: "Other" },
        token,
        hashStaffToken(randomUUID()),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("prevents advisors and managers from inviting or changing team members", async () => {
    for (const role of ["ADVISOR", "MANAGER"] as const) {
      const member = await invite(role);
      const memberActor = await actor(member.session.user.principalId);
      expect(() =>
        service.invite(
          memberActor,
          "other@example.com",
          "OWNER",
          hashStaffToken("x"),
        ),
      ).toThrow();
      await expect(
        service.updateMember(memberActor, ownerId, { status: "SUSPENDED" }),
      ).rejects.toMatchObject({ code: "STAFF_FORBIDDEN" });
    }
  });
  it("revokes every session on suspension and disallows later login", async () => {
    const member = await invite();
    await service.updateMember(owner, member.session.user.principalId, {
      status: "SUSPENDED",
    });
    expect(
      await service.findSession(hashStaffToken(member.sessionToken)),
    ).toBeNull();
    await expect(
      service.createSession(
        { subject: member.subject, email: member.email, displayName: "Staff" },
        null,
        hashStaffToken(randomUUID()),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("revokes sessions on role change and immediately resolves updated permissions", async () => {
    const member = await invite();
    await service.updateMember(owner, member.session.user.principalId, {
      role: "MANAGER",
    });
    expect(
      await service.findSession(hashStaffToken(member.sessionToken)),
    ).toBeNull();
    const current = await actor(member.session.user.principalId);
    expect(current.grantedPermissions).toContain("staff:manager");
    expect(current.grantedPermissions).not.toContain("staff:advisor");
  });
  it("rejects expired and explicitly revoked invitations", async () => {
    for (const expired of [true, false]) {
      const email = `invalid-${randomUUID()}@example.com`,
        token = hashStaffToken(randomUUID());
      const invitation = await service.invite(owner, email, "ADVISOR", token);
      if (expired)
        await admin.query(
          "UPDATE loan.staff_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND id=$2",
          [tenant, invitation.id],
        );
      else await service.revokeInvitation(owner, invitation.id);
      await expect(
        service.createSession(
          { subject: randomUUID(), email, displayName: "Staff" },
          token,
          hashStaffToken(randomUUID()),
        ),
      ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    }
  });
  it("protects the last active owner from suspension and demotion", async () => {
    await expect(
      service.updateMember(owner, ownerId, { status: "SUSPENDED" }),
    ).rejects.toMatchObject({ code: "STAFF_CONFLICT" });
    await expect(
      service.updateMember(owner, ownerId, { role: "ADVISOR" }),
    ).rejects.toMatchObject({ code: "STAFF_CONFLICT" });
    expect(
      await service.findSession(hashStaffToken("owner-session")),
    ).not.toBeNull();
  });
  it("rejects a stale owner actor after another owner demotes them", async () => {
    const other = await invite("OWNER");
    const otherActor = await actor(other.session.user.principalId);
    await service.updateMember(otherActor, ownerId, { role: "MANAGER" });
    await expect(
      service.invite(
        owner,
        "stale@example.com",
        "OWNER",
        hashStaffToken("stale"),
      ),
    ).rejects.toMatchObject({ code: "STAFF_FORBIDDEN" });
    await expect(service.audit(owner)).rejects.toMatchObject({
      code: "STAFF_FORBIDDEN",
    });
    await service.updateMember(otherActor, ownerId, { role: "OWNER" });
    owner = await actor(ownerId);
  });
  it("serializes concurrent invitation acceptance to one identity", async () => {
    const email = `race-${randomUUID()}@example.com`,
      token = hashStaffToken(randomUUID());
    await service.invite(owner, email, "ADVISOR", token);
    const hashes = [hashStaffToken(randomUUID()), hashStaffToken(randomUUID())];
    const attempts = await Promise.allSettled(
      hashes.map((sessionHash) =>
        service.createSession(
          { subject: randomUUID(), email, displayName: "Racing staff" },
          token,
          sessionHash,
        ),
      ),
    );
    expect(
      attempts.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    for (const hash of hashes) {
      const session = await service.findSession(hash);
      if (session) allocatedPrincipals.push(session.user.principalId);
    }
  });
  it("keeps one active owner when two owners concurrently demote themselves", async () => {
    // Previous test created a second owner; reduce to the configured owner first.
    for (const member of await service.members(owner))
      if (member.role === "OWNER" && member.principalId !== ownerId)
        await service.updateMember(owner, member.principalId, {
          role: "MANAGER",
        });
    const other = await invite("OWNER"),
      otherActor = await actor(other.session.user.principalId);
    const results = await Promise.allSettled([
      service.updateMember(owner, ownerId, { role: "MANAGER" }),
      service.updateMember(otherActor, other.session.user.principalId, {
        role: "MANAGER",
      }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const activeOwners = (
      await admin.query<{ principal_id: string }>(
        "SELECT principal_id FROM iam.workspace_memberships WHERE workspace_id=$1 AND role='OWNER' AND status='ACTIVE'",
        [tenant],
      )
    ).rows;
    expect(activeOwners).toHaveLength(1);
    const remaining = await actor(activeOwners[0]!.principal_id);
    if (remaining.principalId !== ownerId)
      await service.updateMember(remaining, ownerId, { role: "OWNER" });
    owner = await actor(ownerId);
  });
  it("lets an admitted advisor read finish before suspension commits without a lock cycle", async () => {
    const member = await invite(),
      memberActor = await actor(member.session.user.principalId);
    const started = deferred(),
      continueRead = deferred();
    const reading = uow.withActor(memberActor, async (scope) => {
      await sql`SELECT loan.assert_current_actor(${memberActor.permissionsVersion},'HUMAN',ARRAY['loan:read']::text[])`.execute(
        tenantDatabase(scope),
      );
      started.resolve();
      await continueRead.promise;
      // Existing providers may acquire this after the IAM fence. Staff role
      // changes must not hold it while waiting for this reader's membership.
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${tenant}::uuid FOR SHARE`.execute(
        tenantDatabase(scope),
      );
    });
    await started.promise;
    let suspended = false;
    const suspension = service
      .updateMember(owner, member.session.user.principalId, {
        status: "SUSPENDED",
      })
      .then(() => {
        suspended = true;
      });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(suspended).toBe(false);
    } finally {
      continueRead.resolve();
    }
    await reading;
    await suspension;
    expect(
      await service.findSession(hashStaffToken(member.sessionToken)),
    ).toBeNull();
  });
  it("records team/login actions without session or invitation credentials", async () => {
    const events = await service.audit(owner);
    expect(events.some((event) => event.action === "STAFF_INVITED")).toBe(true);
    expect(events.some((event) => event.action === "STAFF_UPDATED")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("owner-session");
  });
  it("stores only token hashes and revokes logout sessions", async () => {
    const member = await invite();
    await service.revokeSession(hashStaffToken(member.sessionToken));
    expect(
      await service.findSession(hashStaffToken(member.sessionToken)),
    ).toBeNull();
    const rows = await admin.query<{ token_hash: string }>(
      "SELECT token_hash FROM loan.staff_sessions WHERE workspace_id=$1",
      [tenant],
    );
    expect(
      rows.rows.every((row) => /^[a-f0-9]{64}$/.test(row.token_hash)),
    ).toBe(true);
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
