import { createHash, timingSafeEqual } from "node:crypto";

import type { RequestId, TraceId, VerifiedIdentity } from "@durbash/shared";

import {
  authenticationFailure,
  parseBearerToken,
} from "../auth/bearer-credential.js";
import type { IdentityAuthenticator } from "../auth/identity-authenticator.js";
import type { LoanServerConfig } from "./config.js";

/** A revocable, expiring access key for the initial single-workspace deployment. */
export class LoanAccessKeyAuthenticator implements IdentityAuthenticator {
  private readonly expectedDigest: Buffer;

  constructor(
    private readonly config: LoanServerConfig,
    private readonly now: () => number = Date.now,
  ) {
    if (
      config.staffEnabled ||
      !config.tokenSha256 ||
      config.tokenExpiresAt === undefined
    )
      throw new Error(
        "Legacy access-key authentication is disabled for staff sign-in",
      );
    this.expectedDigest = Buffer.from(config.tokenSha256, "hex");
  }

  async authenticate(
    authorization: string | undefined,
    requestId: RequestId,
    traceId: TraceId,
  ): Promise<VerifiedIdentity> {
    const token = parseBearerToken(authorization);
    // Provisioning generates 32 random bytes encoded canonically as base64url.
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Buffer.from(token, "base64url").toString("base64url") !== token
    ) {
      throw authenticationFailure();
    }
    const digest = createHash("sha256").update(token).digest();
    const matches = timingSafeEqual(digest, this.expectedDigest);
    if (
      !matches ||
      this.config.tokenExpiresAt === undefined ||
      this.now() >= this.config.tokenExpiresAt
    ) {
      throw authenticationFailure();
    }
    return Object.freeze({
      requestId,
      traceId,
      workspaceId: this.config.workspaceId,
      principalId: this.config.principalId,
      principalType: "HUMAN",
      authenticationMethod: "API_KEY",
    });
  }
}
