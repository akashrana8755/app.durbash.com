import { describe, expect, it, vi } from "vitest";

import type { FederatedIdentityRepository } from "@durbash/iam";

import type { DevJwtAuthConfig, OidcAuthConfig } from "../config/index.js";
import { createIdentityAuthenticator } from "./create-identity-authenticator.js";
import { DevJwtAuthenticator } from "./dev-jwt-authenticator.js";
import { OidcJwtAuthenticator } from "./oidc-jwt-authenticator.js";

const identities: FederatedIdentityRepository = {
  findActive: vi.fn().mockResolvedValue(null),
};

describe("createIdentityAuthenticator", () => {
  it("selects the configured credential boundary without fallback", () => {
    const development: DevJwtAuthConfig = {
      mode: "dev_jwt",
      issuer: "test",
      audience: "test",
      secret: "a-test-secret-that-is-at-least-32-bytes",
      ttlSeconds: 3600,
    };
    const oidc: OidcAuthConfig = {
      mode: "oidc",
      issuer: "https://identity.example.test",
      audience: "durbash-api",
      jwksUrl: "https://identity.example.test/jwks.json",
      allowedAlgorithms: ["RS256"],
      requiredTokenType: "at+jwt",
      clockToleranceSeconds: 5,
      maxTokenLifetimeSeconds: 3600,
      jwksTimeoutMs: 5000,
      jwksCooldownMs: 30_000,
      jwksCacheMaxAgeMs: 600_000,
    };

    expect(createIdentityAuthenticator(development, identities)).toBeInstanceOf(
      DevJwtAuthenticator,
    );
    expect(createIdentityAuthenticator(oidc, identities)).toBeInstanceOf(
      OidcJwtAuthenticator,
    );
  });
});
