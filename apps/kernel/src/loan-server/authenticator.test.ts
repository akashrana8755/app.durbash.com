import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { principalId, requestId, traceId, workspaceId } from "@durbash/shared";

import { LoanAccessKeyAuthenticator } from "./authenticator.js";
import type { LoanServerConfig } from "./config.js";

const token = randomBytes(32).toString("base64url");
const config: LoanServerConfig = {
  host: "127.0.0.1",
  port: 3000,
  databaseUrl: "postgres://unused",
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000001"),
  principalId: principalId("00000000-0000-7000-8000-000000000101"),
  tokenSha256: createHash("sha256").update(token).digest("hex"),
  tokenExpiresAt: 10_000,
};
const req = requestId("00000000-0000-7000-8000-000000000011");
const trace = traceId("00000000-0000-7000-8000-000000000012");

describe("loan access key authentication", () => {
  it("never falls back to the legacy key when staff sign-in is enabled", () => {
    expect(
      () => new LoanAccessKeyAuthenticator({ ...config, staffEnabled: true }),
    ).toThrow();
    const noLegacyCredentials = { ...config };
    delete noLegacyCredentials.tokenSha256;
    delete noLegacyCredentials.tokenExpiresAt;
    expect(() => new LoanAccessKeyAuthenticator(noLegacyCredentials)).toThrow();
  });
  it("derives identity only from protected configuration", async () => {
    const identity = await new LoanAccessKeyAuthenticator(
      config,
      () => 9999,
    ).authenticate(`Bearer ${token}`, req, trace);
    expect(identity).toEqual({
      requestId: req,
      traceId: trace,
      workspaceId: config.workspaceId,
      principalId: config.principalId,
      principalType: "HUMAN",
      authenticationMethod: "API_KEY",
    });
  });

  it.each([
    undefined,
    "",
    "Basic user:password",
    "Bearer short",
    `Bearer ${"A".repeat(42)}B`,
    `Bearer ${randomBytes(32).toString("base64url")}`,
    `Bearer ${token} ${config.workspaceId}`,
  ])("rejects malformed or incorrect credentials", async (authorization) => {
    await expect(
      new LoanAccessKeyAuthenticator(config, () => 9999).authenticate(
        authorization,
        req,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });

  it("expires at the configured instant and rejects a token after rotation", async () => {
    await expect(
      new LoanAccessKeyAuthenticator(config, () => 10_000).authenticate(
        `Bearer ${token}`,
        req,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    const rotated = {
      ...config,
      tokenSha256: createHash("sha256").update(randomBytes(32)).digest("hex"),
    };
    await expect(
      new LoanAccessKeyAuthenticator(rotated, () => 9999).authenticate(
        `Bearer ${token}`,
        req,
        trace,
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
});
