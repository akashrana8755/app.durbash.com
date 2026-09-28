import { generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { StaffOidcClient, hashStaffToken } from "./oidc.js";
import type { LoanStaffConfig } from "./config.js";
const config: LoanStaffConfig = {
  applicationOrigin: "https://app.example.com",
  issuer: "https://identity.example.com",
  authorizationEndpoint: "https://identity.example.com/authorize",
  tokenEndpoint: "https://identity.example.com/token",
  jwksUrl: "https://identity.example.com/keys",
  clientId: "client",
  clientSecret: "server-only",
  bootstrapOwnerEmail: "owner@example.com",
  secureCookies: true,
  sessionSeconds: 28800,
};
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  keys = await generateKeyPair("RS256");
});
async function signed(overrides: Record<string, unknown> = {}) {
  return new SignJWT({
    sub: "user1",
    email: "Owner@Example.com",
    email_verified: true,
    nonce: "nonce",
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(config.issuer)
    .setAudience(config.clientId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}
async function client(overrides: Record<string, unknown> = {}) {
  const jwt = await signed(overrides);
  return new StaffOidcClient(
    config,
    async () =>
      new Response(JSON.stringify({ id_token: jwt }), { status: 200 }),
    async () => keys.publicKey,
  );
}
describe("staff OIDC authorization code flow", () => {
  it("uses PKCE S256, nonce, state and only the configured callback", () => {
    const url = new URL(
      new StaffOidcClient(config).authorizationUrl(
        "state",
        "nonce",
        "verifier",
      ),
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state");
    expect(url.searchParams.get("nonce")).toBe("nonce");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://app.example.com/api/v1/loan-auth/callback",
    );
    expect(url.toString()).not.toContain("server-only");
  });
  it("verifies a signed ID token and normalizes the verified email", async () =>
    expect(
      await (
        await client()
      ).exchange("code", "verifier", hashStaffToken("nonce")),
    ).toEqual({
      subject: "user1",
      email: "owner@example.com",
      displayName: "Owner@Example.com",
    }));
  it.each([
    { nonce: "wrong" },
    { email_verified: false },
    { email_verified: "true" },
    { email: "bad" },
    { azp: "other-client" },
    { sub: "" },
  ])("rejects untrusted claims %j", async (overrides) =>
    expect(
      (await client(overrides)).exchange(
        "code",
        "verifier",
        hashStaffToken("nonce"),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" }),
  );
  it("enforces explicitly configured MFA assurance claim", async () => {
    const jwt = await signed({ acr: "password-only" });
    const oidc = new StaffOidcClient(
      { ...config, requiredAcr: "mfa" },
      async () => new Response(JSON.stringify({ id_token: jwt })),
      async () => keys.publicKey,
    );
    await expect(
      oidc.exchange("code", "v", hashStaffToken("nonce")),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("rejects oversized provider responses before token parsing", async () => {
    const oidc = new StaffOidcClient(
      config,
      async () => new Response("a".repeat(65537)),
      async () => keys.publicKey,
    );
    await expect(
      oidc.exchange("code", "v", hashStaffToken("nonce")),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("does not accept unsigned tokens", async () => {
    const oidc = new StaffOidcClient(
      config,
      async () =>
        new Response(JSON.stringify({ id_token: "eyJhbGciOiJub25lIn0.e30." })),
      async () => keys.publicKey,
    );
    await expect(
      oidc.exchange("code", "v", hashStaffToken("nonce")),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("sends the PKCE verifier only to the fixed endpoint without following redirects", async () => {
    const jwt = await signed();
    let observed: RequestInit | undefined;
    const oidc = new StaffOidcClient(
      config,
      async (url, init) => {
        expect(url).toBe(config.tokenEndpoint);
        observed = init;
        return new Response(JSON.stringify({ id_token: jwt }));
      },
      async () => keys.publicKey,
    );
    await oidc.exchange("code", "private-verifier", hashStaffToken("nonce"));
    expect(observed?.redirect).toBe("error");
    expect(
      observed?.body instanceof URLSearchParams ? observed.body.toString() : "",
    ).toContain("code_verifier=private-verifier");
  });
});
