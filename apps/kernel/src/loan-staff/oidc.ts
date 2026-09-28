import { createHash } from "node:crypto";
import {
  createRemoteJWKSet,
  customFetch,
  decodeProtectedHeader,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import { authenticationFailure } from "../auth/bearer-credential.js";
import { createBoundedJwksFetch } from "../auth/bounded-jwks-fetch.js";
import type { LoanStaffConfig } from "./config.js";
import type { StaffIdentityClaims } from "./contracts.js";

export const hashStaffToken = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
export class StaffOidcClient {
  private readonly keys: JWTVerifyGetKey;
  constructor(
    private readonly config: LoanStaffConfig,
    private readonly fetcher: typeof fetch = fetch,
    keyResolver?: JWTVerifyGetKey,
  ) {
    this.keys =
      keyResolver ??
      createRemoteJWKSet(new URL(config.jwksUrl), {
        timeoutDuration: 5000,
        cooldownDuration: 30000,
        cacheMaxAge: 300000,
        [customFetch]: createBoundedJwksFetch({ failureCooldownMs: 30000 }),
      });
  }
  authorizationUrl(state: string, nonce: string, verifier: string): string {
    const url = new URL(this.config.authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: `${this.config.applicationOrigin}/api/v1/loan-auth/callback`,
      scope: "openid email profile",
      state,
      nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...(this.config.requiredAcr
        ? { acr_values: this.config.requiredAcr }
        : {}),
    }).toString();
    return url.toString();
  }
  async exchange(
    code: string,
    verifier: string,
    nonceHash: string,
  ): Promise<StaffIdentityClaims> {
    try {
      const response = await this.fetcher(this.config.tokenEndpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: `${this.config.applicationOrigin}/api/v1/loan-auth/callback`,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }),
      });
      if (!response.ok || !response.body) throw authenticationFailure();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          if (!(next.value instanceof Uint8Array))
            throw authenticationFailure();
          size += next.value.length;
          if (size > 65536) throw authenticationFailure();
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      const result: unknown = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      );
      if (
        !result ||
        typeof result !== "object" ||
        !("id_token" in result) ||
        typeof result.id_token !== "string" ||
        result.id_token.length > 32768
      )
        throw authenticationFailure();
      const header = decodeProtectedHeader(result.id_token);
      if (
        header.jku ||
        header.x5u ||
        typeof header.kid !== "string" ||
        header.kid.length > 128
      )
        throw authenticationFailure();
      const { payload } = await jwtVerify(result.id_token, this.keys, {
        issuer: this.config.issuer,
        audience: this.config.clientId,
        algorithms: ["RS256", "ES256"],
        clockTolerance: 5,
        requiredClaims: [
          "sub",
          "iat",
          "exp",
          "nonce",
          "email",
          "email_verified",
        ],
      });
      if (
        typeof payload.sub !== "string" ||
        !payload.sub ||
        payload.sub.length > 512 ||
        typeof payload["nonce"] !== "string" ||
        hashStaffToken(payload["nonce"]) !== nonceHash ||
        payload["email_verified"] !== true ||
        typeof payload["email"] !== "string" ||
        payload["email"].length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload["email"]) ||
        (Array.isArray(payload.aud) &&
          payload.aud.length > 1 &&
          payload["azp"] !== this.config.clientId) ||
        (payload["azp"] !== undefined &&
          payload["azp"] !== this.config.clientId) ||
        typeof payload.iat !== "number" ||
        payload.iat > Date.now() / 1000 + 5 ||
        (this.config.requiredAcr && payload["acr"] !== this.config.requiredAcr)
      )
        throw authenticationFailure();
      return {
        subject: payload.sub,
        email: payload["email"].trim().toLowerCase(),
        displayName:
          typeof payload["name"] === "string" && payload["name"].trim()
            ? payload["name"].slice(0, 160)
            : payload["email"],
      };
    } catch {
      throw authenticationFailure();
    }
  }
}
