# Whap retired from production — 2026-09-29

Release `20260929-retire-whap-10b1f56` deploys commit `10b1f56` from
`codex/retire-hosted-whap`. The user requested removal of Whap after configuring
WhatsApp Cloud API. No database migration was needed; schema remains 63.

Production builds now omit the Whap UI assets. Both nginx layers return 404 for
`/whap`, `/whap/*`, `/api/v1/loan-whap`, and `/api/v1/loan-whap/*`. Compose forces
`LOAN_SIMULATOR_ENABLED=false`, removing the simulator worker/API and Owner menu
capability. Preflight rejects attempts to enable hosted Whap in production.
Local development tools and historical schema tables remain; they are not
exposed or running as a production simulator.

The deployment switches `LOAN_WHATSAPP_CLOUD_ENABLED` from false to true so the
saved WhatsApp connection replaces the simulator runtime. The existing live
permission, OpenAI response setting, extraction setting, wrapping keys and staff
configuration remain unchanged. The saved Meta connection was and remains
validated and webhook-verified, with `enabled=false` and no assigned campaigns.
Runtime startup does not activate campaigns or send customer messages. An Owner
must create/assign a campaign and explicitly enable it in Connections.

Before/after fingerprints confirmed the four contacts, staff bindings, OpenAI
settings and complete encrypted Meta settings row were unchanged. There were
zero campaigns, messages, simulator registrations, simulator commands, outbound
commands, launch jobs, follow-up sequences and admissions at cutover; no customer
records or files were deleted. Empty simulator tables remain for schema,
monitoring and historical backup compatibility.

Validation:

- Production frontend build and typecheck passed; `dist/whap` is absent.
- 23 deployment-operation tests and 19 runtime-option tests passed; scoped lint
  and diff checks passed. An independent review found no rollout blockers.
- API and web images built from committed source. The running web image has no
  Whap directory. API readiness returned 200 and its internal Whap route 404.
- All four services are healthy. Offline and online preflight passed, with
  existing external-acceptance/backup warnings.
- Public curl checks returned 200 for the app, 404 for retired Whap UI/API
  routes and 401 for unauthenticated WhatsApp Cloud management.
- Runtime flags confirm simulator false, WhatsApp Cloud true, live permission
  true, responses true and extraction true. The stored connection activation
  remains false, so no customer send test was performed.

Monitoring has one pre-existing error: `receiptsOldestSeconds`. Three pending
WhatsApp delivery receipts received at/after 2026-09-29 19:38:16 UTC have no
matching outbound command or response outbox record. The first cutover rolled
back automatically on that alert. The same condition was then confirmed on the
previous release, and the second cutover accepted only that unchanged error;
new monitoring errors would still have caused rollback. Receipt records were
preserved and monitoring remains active. This release does not resolve that
unmatched-receipt reconciliation issue or establish full production capacity.

Protected recovery material is at
`/opt/durbash-loan/releases/20260929-retire-whap-10b1f56/before-upgrade`, including
the database dump (archive listing checked), private-file archive, previous
configuration, source path and ingress. Staged configuration, build logs,
preflight reports, baseline/current monitoring and sanitized before/after data
fingerprints are in the release directory. Credentials were not committed or
printed. Rollback to the previous schema-63 images does not require a migration.
