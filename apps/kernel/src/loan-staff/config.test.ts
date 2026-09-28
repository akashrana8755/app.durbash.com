import { describe, expect, it } from "vitest";
import { loadLoanStaffConfig } from "./config.js";
const env = {
  NODE_ENV: "production",
  LOAN_STAFF_ENABLED: "true",
  LOAN_STAFF_APPLICATION_ORIGIN: "https://app.example.com",
  LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL: "Owner@Example.com",
  LOAN_STAFF_OIDC_ISSUER: "https://identity.example.com",
  LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT:
    "https://identity.example.com/authorize",
  LOAN_STAFF_OIDC_TOKEN_ENDPOINT: "https://identity.example.com/token",
  LOAN_STAFF_OIDC_JWKS_URL: "https://identity.example.com/keys",
  LOAN_STAFF_OIDC_CLIENT_ID: "client",
  LOAN_STAFF_OIDC_CLIENT_SECRET: "a-client-secret",
};
describe("staff authentication configuration", () => {
  it("is disabled unless explicitly enabled", () =>
    expect(loadLoanStaffConfig({})).toBeUndefined());
  it("validates every setting before enabling secure sessions", () =>
    expect(loadLoanStaffConfig(env)).toMatchObject({
      bootstrapOwnerEmail: "owner@example.com",
      secureCookies: true,
      sessionSeconds: 28800,
    }));
  it.each([
    "LOAN_STAFF_OIDC_CLIENT_SECRET",
    "LOAN_STAFF_OIDC_CLIENT_ID",
    "LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL",
  ])("fails closed without %s", (key) =>
    expect(() => loadLoanStaffConfig({ ...env, [key]: "" })).toThrow(),
  );
  it("rejects insecure production, userinfo and non-origin callback settings", () => {
    for (const value of [
      "http://localhost:5173",
      "https://user:pass@app.example.com",
      "https://app.example.com/path",
      "https://app.example.com?url=evil",
    ])
      expect(() =>
        loadLoanStaffConfig({ ...env, LOAN_STAFF_APPLICATION_ORIGIN: value }),
      ).toThrow();
  });
  it("permits only loopback HTTP in local development", () => {
    expect(
      loadLoanStaffConfig({
        ...env,
        NODE_ENV: "development",
        LOAN_STAFF_APPLICATION_ORIGIN: "http://localhost:5173",
      }),
    ).toMatchObject({ secureCookies: false });
    expect(() =>
      loadLoanStaffConfig({
        ...env,
        NODE_ENV: "development",
        LOAN_STAFF_APPLICATION_ORIGIN: "http://unsafe.example.com",
      }),
    ).toThrow();
  });
  it("bounds session lifetime", () =>
    expect(() =>
      loadLoanStaffConfig({ ...env, LOAN_STAFF_SESSION_SECONDS: "999999" }),
    ).toThrow());
});
