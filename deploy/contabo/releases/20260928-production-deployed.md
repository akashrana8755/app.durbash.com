# Production deployment — 2026-09-28

Deployed with the owner's approval to `https://app.durbash.com` at approximately
02:54 UTC. The staff portal is available; customer messaging, live AI responses
and OCR remain disabled pending provider configuration and separate activation.

## Release

- Application commit: `27cd8b6481c5c5182de22f41f6c5ca9807db296d`.
- GitHub branch: `codex/loan-workspace-library`.
- API/worker image: `durbash-loan-api:20260928-27cd8b6`.
- Web image: `durbash-loan-web:20260928-27cd8b6`.
- Source: `/opt/durbash-loan/releases/20260928-27cd8b6/source`, linked from
  `/opt/durbash-loan/source`.
- Database upgraded from schema 41 to 62 with the committed migration runner.
- Previous application image tag: `20260923-224918-messages-r2`.

Two staff-access defects discovered during final review were corrected before
cutover. Database and lead attachments now use the active staff cookie session
instead of the retired shared token. Private Library storage is available before
WhatsApp activation. Legacy runtime behavior is preserved. Fourteen focused
browser tests and 28 focused backend tests passed, together with typechecking,
lint, formatting and architecture checks. The final production images built
successfully on the server from committed source.

## Verified on the server

- All four application containers are healthy; internal JSON readiness reports
  current migrations, a safe runtime database role and accepting requests.
- Online and offline preflight pass for portal deployment. The full live-customer
  launch gate was deliberately not asserted.
- The exact production Auth0 callback, logout URL and web origin were added to
  the existing application with explicit approval; local URLs were retained.
- Real public-browser sign-in succeeded. The configured verified account is an
  active Owner, and Team settings load. Unauthenticated staff session and
  workspace requests return 401.
- Database loads the existing reference collection/document; Library loads
  successfully without a WhatsApp connection. No sample campaign/customer data
  was added during deployment.
- Contacts, campaigns, leads and messages each numbered zero before and after
  migration. Existing workspace/service IDs and database passwords were retained.
  A separate automation service identity was provisioned.
- Private files are mounted from `/opt/durbash-loan/private-files`, mode 0700,
  owned by container UID/GID 1000. Production wrapping keys and SMTP configuration
  are stored in protected files outside source control.
- Only the app's additive ingress configuration was replaced. Nginx validation
  passed before reload. The app, main website and SOGo webmail returned HTTPS 200;
  the main website and mail containers were not restarted.

## Alerts and backup policy

The SMTP hook uses verified STARTTLS on port 587. Authentication and a test send
from the production host succeeded, and read-only IMAP confirmed the exact test
message in `alert@durbash.com`'s inbox. Sender and recipient are both that account.

`durbash-loan-monitor.timer` is enabled and active, checking about every five
minutes. Its systemd service passed with exit status zero. The first monitor run
reported only the expected provider-managed backup warning; the next run
deduplicated it. All queue/backlog/failure aggregates were zero. Host monitoring
uses official Node.js v24.21.0, installed under the app directory after verifying
the official SHA-256 checksum, with a systemd ExecStart override.

The owner's existing hosting-provider daily backup policy remains selected.
Provider coverage, retention and restore capability were not independently
verified. The old app-specific DB-only backup timer was disabled; a second
backup timer was not installed. A host-local monitor cannot report total VPS
failure while the host is unreachable.

## Recovery evidence

The prior source, configuration and additive ingress were preserved under:

`/opt/durbash-loan/releases/20260928-ac6d94e/before-upgrade`

That protected directory also contains a schema-41 custom PostgreSQL recovery
dump, 739244 bytes, whose archive catalog passed `pg_restore --list` validation.
This is a recovery archive check, not a completed restoration exercise. No live
volume was removed or replaced. The initial deployed configuration, including
wrapping keys, was preserved mode 0600 under the new release directory.

Build, migration, preflight and sanitized deployment evidence are retained in
`/opt/durbash-loan/releases/20260928-27cd8b6`.

The previous image requires an older schema: do not perform an application-only
rollback. Follow the separate-target database/files/configuration recovery and
explicit cutover procedure in the deployment runbook.

## Before enabling customer conversations

Configure a fresh OpenAI credential through Owner settings. Complete Meta
connection, webhook and approved-template setup when ready. Keep Cloud sending,
live LLM, response and extraction flags off until the live launch checklist is
accepted. This deployment did not validate live WhatsApp conversations, live
response/OCR providers, new team members, or a large public file upload. The
staff portal deployment and browser acceptance above do not substitute for those
later customer-launch checks.
