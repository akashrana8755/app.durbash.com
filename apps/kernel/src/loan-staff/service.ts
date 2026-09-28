import { randomBytes } from "node:crypto";
import {
  applicationFailure,
  principalId,
  type RequestId,
  type TraceId,
  type VerifiedIdentity,
  type WorkspaceId,
} from "@durbash/shared";
import { authenticationFailure } from "../auth/bearer-credential.js";
import type { LoanStaffConfig } from "./config.js";
import type { LoanStaffRepository, StaffSession } from "./contracts.js";
import { hashStaffToken, StaffOidcClient } from "./oidc.js";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export class LoanStaffAuthService {
  readonly oidc: StaffOidcClient;
  constructor(
    readonly repository: LoanStaffRepository,
    readonly config: LoanStaffConfig,
    private readonly workspace: WorkspaceId,
    oidc?: StaffOidcClient,
  ) {
    this.oidc = oidc ?? new StaffOidcClient(config);
  }
  get cookieName(): string {
    return this.config.secureCookies
      ? "__Host-durbash-staff"
      : "durbash-staff-local";
  }
  private get transactionCookieName(): string {
    return this.config.secureCookies
      ? "__Host-durbash-login"
      : "durbash-login-local";
  }
  assertCsrf(origin: string | undefined, header: string | undefined): void {
    if (origin !== this.config.applicationOrigin || header !== "1")
      throw applicationFailure({
        code: "STAFF_CSRF_REJECTED",
        category: "AUTHORIZATION",
        retryable: false,
        safeMessage: "Refresh the page and try again from this application",
      });
  }
  async login(
    invitationToken?: string,
  ): Promise<{ authorizationUrl: string; cookie: string }> {
    if (invitationToken !== undefined && !TOKEN.test(invitationToken))
      throw authenticationFailure();
    const state = randomBytes(32).toString("base64url"),
      browser = randomBytes(32).toString("base64url"),
      nonce = randomBytes(32).toString("base64url"),
      verifier = randomBytes(32).toString("base64url");
    await this.repository.saveLoginAttempt({
      stateHash: hashStaffToken(state),
      browserHash: hashStaffToken(browser),
      nonceHash: hashStaffToken(nonce),
      verifier,
      invitationHash: invitationToken ? hashStaffToken(invitationToken) : null,
    });
    return {
      authorizationUrl: this.oidc.authorizationUrl(state, nonce, verifier),
      cookie: this.cookie(this.transactionCookieName, browser, 600),
    };
  }
  async callback(
    code: string,
    state: string,
    cookies: string | undefined,
  ): Promise<readonly string[]> {
    const browser = readCookie(cookies, this.transactionCookieName);
    if (
      !TOKEN.test(state) ||
      !browser ||
      !TOKEN.test(browser) ||
      !code ||
      code.length > 4096
    )
      throw authenticationFailure();
    const attempt = await this.repository.consumeLoginAttempt(
      hashStaffToken(state),
      hashStaffToken(browser),
    );
    if (!attempt) throw authenticationFailure();
    const claims = await this.oidc.exchange(
      code,
      attempt.verifier,
      attempt.nonceHash,
    );
    const token = randomBytes(32).toString("base64url");
    await this.repository.createSession(
      claims,
      attempt.invitationHash,
      hashStaffToken(token),
    );
    const old = readCookie(cookies, this.cookieName);
    if (old && TOKEN.test(old))
      await this.repository.revokeSession(hashStaffToken(old));
    return [
      this.cookie(this.cookieName, token, this.config.sessionSeconds),
      this.cookie(this.transactionCookieName, "", 0),
    ];
  }
  async session(cookies: string | undefined): Promise<StaffSession> {
    const token = readCookie(cookies, this.cookieName);
    if (!token || !TOKEN.test(token)) throw authenticationFailure();
    const session = await this.repository.findSession(hashStaffToken(token));
    if (!session) throw authenticationFailure();
    return session;
  }
  async authenticateCookie(
    cookies: string | undefined,
    requestId: RequestId,
    traceId: TraceId,
  ): Promise<VerifiedIdentity> {
    const session = await this.session(cookies);
    return {
      workspaceId: this.workspace,
      principalId: principalId(session.user.principalId),
      principalType: "HUMAN",
      authenticationMethod: "OIDC",
      requestId,
      traceId,
    };
  }
  async logout(cookies: string | undefined): Promise<string> {
    const token = readCookie(cookies, this.cookieName);
    if (token && TOKEN.test(token))
      await this.repository.revokeSession(hashStaffToken(token));
    return this.cookie(this.cookieName, "", 0);
  }
  private cookie(name: string, value: string, seconds: number): string {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${this.config.secureCookies ? "; Secure" : ""}`;
  }
}
export function readCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  const values = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  // Ambiguous duplicate cookies must never select a potentially attacker-set value.
  return values.length === 1 ? values[0]!.slice(name.length + 1) : undefined;
}
