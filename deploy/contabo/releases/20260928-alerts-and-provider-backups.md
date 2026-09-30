# Launch setup follow-up — not deployed

The owner selected `alert@durbash.com` as both the SMTP sending account and alert
recipient, confirmed daily backups supplied by the hosting provider, and deferred
Meta verification. These decisions update the earlier preparation checklist.

## Prepared configuration

- SMTP: `mail.durbash.com:587`, mandatory STARTTLS with hostname and certificate
  validation. Credentials are stored in a private mode-0600 file outside Git.
  The alert hook sends only fixed issue descriptions and aggregate numbers.
- Backup mode: `provider_managed`. Preflight and monitoring no longer demand a
  second backup destination, local encrypted bundles or an application backup
  timer. Existing application-managed backup tools remain available. Provider
  schedule, coverage, retention and restoration are reported as externally
  managed and unverified by this application.
- Meta: keep Cloud live messaging disabled during the initial portal deployment.
  Real WhatsApp campaign activation still requires provider setup and testing.
- Monitoring: the SMTP hook and timer are prepared for installation with the
  approved deployment. A local delivery test does not enable recurring alerts.

## Auth0 checked in the open dashboard

The existing **Durbash Staff — Local** Regular Web Application is present in the
Auth0 development tenant. Its registered URLs currently cover the local portal
only. Existing Auth0 integration does not need to be rebuilt or replaced.

Prepare these additions while preserving the local entries:

| Setting               | Production entry                                    |
| --------------------- | --------------------------------------------------- |
| Allowed Callback URLs | `https://app.durbash.com/api/v1/loan-auth/callback` |
| Allowed Logout URLs   | `https://app.durbash.com`                           |
| Allowed Web Origins   | `https://app.durbash.com`                           |

No Auth0 setting was changed during inspection. Registering the new redirect
origin needs approval before it is saved. Production OIDC configuration, callback
and secure-cookie behavior must then be accepted at the production URL after
deployment. A read-only command-line probe of the public auth configuration
returned HTTP 403; it does not establish production sign-in readiness.

## Verification

- Twenty monitoring/preflight tests and 21 SMTP tests passed, including producer
  compatibility for both backup modes, mandatory verified TLS before AUTH, and
  exclusion of credentials/customer text from outgoing alerts.
- Real SMTP authentication passed using the protected configuration. One email
  with subject `Durbash monitor: TEST` was accepted and found in the destination
  inbox by its exact Message-ID through read-only IMAP. SMTP and IMAP verified
  the server certificate and hostname; the test message was not marked read.
- The TEST body explicitly states that it is not a production health check and
  no deployment was performed. Production-host installation/delivery and timer
  activation are still pending deployment approval.

No production service, database, Auth0 setting or scheduled monitor has been
changed by this preparation.
