import { jwtVerify, SignJWT, type JWTPayload } from "jose";

import {
  applicationFailure,
  principalId,
  workspaceId,
  type PrincipalType,
  type RequestId,
  type TraceId,
  type VerifiedIdentity,
} from "@durbash/shared";

import type { DevJwtAuthConfig, KernelConfig } from "../config/index.js";
import {
  authenticationFailure,
  parseBearerToken,
} from "./bearer-credential.js";
import type { IdentityAuthenticator } from "./identity-authenticator.js";

interface DurbashClaims extends JWTPayload {
  readonly workspace_id: string;
  readonly principal_id: string;
  readonly principal_type: PrincipalType;
}

export class DevJwtAuthenticator implements IdentityAuthenticator {
  private readonly secret: Uint8Array;

  constructor(private readonly config: DevJwtAuthConfig) {
    this.secret = new TextEncoder().encode(config.secret);
  }

  async authenticate(
    authorization: string | undefined,
    requestId: RequestId,
    traceId: TraceId,
  ): Promise<VerifiedIdentity> {
    const token = parseBearerToken(authorization);

    try {
      const result = await jwtVerify<DurbashClaims>(token, this.secret, {
        algorithms: ["HS256"],
        issuer: this.config.issuer,
        audience: this.config.audience,
        requiredClaims: [
          "sub",
          "exp",
          "workspace_id",
          "principal_id",
          "principal_type",
        ],
      });
      const { payload } = result;

      if (
        payload.principal_type !== "HUMAN" &&
        payload.principal_type !== "SERVICE"
      ) {
        throw authenticationFailure();
      }

      if (payload.sub !== payload.principal_id) throw authenticationFailure();

      return Object.freeze({
        requestId,
        traceId,
        workspaceId: workspaceId(payload.workspace_id),
        principalId: principalId(payload.principal_id),
        principalType: payload.principal_type,
        authenticationMethod: "DEV_JWT" as const,
      });
    } catch {
      throw authenticationFailure();
    }
  }
}

export async function signDevelopmentToken(input: {
  readonly auth: KernelConfig["auth"];
  readonly workspaceId: string;
  readonly principalId: string;
  readonly principalType: PrincipalType;
}): Promise<string> {
  if (input.auth.mode !== "dev_jwt") {
    throw applicationFailure({
      code: "CONFIG_INVALID",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "Development token generation requires AUTH_MODE=dev_jwt",
    });
  }
  workspaceId(input.workspaceId);
  principalId(input.principalId);

  return new SignJWT({
    workspace_id: input.workspaceId,
    principal_id: input.principalId,
    principal_type: input.principalType,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(input.auth.issuer)
    .setAudience(input.auth.audience)
    .setSubject(input.principalId)
    .setIssuedAt()
    .setExpirationTime(`${input.auth.ttlSeconds}s`)
    .sign(new TextEncoder().encode(input.auth.secret));
}
