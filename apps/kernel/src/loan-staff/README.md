# Loan staff authentication

The staff mode is opt-in and replaces the shared browser access key. It uses an
OIDC authorization-code flow with PKCE S256, browser-bound state, a nonce and
verified email. Credentials and access/ID tokens never enter the browser app.
Only a hashed random session token is stored in PostgreSQL. Production cookies
are `__Host-`, Secure, HttpOnly, Path=/ and SameSite=Lax. Sessions expire after
eight hours by default; there is no refresh-token storage.

## Provider setup

Provision an OIDC application with authorization-code flow and
`client_secret_post` token endpoint authentication. Configure its callback as
`https://your-app.example/api/v1/loan-auth/callback`, and request `openid email
profile`. Password setup/recovery, email verification and MFA are managed by the
identity provider. Disable public self-registration if the provider supports it;
Durbash also enforces its own invitation gate regardless of provider signup.

Set `LOAN_STAFF_ENABLED=true` and provide:

- `LOAN_STAFF_APPLICATION_ORIGIN`: exact application origin, no trailing slash.
- `LOAN_STAFF_OIDC_ISSUER`: exact issuer claim, including any provider-specific path/trailing slash.
- `LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT`, `LOAN_STAFF_OIDC_TOKEN_ENDPOINT`,
  `LOAN_STAFF_OIDC_JWKS_URL`: trusted administrator-configured HTTPS endpoints.
- `LOAN_STAFF_OIDC_CLIENT_ID`, `LOAN_STAFF_OIDC_CLIENT_SECRET`: server configuration only.
- `LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL`: the verified account allowed to claim the
  existing configured `LOAN_PRINCIPAL_ID` exactly once in an empty staff registry.
- Optional `LOAN_STAFF_SESSION_SECONDS` (300–43200, default 28800).
- Optional `LOAN_STAFF_REQUIRED_ACR`: provider-specific assurance claim that must
  be returned in the signed ID token, for deployments requiring MFA assurance.

The issuer, authorization, token and JWKS URLs are explicit configuration rather
than attacker-controlled discovery. Redirects are rejected on token/JWKS fetches;
remote requests and response sizes are bounded. Local development permits HTTP
only on loopback URLs. Never configure a production provider through a browser
form or expose the client secret in frontend environment settings.

## Invitations and sessions

The first verified bootstrap account binds to the existing HUMAN principal and
becomes Owner. Subsequent accounts require a matching email and a single-use
24-hour invitation. Owners copy the invitation link; the app does not send email.
Invitation tokens use URL fragments so proxy access logs do not receive them.
The frontend removes the fragment and sends the token only in the login POST.
Authorization callback query strings must be excluded from proxy access logs.

OIDC login transactions expire after ten minutes and are atomically consumed
before exchanging the code. An already registered `(issuer, subject)` can sign
in without another invitation. Email alone never links a different subject to
an existing staff account. An external email change does not change the stable
subject identity or automatically rewrite the registered staff email.

Every request loads the current session, active workspace, active principal and
membership. Role changes and suspension revoke all sessions. Logout revokes the
current server session; it does not end an external SSO provider session. An
owner can revoke sessions independently, and suspension prevents subsequent
login until explicitly reactivated. Team mutations check the actor's current
permission version inside the transaction. Membership changes protect the last active owner, including concurrent changes.
Staff lifecycle writes serialize on a workspace advisory lock before acquiring
IAM locks. A resource operation already holding an IAM membership read lock may
finish before revocation commits; subsequent requests and stale permission
versions are rejected.

`PATCH /api/v1/loan-auth/profile` accepts only `{ displayName }` and returns the
current `{ user }`. Active staff with an OIDC session can rename themselves in
their current workspace. The narrow `loan.staff_update_profile(text,integer)`
function added in migration 0059 rechecks permissions and updates only that
staff binding. It does not grant direct table updates, mutate global IAM names,
change account identifiers or roles, or allow targeting another staff member.
The preferred name persists on later sign-ins. Profile edits emit
`PROFILE_UPDATED` audit events without copying the name into audit details.

All browser mutation requests require the configured exact Origin and
`x-durbash-csrf: 1`. The surrounding server applies this to every authenticated
staff mutation, including existing CRM, documents and outbound APIs. Cookie
sessions never fall back to the shared access key when staff mode is enabled.
Automated workers require their own SERVICE principal and are independent of
staff sessions.

## Roles

- Owner maps to IAM OWNER with `staff:owner` / `staff:manage` and loan/knowledge permissions.
- Manager maps to IAM OPERATOR with `staff:manager` and loan/knowledge permissions.
- Advisor maps to IAM OPERATOR with `staff:advisor` and loan read/write permissions.

The loan permissions are only the outer API gate. Advisor data visibility,
message/document access and targeted CRM mutations are additionally checked by
`access-policy.ts` and the scoped services. A filtered workspace snapshot is
never accepted by the bulk replace-all save endpoint for advisors.

Staff login/logout, invitations, role/status changes and session revocations are
recorded in the append-only `loan.staff_audit` table. Tokens and OIDC claims are
not recorded in audit details. Lead access services use the same audit table for
assignment and CRM changes.

## Validation

Unit tests cover OIDC signatures/claims, nonce, verified email, assurance, bounded
responses, state/cookie binding, CSRF and configuration. PostgreSQL tests cover
single-use invitations, explicit bootstrap, current membership/session checks,
revocation, stale-owner rejection, cross-role restrictions and concurrent
invitation acceptance / last-owner demotion. Full HTTP/provider contract testing
is in the server integration suite. A production identity provider must still be
provisioned and verified before this mode can be activated.
