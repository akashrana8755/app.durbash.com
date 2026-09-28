import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principalId, workspaceId } from "@durbash/shared";
import { createLoanApplication } from "../loan-server/application.js";
import { loadTestConfig } from "../testing/test-environment.js";
import { hashStaffToken } from "../loan-staff/oidc.js";
const configuration = loadTestConfig(),
  tenant = workspaceId(randomUUID()),
  owner = principalId(randomUUID());
const admin = new pg.Client({
  connectionString: configuration.database.migrationUrl!,
});
const applicationOrigin = "http://127.0.0.1:5198",
  ids = [owner],
  cookies = new Map<string, string>();
const fallbackApiKey = "test-only-never-leak-fallback-9876",
  replacement = "test-only-never-leak-replacement-1234";
const models = {
  conversationModel: "gpt-4.1-mini-2025-04-14",
  documentModel: "gpt-4.1-mini-2025-04-14",
};
let app: Awaited<ReturnType<typeof createLoanApplication>>;
const headers = (role: string) => ({
  cookie: cookies.get(role)!,
  origin: applicationOrigin,
  "x-durbash-csrf": "1",
});
describe("AI provider settings through authenticated HTTP composition", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'AI provider HTTP')",
      [tenant, `ai-http-${tenant}`],
    );
    for (const role of ["OWNER", "MANAGER", "ADVISOR"]) {
      const id = role === "OWNER" ? owner : principalId(randomUUID());
      if (role !== "OWNER") ids.push(id);
      const token = randomBytes(32).toString("base64url");
      cookies.set(role, `durbash-staff-local=${token}`);
      await admin.query(
        "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','ai-http-test',$1::text,$2)",
        [id, `Test ${role}`],
      );
      await admin.query(
        "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,$3,loan.staff_permissions($4))",
        [tenant, id, role === "OWNER" ? "OWNER" : "OPERATOR", role],
      );
      await admin.query(
        "INSERT INTO loan.staff_bindings(workspace_id,principal_id,issuer,subject,email,display_name) VALUES($1,$2::uuid,'https://identity.example.test',$2::text,$3,$4)",
        [tenant, id, `${id}@example.test`, `Test ${role}`],
      );
      await admin.query(
        "INSERT INTO loan.staff_sessions(workspace_id,principal_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
        [tenant, id, hashStaffToken(token)],
      );
    }
    app = await createLoanApplication(
      {
        host: "127.0.0.1",
        port: 0,
        databaseUrl: configuration.database.url,
        workspaceId: tenant,
        principalId: owner,
        staffEnabled: true,
      },
      undefined,
      {
        staff: {
          applicationOrigin,
          issuer: "https://identity.example.test",
          authorizationEndpoint: "https://identity.example.test/authorize",
          tokenEndpoint: "https://identity.example.test/token",
          jwksUrl: "https://identity.example.test/keys",
          clientId: "test-client",
          clientSecret: "test-secret",
          bootstrapOwnerEmail: `${owner}@example.test`,
          secureCookies: false,
          sessionSeconds: 3600,
        },
        aiProvider: {
          encryptionKey: randomBytes(32),
          fallbackApiKey,
          fallbackConversationModel: models.conversationModel,
          fallbackDocumentModel: models.documentModel,
          allowLive: false,
        },
      },
    );
  });
  afterAll(async () => {
    await app?.close();
    await admin.query("DELETE FROM platform.workspaces WHERE workspace_id=$1", [
      tenant,
    ]);
    await admin.query(
      "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
      [ids],
    );
    await admin.end();
  });
  it("requires a real staff session and denies manager/advisor access to all endpoints", async () => {
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-ai-provider",
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.http.inject({
          method: "GET",
          url: "/api/v1/loan-ai-provider",
          headers: { authorization: `Bearer ${"a".repeat(43)}` },
        })
      ).statusCode,
    ).toBe(401);
    for (const role of ["MANAGER", "ADVISOR"]) {
      for (const method of ["GET", "PUT", "POST"] as const) {
        const response = await app.http.inject({
          method,
          url:
            method === "POST"
              ? "/api/v1/loan-ai-provider/test"
              : "/api/v1/loan-ai-provider",
          headers: headers(role),
          ...(method !== "GET"
            ? { payload: { revision: 0, ...models, apiKey: replacement } }
            : {}),
        });
        expect(response.statusCode).toBe(403);
        expect(response.body).not.toContain(replacement);
        expect(response.body).not.toContain(fallbackApiKey);
      }
    }
    const response = await app.http.inject({
      method: "GET",
      url: "/api/v1/loan-ai-provider",
      headers: headers("OWNER"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      revision: 0,
      keyLast4: "9876",
      source: "environment",
    });
    expect(response.body).not.toContain(fallbackApiKey);
  });
  it("protects saves with CSRF and never echoes keys on success, conflict or validation failure", async () => {
    for (const badHeaders of [
      { cookie: cookies.get("OWNER")! },
      { ...headers("OWNER"), origin: "https://untrusted.example" },
    ])
      expect(
        (
          await app.http.inject({
            method: "PUT",
            url: "/api/v1/loan-ai-provider",
            headers: badHeaders,
            payload: { revision: 0, ...models, apiKey: replacement },
          })
        ).statusCode,
      ).toBe(403);
    const saved = await app.http.inject({
      method: "PUT",
      url: "/api/v1/loan-ai-provider",
      headers: headers("OWNER"),
      payload: { revision: 0, ...models, apiKey: replacement },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      revision: 1,
      keyLast4: "1234",
      source: "workspace",
    });
    expect(saved.body).not.toContain(replacement);
    const stale = await app.http.inject({
      method: "PUT",
      url: "/api/v1/loan-ai-provider",
      headers: headers("OWNER"),
      payload: { revision: 0, ...models, apiKey: replacement },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).not.toContain(replacement);
    const invalid = await app.http.inject({
      method: "PUT",
      url: "/api/v1/loan-ai-provider",
      headers: headers("OWNER"),
      payload: { revision: 1, ...models, apiKey: "private-short" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain("private-short");
  });
  it("applies CSRF to connection tests and respects the explicit live processing switch", async () => {
    expect(
      (
        await app.http.inject({
          method: "POST",
          url: "/api/v1/loan-ai-provider/test",
          headers: { cookie: cookies.get("OWNER")! },
          payload: { revision: 1, ...models },
        })
      ).statusCode,
    ).toBe(403);
    const response = await app.http.inject({
      method: "POST",
      url: "/api/v1/loan-ai-provider/test",
      headers: headers("OWNER"),
      payload: { revision: 1, ...models },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: "LIVE_DISABLED" } });
    expect(response.body).not.toContain(replacement);
  });
});
