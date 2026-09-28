/* eslint-disable @typescript-eslint/unbound-method -- These references are Vitest mock/spy assertions, never detached method invocations. */
import { describe, expect, it, vi } from "vitest";
import { workspaceId, requestId, traceId } from "@durbash/shared";
import { LoanStaffAuthService, readCookie } from "./service.js";
import { StaffOidcClient } from "./oidc.js";
import type { LoanStaffRepository } from "./contracts.js";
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
const session = {
  user: {
    principalId: "00000000-0000-7000-8000-000000000101",
    displayName: "Owner",
    email: "owner@example.com",
    role: "OWNER" as const,
    status: "ACTIVE" as const,
    lastLoginAt: null,
  },
  expiresAt: "2026-10-01T00:00:00Z",
};
function fixture() {
  const repo = {
    saveLoginAttempt: vi.fn().mockResolvedValue(undefined),
    consumeLoginAttempt: vi.fn(),
    createSession: vi.fn().mockResolvedValue(undefined),
    findSession: vi.fn().mockResolvedValue(session),
    revokeSession: vi.fn().mockResolvedValue(undefined),
  } as unknown as LoanStaffRepository;
  const oidc = new StaffOidcClient(config);
  vi.spyOn(oidc, "exchange").mockResolvedValue({
    subject: "user",
    email: "owner@example.com",
    displayName: "Owner",
  });
  const service = new LoanStaffAuthService(
    repo,
    config,
    workspaceId("00000000-0000-7000-8000-000000000001"),
    oidc,
  );
  return { repo, oidc, service };
}
describe("staff browser sessions", () => {
  it("stores hashes and a browser-bound one-time login transaction", async () => {
    const { repo, service } = fixture();
    const result = await service.login();
    const url = new URL(result.authorizationUrl);
    const saved = vi.mocked(repo.saveLoginAttempt).mock.calls[0]![0];
    expect(saved.stateHash).toHaveLength(64);
    expect(saved.stateHash).not.toBe(url.searchParams.get("state"));
    expect(result.cookie).toContain(
      "HttpOnly; SameSite=Lax; Max-Age=600; Secure",
    );
    expect(result.cookie).toMatch(/^__Host-durbash-login=/);
  });
  it("rejects callbacks without the browser cookie before exchanging any code", async () => {
    const { service, oidc } = fixture();
    await expect(
      service.callback("code", "a".repeat(43), undefined),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    expect(oidc.exchange).not.toHaveBeenCalled();
  });
  it("rejects consumed/mismatched states before code exchange", async () => {
    const { service, repo, oidc } = fixture();
    vi.mocked(repo.consumeLoginAttempt).mockResolvedValue(null);
    await expect(
      service.callback(
        "code",
        "a".repeat(43),
        "__Host-durbash-login=" + "b".repeat(43),
      ),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    expect(oidc.exchange).not.toHaveBeenCalled();
  });
  it("rotates the session cookie and retains only its hash", async () => {
    const { service, repo } = fixture();
    vi.mocked(repo.consumeLoginAttempt).mockResolvedValue({
      stateHash: "a",
      browserHash: "b",
      nonceHash: "n",
      verifier: "private",
      invitationHash: null,
    });
    const cookies = await service.callback(
      "code",
      "a".repeat(43),
      "__Host-durbash-login=" + "b".repeat(43),
    );
    expect(cookies[0]).toMatch(/^__Host-durbash-staff=[A-Za-z0-9_-]{43};/);
    expect(vi.mocked(repo.createSession).mock.calls[0]![2]).toHaveLength(64);
    expect(cookies[1]).toContain("Max-Age=0");
  });
  it("resolves identity from the current database-backed session only", async () => {
    const { service, repo } = fixture();
    const identity = await service.authenticateCookie(
      "__Host-durbash-staff=" + "a".repeat(43),
      requestId("00000000-0000-7000-8000-000000000002"),
      traceId("00000000-0000-7000-8000-000000000003"),
    );
    expect(identity.principalId).toBe(session.user.principalId);
    expect(identity.authenticationMethod).toBe("OIDC");
    vi.mocked(repo.findSession).mockResolvedValue(null);
    await expect(
      service.session("__Host-durbash-staff=" + "a".repeat(43)),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  });
  it("rejects cross-origin and missing-header mutations", () => {
    const { service } = fixture();
    expect(() => service.assertCsrf("https://evil.example.com", "1")).toThrow();
    expect(() =>
      service.assertCsrf(config.applicationOrigin, undefined),
    ).toThrow();
    expect(() => service.assertCsrf(undefined, "1")).toThrow();
    expect(() =>
      service.assertCsrf(config.applicationOrigin, "1"),
    ).not.toThrow();
  });
  it("rejects ambiguous duplicate cookies", () =>
    expect(readCookie("x=a; x=b", "x")).toBeUndefined());
  it("revokes server-side session on logout", async () => {
    const { service, repo } = fixture();
    expect(
      await service.logout("__Host-durbash-staff=" + "a".repeat(43)),
    ).toContain("Max-Age=0");
    expect(repo.revokeSession).toHaveBeenCalledOnce();
  });
});
