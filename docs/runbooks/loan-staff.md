# Staff sign-in and lead access

The loan application supports invite-only staff sign-in through a configured OpenID Connect provider. The provider handles passwords, email verification, recovery and MFA. Durbash owns workspace membership, lead assignments, sessions and authorization. Staff mode is opt-in and has no fallback to the legacy workspace access key.

The local home-loan workspace is connected to Auth0, and its first Owner sign-in has been verified. A read-only dashboard check on 2026-09-28 confirmed the existing **Durbash Staff — Local** Regular Web Application. Its callback URL is `http://127.0.0.1:5173/api/v1/loan-auth/callback`; its logout URL and web origin are `http://127.0.0.1:5173`. Production URL registration and production sign-in acceptance remain pending. No Auth0 setting was changed during this check. No OpenAI credential has been replaced or revoked by this implementation. Automated provider tests run separately from the existing home-loan test workspace.

## Roles and screens

| Role    | Scope                                                                                                                                                                            |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner   | Entire workspace, Team invitations and member changes, session revocation and staff audit                                                                                        |
| Manager | Workspace operations, campaign management and lead assignment; staff directory for choosing an advisor                                                                           |
| Advisor | Assigned leads, allowed CRM fields and tasks, attributed conversations, lead documents, campaign handouts approved for customer sharing, advisor replies and AI handoff controls |

The top-right account menu opens Profile for every staff role, and Team / AI Provider settings for Owners. Owners can create an invitation and copy its URL. Invitations expire after 24 hours and can be revoked. No email is sent automatically. The invited user must authenticate through the configured provider with the invitation's verified email. Existing members are identified by their provider issuer and subject, rather than by a changeable display name.

The signed-out invitation page displays a direct **Accept invitation** button; ordinary staff sign-in displays **Sign in** in the same card. Both use the existing provider sign-in flow, also available from the avatar menu. A new user must create or use a provider account with the invited email and complete email verification. After verification or a page reload, reopen the original invitation link before signing in: invitation context is kept in memory and removed from the address bar, rather than stored in browser storage.

Staff can save their preferred display name from Profile. The initial name comes from the sign-in provider and may be an email address when no personal name was supplied. Migration 0059 adds a scoped self-profile update: it changes only the current staff member's display name in this workspace, records `PROFILE_UPDATED`, and keeps the name on subsequent sign-ins. Email, provider identity, role and permissions are not editable through that endpoint. Names are trimmed, limited to 160 characters and cannot contain control characters. The avatar, profile, staff directory and advisor labels use the saved workspace name.

An owner cannot demote or suspend the last active owner. Role changes, suspension and explicit session revocation invalidate existing app sessions. Suspending a person preserves their audit history and lead assignments; a manager can reassign the affected leads. Staff sessions last eight hours by default and require sign-in again after expiry.

## Data boundaries

The server stores assignments using principal IDs. The contact's old `owner` display name is not an authorization grant. Unassigned leads are visible to owners and managers until assigned.

An advisor cannot write a complete workspace snapshot or import data. Scoped CRM changes use targeted, revision-checked lead updates. Requests to unsupported advisor endpoints are denied by default. Assignment and staff changes serialize with scoped reads and sends so an advisor cannot retain access through a stale UI request. An already-authorized operation holding the relevant locks can finish before the change commits; revocation prevents subsequent operations rather than cancelling an in-flight provider request. Library handouts must be approved for customer sharing and linked to an assigned campaign.

Messages are shared physically by contact but attributed to a campaign lead using inbound admissions, response/outbound records or explicit staff control-note attribution. An advisor sees only messages attributable to an assigned lead. Older messages without that evidence remain visible to owners/managers; they are not assigned to a campaign by guessing from a phone number. Document downloads are checked against the lead assignment, even if someone knows the attachment ID.

AI agent configuration remains a campaign setting. Unattended messaging, follow-ups and OCR use an independent SERVICE principal when staff mode is enabled, so a staff member's logout or suspension does not stop those jobs.

## Configure a provider

Use a confidential web application in the chosen OIDC provider. The existing Auth0 application can support the production origin once its exact URLs are registered; a separate production application is an optional way to isolate credentials and configuration. Enable authorization-code flow with PKCE, verified email claims and the provider's password recovery/MFA policy. Register the exact callback URL:

```text
https://app.durbash.com/api/v1/loan-auth/callback
```

For Auth0, register `https://app.durbash.com` as the allowed logout URL and web origin too. Preserve the existing loopback entries while local testing still uses this application; do not replace them or add wildcards. Prepare these URL additions for the approved deployment, then verify a real sign-in at the production origin. Existing local sign-in alone does not validate the production callback or cookie configuration.

Keep these settings in protected server configuration, never in frontend `VITE_` variables, source files or chat:

```dotenv
LOAN_STAFF_ENABLED=true
LOAN_STAFF_APPLICATION_ORIGIN=https://app.durbash.com
LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL=owner@example.com
LOAN_STAFF_OIDC_ISSUER=https://identity.example.com
LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT=https://identity.example.com/authorize
LOAN_STAFF_OIDC_TOKEN_ENDPOINT=https://identity.example.com/token
LOAN_STAFF_OIDC_JWKS_URL=https://identity.example.com/jwks
LOAN_STAFF_OIDC_CLIENT_ID=provider-issued-client-id
LOAN_STAFF_OIDC_CLIENT_SECRET=replace-in-protected-server-config
LOAN_STAFF_SESSION_SECONDS=28800
LOAN_AUTOMATION_PRINCIPAL_ID=replace-with-a-new-service-uuid
```

Use the issuer and endpoints published by the selected provider; do not assume the example paths. The implementation accepts signed RS256/ES256 ID tokens and uses client-secret POST authentication at the token endpoint. Verify that the provider application allows this method. If the provider returns a suitable MFA assurance claim, configure `LOAN_STAFF_REQUIRED_ACR` to the exact expected value; Durbash then rejects ID tokens that do not meet it. Provider MFA enforcement must be tested before production activation.

`LOAN_PRINCIPAL_ID` remains the explicitly configured initial operator. The first sign-in may bind that principal only to `LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL` with a verified email, and only before any staff binding exists. That operation grants the initial owner role. Later accounts need invitations. Do not change the bootstrap identity to recover access to an already initialized workspace.

Production URLs require HTTPS. Only development/test configurations allow HTTP on loopback. Cookies are HttpOnly and SameSite=Lax; production cookies also use Secure and the `__Host-` prefix. State, browser binding, nonce and PKCE protect the authorization flow. App mutations require the configured Origin and `X-Durbash-CSRF: 1`. Browser requests use same-origin credentials. Session and invitation tokens are hashed in PostgreSQL; raw values are not logged.

## Migration and activation

### Auth0 local configuration

Use a separate Auth0 **Regular Web Application** for local development. Register the exact callback `http://127.0.0.1:5173/api/v1/loan-auth/callback` and configure the local application origin as `http://127.0.0.1:5173`. Select client-secret POST authentication and RS256 signing. Use the issuer and endpoint values from that application's Auth0 tenant, preserving the issuer's trailing slash. The dashboard administrator account and the application's end-user identity are distinct; the first Durbash owner must sign in with the configured, verified bootstrap email.

Keep the Whap runtime in development mode. Store the client secret in the protected local server configuration, provision the separate automation principal, and restart only the backend after enabling staff mode. Auth0 setup must not restart Whap or clear simulator messages. Use separate application credentials and HTTPS callbacks for production.

On 2026-09-27, the local application **Durbash Staff — Local** was connected with `akash@durbash.com` as the configured bootstrap Owner email. The backend's readiness and enabled-authentication checks passed, and the shared operator token was rejected. After the user verified their email, real Auth0 sign-in opened the existing campaign dashboard and Team settings, showing the account as an active Owner and recording a staff-login audit event. The protected pre-Auth0 runtime backup is stored alongside `env.json` in the DurbashLocal application-support directory.

See [Auth0 regular web application configuration](https://auth0.com/docs/get-started/auth0-overview/create-applications/regular-web-apps).

### Release steps

1. Back up the existing database. Build and test the release against schema **63**.
2. Apply all outstanding migrations through 0063 using the normal migration runner. Staff identity and lead assignments are introduced in 0056–0057; 0058–0061 add encrypted provider settings, profile names and the durable WhatsApp Cloud inbox. Migration 0062 adds resumable campaign launches without replaying historical launches; 0063 adds explicit hosted simulator enrollment and a durable inbox. Existing messages and CRM records remain in place.
3. Deploy the updated API and web proxy together. The proxy now forwards `/api/v1/loan-auth`, `/api/v1/loan-team` and `/api/v1/loan-staff`. The API needs outbound HTTPS for OIDC token exchange and signing keys.
4. Provision the independent service identity using `bootstrap-automation.sql` when enabling a messaging runtime. `database-init.sh` runs it when `LOAN_AUTOMATION_PRINCIPAL_ID` is set. This is separate from the knowledge-publication worker.
5. Configure the real provider and bootstrap owner, then enable staff mode. Incomplete configuration fails startup. Legacy access-key authentication is disabled while staff mode is enabled.
6. Sign in as the owner, invite a manager and two advisors, assign different leads and test each role. Confirm that the old workspace token is rejected and that direct API/document requests cannot cross advisor assignments.

Staff login does not by itself enable the production WhatsApp, response-worker or OCR features. The production entrypoint supports them through explicit Cloud, hosted simulator and worker configuration; follow the [hosted Whap](loan-hosted-whap.md), WhatsApp Cloud and production launch runbooks. Keep `LOAN_STAFF_ENABLED=false` until the provider setup and acceptance checks are ready. Do not distribute the legacy single-operator token to staff.

## Acceptance checks

- Uninvited, wrong-email, expired/revoked invitation and reused authorization-code attempts fail.
- Browser state, nonce, signature, issuer, audience and PKCE checks reject altered responses.
- Advisor A cannot read/edit/message Advisor B's lead, download B's files, or access another campaign's conversation history through a shared contact.
- Advisor full-workspace replacement/import and campaign launch are rejected.
- Managers can assign leads and manage campaigns but cannot invite/promote staff or read the staff audit.
- Cross-origin mutations fail, the old shared key fails in staff mode, logout revokes the app session, and suspension blocks an already signed-in user.
- Concurrent owner changes cannot remove the last active owner. Reassignment blocks subsequent reads/sends and the UI clears cached customer data.
- Restarting the API preserves memberships, invitations, assignments and active non-expired sessions. Provider outages must not enable a fallback login.

## OpenAI credential replacement

Staff accounts never receive an OpenAI API key. The backend credential authorizes response generation and document extraction independently of the signed-in staff member.

The key previously pasted into chat must be treated as exposed. Revoke it promptly in the OpenAI project, create fresh credentials separately for development and production, and place them in protected server configuration. Do not paste replacement keys into chat or commit them. Restart the affected backend processes and verify both a normal AI reply and document extraction with the replacement. Review project usage and configure appropriate key permissions, expiry and usage alerts.

The existing local runtime reads its key from a private file under the user's DurbashLocal application-support directory. Update that protected file directly when rotating the local key. Revoking a provider key cannot be accomplished by deleting a local file or changing a Durbash staff role.

See [OpenAI production credential guidance](https://developers.openai.com/api/docs/guides/production-best-practices#api-keys), [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html), and [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
