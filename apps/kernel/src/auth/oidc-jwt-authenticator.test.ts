import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTVerifyGetKey,
} from "jose";
import { describe, expect, it, vi } from "vitest";

import type { FederatedIdentityRepository } from "@durbash/iam";
import { principalId, requestId, traceId } from "@durbash/shared";

import type { OidcAuthConfig } from "../config/index.js";
import { OIDC_JWKS_DEPENDENCY_ERROR_CODE } from "./bounded-jwks-fetch.js";
import { OidcJwtAuthenticator } from "./oidc-jwt-authenticator.js";

const auth: OidcAuthConfig = {
  mode: "oidc",
  issuer: "https://identity.example.test/tenant",
  audience: "durbash-api",
  jwksUrl: "https://identity.example.test/tenant/jwks.json",
  allowedAlgorithms: ["RS256"],
  requiredTokenType: "at+jwt",
  clockToleranceSeconds: 5,
  maxTokenLifetimeSeconds: 3600,
  jwksTimeoutMs: 5000,
  jwksCooldownMs: 30_000,
  jwksCacheMaxAgeMs: 600_000,
};

const now = new Date("2026-09-02T12:00:00.000Z");
const nowSeconds = Math.floor(now.getTime() / 1000);
const request = requestId("00000000-0000-7000-8000-000000000901");
const trace = traceId("00000000-0000-7000-8000-000000000902");
const workspace = "00000000-0000-7000-8000-000000000001";
const internalPrincipal = principalId("00000000-0000-7000-8000-000000000101");

const { privateKey, publicKey } = await generateKeyPair("RS256");
const publicJwk = await exportJWK(publicKey);
const localKeys = createLocalJWKSet({
  keys: [{ ...publicJwk, alg: "RS256", kid: "phase7-key", use: "sig" }],
});

async function token(
  input: {
    readonly audience?: string;
    readonly expiresAt?: number;
    readonly includeExpiry?: boolean;
    readonly issuedAt?: number;
    readonly issuer?: string;
    readonly jku?: string;
    readonly kid?: string | null;
    readonly subject?: string;
    readonly tokenType?: string;
    readonly workspaceId?: string;
    readonly x5u?: string;
  } = {},
): Promise<string> {
  let builder = new SignJWT({
    workspace_id: input.workspaceId ?? workspace,
    principal_id: "00000000-0000-7000-8000-000000000999",
    principal_type: "SERVICE",
    roles: ["owner"],
    permissions: ["*"],
  })
    .setProtectedHeader({
      alg: "RS256",
      typ: input.tokenType ?? auth.requiredTokenType,
      ...(input.kid === null ? {} : { kid: input.kid ?? "phase7-key" }),
      ...(input.jku === undefined ? {} : { jku: input.jku }),
      ...(input.x5u === undefined ? {} : { x5u: input.x5u }),
    })
    .setIssuer(input.issuer ?? auth.issuer)
    .setAudience(input.audience ?? auth.audience)
    .setSubject(input.subject ?? "federated-user-123")
    .setIssuedAt(input.issuedAt ?? nowSeconds);
  if (input.includeExpiry !== false) {
    builder = builder.setExpirationTime(input.expiresAt ?? nowSeconds + 600);
  }
  return builder.sign(privateKey);
}

function repository(
  result: Awaited<ReturnType<FederatedIdentityRepository["findActive"]>> = {
    principalId: internalPrincipal,
    principalType: "HUMAN",
  },
): FederatedIdentityRepository {
  return { findActive: vi.fn().mockResolvedValue(result) };
}

function authenticator(
  identities: FederatedIdentityRepository = repository(),
  keyResolver: JWTVerifyGetKey = localKeys,
): OidcJwtAuthenticator {
  return new OidcJwtAuthenticator(auth, identities, {
    keyResolver,
    currentDate: () => now,
  });
}

describe("OidcJwtAuthenticator", () => {
  it("maps exact issuer and subject inside the signed workspace", async () => {
    const findActive = vi.fn().mockResolvedValue({
      principalId: internalPrincipal,
      principalType: "HUMAN" as const,
    });
    const identities: FederatedIdentityRepository = { findActive };
    const identity = await authenticator(identities).authenticate(
      `Bearer ${await token()}`,
      request,
      trace,
    );

    expect(findActive).toHaveBeenCalledWith({
      workspaceId: workspace,
      issuer: auth.issuer,
      subject: "federated-user-123",
    });
    expect(identity).toEqual({
      requestId: request,
      traceId: trace,
      workspaceId: workspace,
      principalId: internalPrincipal,
      principalType: "HUMAN",
      authenticationMethod: "OIDC",
    });
  });

  it("ignores token-supplied principal, type, role, and permission authority", async () => {
    const identity = await authenticator().authenticate(
      `Bearer ${await token()}`,
      request,
      trace,
    );

    expect(identity.principalId).toBe(internalPrincipal);
    expect(identity.principalType).toBe("HUMAN");
    expect(identity).not.toHaveProperty("roles");
    expect(identity).not.toHaveProperty("permissions");
  });

  it("requires the fixed issuer, audience, token type, key id, and expiry", async () => {
    const verify = authenticator();
    const invalidTokens = [
      token({ audience: "another-api" }),
      token({ issuer: "https://identity.example.test/other" }),
      token({ tokenType: "JWT" }),
      token({ kid: null }),
      token({ kid: "unknown-key" }),
      token({ jku: "https://attacker.example/jwks.json" }),
      token({ x5u: "https://attacker.example/certificate.pem" }),
      token({ includeExpiry: false }),
    ];

    for (const invalidToken of invalidTokens) {
      await expect(
        verify.authenticate(`Bearer ${await invalidToken}`, request, trace),
      ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    }
  });

  it("classifies attacker-controlled malformed tokens as invalid credentials", async () => {
    for (const malformed of ["not-a-jwt", "e30.invalid.invalid"]) {
      await expect(
        authenticator().authenticate(`Bearer ${malformed}`, request, trace),
      ).rejects.toMatchObject({
        code: "AUTHENTICATION_REQUIRED",
        category: "AUTHENTICATION",
        retryable: false,
      });
    }
  });

  it("rejects invalid workspace claims and overlong token lifetimes", async () => {
    const verify = authenticator();
    await expect(
      verify.authenticate(
        `Bearer ${await token({ workspaceId: "not-a-workspace" })}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    await expect(
      verify.authenticate(
        `Bearer ${await token({ expiresAt: nowSeconds + 3601 })}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });

  it("rejects an unbound or inactive federated subject generically", async () => {
    await expect(
      authenticator(repository(null)).authenticate(
        `Bearer ${await token()}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });

  it("separates JWKS and identity-store outages from invalid credentials", async () => {
    const jwksTimeout: JWTVerifyGetKey = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("timeout"), { code: "ERR_JWKS_TIMEOUT" }),
      );
    await expect(
      authenticator(repository(), jwksTimeout).authenticate(
        `Bearer ${await token()}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({
      code: "IDENTITY_PROVIDER_UNAVAILABLE",
      category: "DEPENDENCY",
      retryable: true,
    });

    const jwksBounds: JWTVerifyGetKey = vi.fn().mockRejectedValue(
      Object.assign(new Error("bounded provider response"), {
        code: OIDC_JWKS_DEPENDENCY_ERROR_CODE,
      }),
    );
    await expect(
      authenticator(repository(), jwksBounds).authenticate(
        `Bearer ${await token()}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({
      code: "IDENTITY_PROVIDER_UNAVAILABLE",
      category: "DEPENDENCY",
      retryable: true,
    });

    const unavailable: FederatedIdentityRepository = {
      findActive: vi.fn().mockRejectedValue(new Error("database unavailable")),
    };
    await expect(
      authenticator(unavailable).authenticate(
        `Bearer ${await token()}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({
      code: "IDENTITY_RESOLUTION_UNAVAILABLE",
      category: "DEPENDENCY",
      retryable: true,
    });
  });
});
