# Ordered message workers deployed — 4 October 2026

Deployed to `https://app.durbash.com` on the existing Contabo server. Cutover completed at **2026-10-04 09:02:34 UTC**; subsequent server, public-route and authenticated browser checks passed.

## Release

- Application commit: `e9ee07856d2589612d37e28a6681d62613160eaf`.
- Release tag: `20261004-workers-e9ee078`.
- Installed source: `/opt/durbash-loan/releases/20261004-workers-e9ee078/source`.
- Database schema: **66**, including `0066_loan_ordered_inbound_workers.sql`.
- Healthy services: PostgreSQL, API, messaging worker, document worker, knowledge worker and web.
- API and worker image: `durbash-loan-api:20261004-workers-e9ee078`.
- Web image: `durbash-loan-web:20261004-workers-e9ee078`.

HTTP admission, ordered inbound processing and document extraction now run in separate processes. The release includes durable partition leases, bounded processing, provider budgets, recovery and send guards, plus the Owner queue monitor at **Settings → Messaging**. The separate unfinished messaging metrics work was excluded from this release snapshot.

Production response concurrency remains **1**. Configured budgets are 60 AI requests/minute, 600,000 estimated AI tokens/minute and 5 message sends/second; provider quotas can impose lower limits. These are processing limits, not a measured production throughput guarantee. Local development remains separate and uses Whap.

## Recovery and preservation

The application writers were stopped before the recovery snapshot and migration. The protected recovery directory is:

`/opt/durbash-loan/releases/20261004-workers-e9ee078/before-upgrade`

It contains a full custom PostgreSQL dump, private files archive, protected configuration, previous Compose file, source target, image identities, ingress configuration and operational helpers. The directory is mode `0700`; sensitive files are mode `0600`. The PostgreSQL archive catalog and complete archive stream were validated with `pg_restore`; file archive listing and SHA-256 checks passed. A separate database restore rehearsal was not performed during this rollout.

The immediate before/after migration counts matched exactly:

| Record | Before | After |
| --- | ---: | ---: |
| Contacts | 7 | 7 |
| Leads | 4 | 4 |
| Campaigns | 1 | 1 |
| Messages | 162 | 162 |
| Staff sessions | 25 | 25 |
| Lead attachments | 13 | 13 |

Existing staff identities, provider settings, wrapping keys and live WhatsApp/OpenAI/Auth0/OCR configuration were preserved. The database volume was retained. Only the Durbash app ingress was replaced and nginx was validated and reloaded; main website and mail hosting remained available.

## Verification

- All six services are running and healthy on the intended release; API and workers publish no host ports.
- API, messaging worker and document worker each return HTTP 200 readiness with database up, current migrations and a safe runtime role. Their process roles are separate and production concurrency is 1.
- Live preflight passed at schema 66; the database security catalog audit passed.
- Existing Owner Auth0 sign-in completed. The signed-in dashboard remained accessible after cutover. Settings → Messaging shows a healthy queue: zero waiting, processing, failed and uncertain inbound messages, with the intended configured capacity.
- Public app, main website and mail website return HTTP 200. Unauthenticated Messaging health/failure reads return HTTP 401 JSON. An unauthenticated retry is rejected by the CSRF guard, and a disallowed queue method is denied. Production Whap routes remain unavailable (HTTP 404).
- Inbox: 73 `DONE`, 2 `IGNORED`, no pending, processing, dead-letter or unknown rows and no active partition leases. Response outbox: 68 `SENT`, 1 `CANCELLED`; outbound commands: 11 `SENT`.
- No warning/error codes appeared in application logs after cutover. The monitoring timer is active.
- No new campaigns were launched and no real customer test messages were sent as part of deployment. Real provider throughput was not load tested on production.

## Existing monitoring issue

The monitor still reports four older unapplied delivery receipts from **29 September**, also present in the pre-upgrade database dump. These receipts do not match any saved outbound command or response outbox record. Receipt reconciliation intentionally requires a matching send, so they remain uncorrelated. The receipt age alert already existed before this rollout; it is separate from the healthy inbound reply queue. No receipt or conversation records were deleted or altered to suppress it.

Provider-managed daily backup schedule/retention, independent restore acceptance and external Meta acceptance remain outside this rollout's verification. The protected deployment recovery snapshot is verified as described above.

## Pre-deployment validation

- Full workspace typecheck and production build passed.
- 78 focused unit tests, 392 loan integration tests and 27 production operations tests passed. Three optional live-provider integration tests were skipped.
- Formatting, lint and whitespace checks passed.
- An isolated PostgreSQL test drained 10,000 events across 250 customers with four bounded workers in 71.2 seconds, with no ordering failures. Handlers were scripted with a 2 ms delay; this measures queue behavior rather than real LLM or WhatsApp throughput.

This record documents the deployed application commit; its documentation commit does not change the deployed image or source snapshot.
