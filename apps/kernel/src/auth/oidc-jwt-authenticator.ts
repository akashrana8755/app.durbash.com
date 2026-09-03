import {
  createRemoteJWKSet,
  customFetch,
  decodeProtectedHeader,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

import type { FederatedIdentityRepository } from "@durbash/iam";
import {
  applicationFailure,
  workspaceId,
  type RequestId,
  type TraceId,
  type VerifiedIdentity,
} from "@durbash/shared";

import type { OidcAuthConfig } from "../config/index.js";
import {
  authenticationFailure,
  parseBearerToken,
} from "./bearer-credential.js";
import {
  createBoundedJwksFetch,
  OIDC_JWKS_DEPENDENCY_ERROR_CODE,
} from "./bounded-jwks-fetch.js";
import type { IdentityAuthenticator } from "./identity-authenticator.js";

interface OidcClaims extends JWTPayload {
  readonly workspace_id: unknown;
}

export interface OidcJwtAuthenticatorOptions {
  readonly keyResolver?: JWTVerifyGetKey;
  readonly currentDate?: () => Date;
}

function identityProviderUnavailable(): Error {
  return applicationFailure({
    code: "IDENTITY_PROVIDER_UNAVAILABLE",
    category: "DEPENDENCY",
    retryable: true,
    safeMessage: "Authentication is temporarily unavailable",
  });
}

function identityResolutionUnavailable(): Error {
  return applicationFailure({
    code: "IDENTITY_RESOLUTION_UNAVAILABLE",
    category: "DEPENDENCY",
    retryable: true,
    safeMessage: "Authentication is temporarily unavailable",
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

function isJwksDependencyFailure(error: unknown): boolean {
  return [
    OIDC_JWKS_DEPENDENCY_ERROR_CODE,
    "ERR_JOSE_GENERIC",
    "ERR_JWK_INVALID",
    "ERR_JWKS_INVALID",
    "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
    "ERR_JWKS_TIMEOUT",
  ].includes(errorCode(error) ?? "");
}

export class OidcJwtAuthenticator implements IdentityAuthenticator {
  private readonly keyResolver: JWTVerifyGetKey;
  private readonly currentDate: () => Date;

  constructor(
    private readonly config: OidcAuthConfig,
    private readonly identities: FederatedIdentityRepository,
    options: OidcJwtAuthenticatorOptions = {},
  ) {
    this.keyResolver =
      options.keyResolver ??
      createRemoteJWKSet(new URL(config.jwksUrl), {
        timeoutDuration: config.jwksTimeoutMs,
        cooldownDuration: config.jwksCooldownMs,
        cacheMaxAge: config.jwksCacheMaxAgeMs,
        [customFetch]: createBoundedJwksFetch({
          failureCooldownMs: config.jwksCooldownMs,
        }),
      });
    this.currentDate = options.currentDate ?? (() => new Date());
  }

  async authenticate(
    authorization: string | undefined,
    requestId: RequestId,
    traceId: TraceId,
  ): Promise<VerifiedIdentity> {
    const token = parseBearerToken(authorization);
    let payload: OidcClaims;
    try {
      const header = decodeProtectedHeader(token);
      if (
        typeof header.kid !== "string" ||
        header.kid.length < 1 ||
        header.kid.length > 128 ||
        header.jku !== undefined ||
        header.x5u !== undefined
      ) {
        throw authenticationFailure();
      }

      const verified = await jwtVerify<OidcClaims>(token, this.keyResolver, {
        algorithms: [...this.config.allowedAlgorithms],
        issuer: this.config.issuer,
        audience: this.config.audience,
        typ: this.config.requiredTokenType,
        clockTolerance: this.config.clockToleranceSeconds,
        maxTokenAge: this.config.maxTokenLifetimeSeconds,
        currentDate: this.currentDate(),
        requiredClaims: ["iss", "aud", "sub", "exp", "iat", "workspace_id"],
      });
      payload = verified.payload;
    } catch (error) {
      if (isJwksDependencyFailure(error)) {
        throw identityProviderUnavailable();
      }
      throw authenticationFailure();
    }

    if (
      typeof payload.sub !== "string" ||
      payload.sub.length < 1 ||
      payload.sub.length > 512 ||
      typeof payload.workspace_id !== "string" ||
      typeof payload.iat !== "number" ||
      !Number.isSafeInteger(payload.iat) ||
      typeof payload.exp !== "number" ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > this.config.maxTokenLifetimeSeconds
    ) {
      throw authenticationFailure();
    }

    let verifiedWorkspaceId: ReturnType<typeof workspaceId>;
    try {
      verifiedWorkspaceId = workspaceId(payload.workspace_id);
    } catch {
      throw authenticationFailure();
    }

    let principal: Awaited<
      ReturnType<FederatedIdentityRepository["findActive"]>
    >;
    try {
      principal = await this.identities.findActive({
        workspaceId: verifiedWorkspaceId,
        issuer: this.config.issuer,
        subject: payload.sub,
      });
    } catch {
      throw identityResolutionUnavailable();
    }
    if (principal === null) throw authenticationFailure();

    return Object.freeze({
      requestId,
      traceId,
      workspaceId: verifiedWorkspaceId,
      principalId: principal.principalId,
      principalType: principal.principalType,
      authenticationMethod: "OIDC" as const,
    });
  }
}
