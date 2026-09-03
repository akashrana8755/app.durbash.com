import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";

import { requestId, traceId } from "@durbash/shared";

import type { DevJwtAuthConfig } from "../config/index.js";
import {
  DevJwtAuthenticator,
  signDevelopmentToken,
} from "./dev-jwt-authenticator.js";

const auth: DevJwtAuthConfig = {
  mode: "dev_jwt",
  issuer: "test-issuer",
  audience: "test-audience",
  secret: "test-secret-that-is-definitely-32-bytes-long",
  ttlSeconds: 3600,
};

const request = requestId("00000000-0000-7000-8000-000000000901");
const trace = traceId("00000000-0000-7000-8000-000000000902");

describe("DevJwtAuthenticator", () => {
  it("returns server-verified tenant identity", async () => {
    const token = await signDevelopmentToken({
      auth,
      workspaceId: "00000000-0000-7000-8000-000000000001",
      principalId: "00000000-0000-7000-8000-000000000101",
      principalType: "HUMAN",
    });

    const identity = await new DevJwtAuthenticator(auth).authenticate(
      `Bearer ${token}`,
      request,
      trace,
    );

    expect(identity.workspaceId).toBe("00000000-0000-7000-8000-000000000001");
  });

  it("rejects missing and malformed credentials without exposing details", async () => {
    const authenticator = new DevJwtAuthenticator(auth);
    await expect(
      authenticator.authenticate(undefined, request, trace),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    await expect(
      authenticator.authenticate("Bearer not-a-jwt", request, trace),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });

  it("rejects an otherwise valid signed token without an expiry", async () => {
    const token = await new SignJWT({
      workspace_id: "00000000-0000-7000-8000-000000000001",
      principal_id: "00000000-0000-7000-8000-000000000101",
      principal_type: "HUMAN",
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(auth.issuer)
      .setAudience(auth.audience)
      .setSubject("00000000-0000-7000-8000-000000000101")
      .setIssuedAt()
      .sign(new TextEncoder().encode(auth.secret));

    await expect(
      new DevJwtAuthenticator(auth).authenticate(
        `Bearer ${token}`,
        request,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
});
