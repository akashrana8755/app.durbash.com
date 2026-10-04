# Dashboard message metrics deployed — 4 October 2026

User approved deployment of the dashboard messaging metrics to the existing
production application. Cutover completed at **2026-10-04 19:00:26 UTC**.

## Immutable release

- Commit: `6a814dab66e01066da9d22a5749d999b9f9e8a38`
- Base: deployed ordered-worker commit `e9ee07856d2589612d37e28a6681d62613160eaf`
- Tag: `20261004-metrics-6a814da`
- Host: `169.58.149.126`; stack: `/opt/durbash-loan`
- Source: `/opt/durbash-loan/releases/20261004-metrics-6a814da/source`
- Images: `durbash-loan-api:20261004-metrics-6a814da` and
  `durbash-loan-web:20261004-metrics-6a814da`
- Schema remains **66**. No migrations, seeds or identity provisioning ran.

The release adds the WhatsApp activity panel, date/campaign/channel filters,
delivery/reply/failure metrics, daily message counts, send-type breakdown and
current queue counts. API and outer/inner proxies expose the exact authenticated
GET metrics route. Staff permissions and advisor lead restrictions apply.

Only `RELEASE_TAG` changed in the protected environment. OIDC settings, wrapping
keys, staff sessions, workspace identities, provider flags and worker budgets
were preserved. Production Whap remains retired; local Whap was not changed.

## Recovery and data preservation

Before cutover, application writers were gracefully stopped and a protected
recovery point was captured under:

`/opt/durbash-loan/releases/20261004-metrics-6a814da/before-upgrade`

It includes the custom-format PostgreSQL dump, private-file archive, protected
environment, Compose configuration, previous source path, app ingress, helpers
and old container image references. Dump catalog/full archive reading and file
archive listing passed; checksums were recorded. The previous images remain.
Application rollback uses the previous schema-66 release without restoring or
removing the live database volume.

Counts before installation, before restart and immediately after restart matched:

| Records        | Count |
| -------------- | ----: |
| Contacts       |     7 |
| Leads          |     4 |
| Campaigns      |     1 |
| Messages       |   162 |
| Staff sessions |    26 |
| Attachments    |    13 |

## Verification

- Local release: typecheck, production build, architecture checks, focused lint,
  formatting and whitespace checks passed. Harness tests (363), metrics route
  tests (20), PostgreSQL metrics/staff integration tests (26) and deployment
  operations tests (28) passed.
- The 10,000-message fixture validated aggregate queries; it does not establish
  real provider throughput of 10,000 messages/day.
- New inner nginx configuration and additive Mailcow app configuration passed
  `nginx -t`; Mailcow nginx was reloaded without restarting mail services.
- API, messaging worker, document worker, knowledge worker, web and PostgreSQL
  were healthy. Internal JSON readiness confirmed database availability, current
  migrations and safe runtime roles for API/messaging/document processes.
- Offline and online preflight passed. Monitoring timer resumed. No unexpected
  application error codes were observed after cutover.
- App, main website and mail login returned HTTP 200. Unauthenticated metrics
  GET returned JSON 401; metrics POST returned 403. Queue health required auth;
  retired Whap UI/API returned 404.
- Owner sign-in and live dashboard were verified in Chrome. Seven-day WhatsApp
  activity showed 79 sent, 74 delivered, 2 leads who replied and 5 failed messages;
  current message queue counts were zero. Today/campaign filtering worked and
  the overview was restored. No test messages were sent during acceptance.

At cutover, the existing monitor error for four old unmatched delivery receipts remained.
The prior and current release reports have the same `receiptsPending=4` and
`receiptsOldestSeconds` error condition. It was not deleted or suppressed.
Provider-managed backup coverage remains unverified by the application monitor.

Protected server evidence includes `preflight-offline.json`,
`preflight-online.json`, `monitor-read-only.json`, `public-verification.json`,
preservation counts and build/recovery artifacts in the release directory.

## Authorized receipt cleanup

At the user's explicit request, the four September 29 unmatched receipt rows were
hard-deleted from the live application on **4 October 2026 at 3:20 PM EDT
(19:20 UTC)**. The transaction verified the exact four-row set, two provider
message IDs, receipt timestamps/statuses and absence of matching sends before
deleting by the complete primary key. Conversation, CRM, attachment, outbound
command, response outbox and staff-session counts were unchanged.

The receipt queue now has zero unapplied receipts and zero age; the read-only
monitor reports `ok=true`, with only the existing provider-managed backup
warning. Protected aggregate evidence is `receipt-cleanup-result.json` in the
release directory. No application code, provider settings or messages changed.
