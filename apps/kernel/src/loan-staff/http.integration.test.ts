import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principalId, workspaceId } from "@durbash/shared";
import { createLoanApplication } from "../loan-server/application.js";
import { loadTestConfig } from "../testing/test-environment.js";

const configuration = loadTestConfig();
const workspace = workspaceId(randomUUID()),
  owner = principalId(randomUUID());
const applicationOrigin = "http://127.0.0.1:5199";
const ownerEmail = `${owner}@staff.example.test`;
const admin = new pg.Client({
  connectionString: configuration.database.migrationUrl!,
});
let provider: Server;
let app: Awaited<ReturnType<typeof createLoanApplication>>;
let issuer: string;
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
const codes = new Map<
  string,
  { email: string; nonce: string; challenge: string }
>();
const principalIds = new Set<string>([owner]);
function cookies(headers: Record<string, unknown>): string {
  const values = headers["set-cookie"];
  return (Array.isArray(values) ? values : values ? [values] : [])
    .map((value) => String(value).split(";")[0])
    .join("; ");
}
const mutationHeaders = (cookie: string) => ({
  cookie,
  origin: applicationOrigin,
  "x-durbash-csrf": "1",
});

describe("staff sign-in through the actual loan HTTP runtime", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Staff HTTP test')",
      [workspace, `staff-http-${workspace}`],
    );
    await admin.query(
      "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','staff-http-test',$1::text,'Initial operator')",
      [owner],
    );
    await admin.query(
      "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OPERATOR',ARRAY['loan:read','loan:write'])",
      [workspace, owner],
    );
    const keys = await generateKeyPair("RS256", { extractable: true });
    signingKey = keys.privateKey;
    const jwk = {
      ...(await exportJWK(keys.publicKey)),
      kid: "staff-http-key",
      alg: "RS256",
      use: "sig",
    };
    provider = createServer((request, response) => {
      void (async () => {
        response.setHeader("content-type", "application/json");
        if (request.url === "/jwks") {
          response.end(JSON.stringify({ keys: [jwk] }));
          return;
        }
        if (request.url !== "/token" || request.method !== "POST") {
          response.writeHead(404);
          response.end("{}");
          return;
        }
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const input = new URLSearchParams(body),
          record = codes.get(input.get("code") ?? "");
        codes.delete(input.get("code") ?? "");
        if (
          !record ||
          input.get("client_id") !== "staff-http-client" ||
          input.get("client_secret") !== "test-secret" ||
          input.get("redirect_uri") !==
            `${applicationOrigin}/api/v1/loan-auth/callback` ||
          createHash("sha256")
            .update(input.get("code_verifier") ?? "")
            .digest("base64url") !== record.challenge
        ) {
          response.writeHead(400);
          response.end("{}");
          return;
        }
        const idToken = await new SignJWT({
          email: record.email,
          email_verified: true,
          name: record.email.split("@")[0],
          nonce: record.nonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "staff-http-key" })
          .setIssuer(issuer)
          .setAudience("staff-http-client")
          .setSubject(record.email)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(signingKey);
        response.end(
          JSON.stringify({
            id_token: idToken,
            access_token: "unused-test-access-token",
            token_type: "Bearer",
          }),
        );
      })().catch(() => {
        response.writeHead(500);
        response.end("{}");
      });
    });
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    app = await createLoanApplication(
      {
        host: "127.0.0.1",
        port: 0,
        databaseUrl: configuration.database.url,
        workspaceId: workspace,
        principalId: owner,
        staffEnabled: true,
      },
      undefined,
      {
        staff: {
          applicationOrigin,
          issuer,
          authorizationEndpoint: `${issuer}/authorize`,
          tokenEndpoint: `${issuer}/token`,
          jwksUrl: `${issuer}/jwks`,
          clientId: "staff-http-client",
          clientSecret: "test-secret",
          bootstrapOwnerEmail: ownerEmail,
          secureCookies: false,
          sessionSeconds: 3600,
        },
      },
    );
  });
  afterAll(async () => {
    await app?.close();
    if (provider)
      await new Promise<void>((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
    await admin.query("DELETE FROM platform.workspaces WHERE workspace_id=$1", [
      workspace,
    ]);
    await admin.query(
      "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
      [[...principalIds]],
    );
    await admin.end();
  });
  async function login(
    email: string,
    invitationToken?: string,
  ): Promise<string> {
    const start = await app.http.inject({
      method: "POST",
      url: "/api/v1/loan-auth/login",
      headers: mutationHeaders(""),
      payload: invitationToken ? { invitationToken } : {},
    });
    expect(start.statusCode).toBe(200);
    const url = new URL(
      start.json<{ authorizationUrl: string }>().authorizationUrl,
    );
    const code = randomUUID();
    codes.set(code, {
      email,
      nonce: url.searchParams.get("nonce")!,
      challenge: url.searchParams.get("code_challenge")!,
    });
    const result = await app.http.inject({
      method: "GET",
      url: `/api/v1/loan-auth/callback?${new URLSearchParams({ code, state: url.searchParams.get("state")!, session_state: "provider-extension" }).toString()}`,
      headers: { cookie: cookies(start.headers) },
    });
    expect(result.statusCode).toBe(302);
    if (result.headers.location !== `${applicationOrigin}/`) return "";
    const cookie = cookies(result.headers);
    const session = await app.http.inject({
      method: "GET",
      url: "/api/v1/loan-auth/session",
      headers: { cookie },
    });
    expect(session.statusCode).toBe(200);
    principalIds.add(
      session.json<{ user: { principalId: string } }>().user.principalId,
    );
    return cookie;
  }
  it("keeps public sign-in available while rejecting shared keys and browser CSRF", async () => {
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-auth/config",
        })
      ).json(),
    ).toEqual({ enabled: true });
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers: { authorization: `Bearer ${"a".repeat(43)}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.http.inject({
          method: "POST",
          url: "/api/v1/loan-auth/login",
          headers: { origin: "https://other.example", "x-durbash-csrf": "1" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(await login(`outsider-${owner}@staff.example.test`)).toBe("");
  });
  it("bootstraps the owner, accepts email-bound invites, enforces roles and revokes sessions", async () => {
    const ownerCookie = await login(ownerEmail);
    expect(ownerCookie).toContain("durbash-staff-local=");
    const ownerSession = await app.http.inject({
      method: "GET",
      url: "/api/v1/loan-auth/session",
      headers: { cookie: ownerCookie },
    });
    expect(ownerSession.json()).toMatchObject({
      user: { principalId: owner, role: "OWNER" },
    });
    expect(
      (
        await app.http.inject({
          method: "PATCH",
          url: "/api/v1/loan-auth/profile",
          headers: { cookie: ownerCookie },
          payload: { displayName: "Blocked" },
        })
      ).statusCode,
    ).toBe(403);
    for (const payload of [
      { displayName: "Escalation", role: "ADVISOR" },
      { displayName: "Escalation", email: "different@example.test" },
      { displayName: "Escalation", principalId: randomUUID() },
      { displayName: "Escalation", status: "SUSPENDED" },
      { displayName: "Invalid\u202eName" },
    ])
      expect(
        (
          await app.http.inject({
            method: "PATCH",
            url: "/api/v1/loan-auth/profile",
            headers: mutationHeaders(ownerCookie),
            payload,
          })
        ).statusCode,
      ).toBe(400);
    const profile = await app.http.inject({
      method: "PATCH",
      url: "/api/v1/loan-auth/profile",
      headers: mutationHeaders(ownerCookie),
      payload: { displayName: "  Preferred Owner  " },
    });
    expect(profile.statusCode).toBe(200);
    expect(profile.headers["cache-control"]).toBe("no-store");
    expect(profile.json()).toMatchObject({
      user: {
        principalId: owner,
        displayName: "Preferred Owner",
        email: ownerEmail,
        role: "OWNER",
        status: "ACTIVE",
      },
    });
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-auth/session",
          headers: { cookie: ownerCookie },
        })
      ).json(),
    ).toMatchObject({ user: { displayName: "Preferred Owner" } });
    const nextOwnerCookie = await login(ownerEmail);
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-auth/session",
          headers: { cookie: nextOwnerCookie },
        })
      ).json(),
    ).toMatchObject({ user: { displayName: "Preferred Owner" } });
    const managerEmail = `manager-${owner}@staff.example.test`;
    const managerInvitation = await app.http.inject({
      method: "POST",
      url: "/api/v1/loan-team/invitations",
      headers: mutationHeaders(ownerCookie),
      payload: { email: managerEmail, role: "MANAGER" },
    });
    expect(managerInvitation.statusCode).toBe(200);
    const managerToken = new URL(
      managerInvitation.json<{ invitationUrl: string }>().invitationUrl,
    ).hash.slice("#invite=".length);
    const managerCookie = await login(managerEmail, managerToken);
    const managerProfile = await app.http.inject({
      method: "PATCH",
      url: "/api/v1/loan-auth/profile",
      headers: mutationHeaders(managerCookie),
      payload: { displayName: "Preferred Manager" },
    });
    expect(managerProfile.statusCode).toBe(200);
    expect(managerProfile.json()).toMatchObject({
      user: {
        displayName: "Preferred Manager",
        role: "MANAGER",
        email: managerEmail,
      },
    });
    const invitation = await app.http.inject({
      method: "POST",
      url: "/api/v1/loan-team/invitations",
      headers: mutationHeaders(ownerCookie),
      payload: {
        email: `advisor-${owner}@staff.example.test`,
        role: "ADVISOR",
      },
    });
    expect(invitation.statusCode).toBe(200);
    const invitationToken = new URL(
      invitation.json<{ invitationUrl: string }>().invitationUrl,
    ).hash.slice("#invite=".length);
    expect(
      await login(`wrong-${owner}@staff.example.test`, invitationToken),
    ).toBe("");
    const advisorCookie = await login(
      `advisor-${owner}@staff.example.test`,
      invitationToken,
    );
    const advisorProfile = await app.http.inject({
      method: "PATCH",
      url: "/api/v1/loan-auth/profile",
      headers: mutationHeaders(advisorCookie),
      payload: { displayName: "Preferred Advisor" },
    });
    expect(advisorProfile.statusCode).toBe(200);
    expect(advisorProfile.json()).toMatchObject({
      user: {
        displayName: "Preferred Advisor",
        role: "ADVISOR",
        email: `advisor-${owner}@staff.example.test`,
      },
    });
    const advisorSession = await app.http.inject({
      method: "GET",
      url: "/api/v1/loan-auth/session",
      headers: { cookie: advisorCookie },
    });
    const advisorId = advisorSession.json<{ user: { principalId: string } }>()
      .user.principalId;
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers: { cookie: advisorCookie },
        })
      ).statusCode,
    ).toBe(200);
    const advisorMetrics = await app.http.inject({
      method: "GET",
      url: "/api/v1/loan-messaging/metrics?period=7d&channel=whatsapp-cloud",
      headers: { cookie: advisorCookie },
    });
    expect(advisorMetrics.statusCode).toBe(200);
    expect(advisorMetrics.json()).toMatchObject({
      channel: "whatsapp-cloud",
      simulated: false,
      totals: { sent: 0, received: 0, leadsReached: 0, leadsReplied: 0 },
    });
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-team/members",
          headers: { cookie: advisorCookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.http.inject({
          method: "POST",
          url: "/api/v1/loan-team/invitations",
          headers: mutationHeaders(advisorCookie),
          payload: { email: "escalation@example.test", role: "OWNER" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.http.inject({
          method: "POST",
          url: `/api/v1/loan-team/members/${advisorId}/revoke-sessions`,
          headers: {
            cookie: ownerCookie,
            origin: "https://other.example",
            "x-durbash-csrf": "1",
          },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.http.inject({
          method: "POST",
          url: `/api/v1/loan-team/members/${advisorId}/revoke-sessions`,
          headers: mutationHeaders(ownerCookie),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers: { cookie: advisorCookie },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-messaging/metrics",
          headers: { cookie: advisorCookie },
        })
      ).statusCode,
    ).toBe(401);
    const nextAdvisorCookie = await login(
      `advisor-${owner}@staff.example.test`,
    );
    expect(
      (
        await app.http.inject({
          method: "PATCH",
          url: `/api/v1/loan-team/members/${advisorId}`,
          headers: mutationHeaders(ownerCookie),
          payload: { status: "SUSPENDED" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-workspace",
          headers: { cookie: nextAdvisorCookie },
        })
      ).statusCode,
    ).toBe(401);
    expect(await login(`advisor-${owner}@staff.example.test`)).toBe("");
    expect(
      (
        await app.http.inject({
          method: "PATCH",
          url: `/api/v1/loan-team/members/${owner}`,
          headers: mutationHeaders(ownerCookie),
          payload: { role: "ADVISOR" },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.http.inject({
          method: "POST",
          url: "/api/v1/loan-auth/logout",
          headers: mutationHeaders(ownerCookie),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-auth/session",
          headers: { cookie: ownerCookie },
        })
      ).statusCode,
    ).toBe(401);
  });
});
