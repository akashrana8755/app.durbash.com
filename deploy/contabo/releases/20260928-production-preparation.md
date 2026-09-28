# Production preparation — not deployed

The initial source checkpoint was pushed as
`883ae9ab5e4384446843b7d0325ae9d7501c8a33` on
`codex/loan-workspace-library`. This preparation follows that checkpoint.
No production service, configuration, database, provider account or campaign was
changed. Deployment still requires the owner's approval.

## Changes

- Preserve the original Cloud activation boundary when attaching another
  campaign, so already admitted incoming work is not discarded.
- Bound Cloud management and advisor requests through the provider, API and
  ingress timeouts; allow supported 10 MiB Library files through both proxies.
- Run campaign launches from a durable leased queue with progress/status reads,
  stable send IDs, restart recovery, current requester/stage checks and explicit
  recovery of a request that never reached the server. Uncertain deliveries are
  never automatically resent. Schema 0062 deliberately enqueues no old launches.
- Require an existing private file mount. Encrypt database, applicant/Library
  files and protected configuration together; verify committed file references
  before completion or retention. Add offsite hooks and verified recovery steps.
- Add read-only deployment preflight, aggregate queue/disk/backup monitoring,
  optional alert delivery and CI coverage for the operational helpers.

## Local validation

- Full application unit suites passed, including 1,071 kernel and 285 frontend
  tests. After final queue changes, 54 focused HTTP/Cloud tests passed.
- Full PostgreSQL integration suite: 435 passed, 3 skipped across 38 files.
  The suite used a separate temporary PostgreSQL 18 cluster and synthetic data.
- Database security: 40 passed; the schema-62 catalog audit passed.
- Deterministic evaluation smoke: PASS, release gate ACCEPT; fake providers only.
- Architecture rules, TypeScript, tracked-source ESLint/Prettier, source build and
  Git whitespace checks passed. Production dependency audit reported no known
  vulnerabilities. Compose configuration validated using synthetic settings.
- Operations helpers: 17 tests passed. Backup/restore helper: 14 tests passed.
- Real isolated PostgreSQL 18.6 and age 1.3.2 recovery passed for database records,
  applicant/Library bytes and protected configuration, including corruption and
  missing-file rejection. Temporary recovery credentials and databases removed.
- Twelve focused campaign-launch browser tests and the corrected message-paging
  test passed in installed Chrome. The earlier full server browser run passed
  its other 33 tests. Eight connected knowledge workflows passed after moving
  their mocked server fixtures into the server browser suite; CI now runs that
  suite as well as the demo suite. The final complete demo browser suite passed
  all 50 tests, including campaign creation/reload, reply-window enforcement and
  refusal to use stale credentials in demo mode.
- The local test app was backed up, migrated from schema 61 to 62, and its API
  and knowledge worker restarted. Readiness reports a current schema and safe
  runtime role; migration created zero historical launch jobs. Whap was not
  restarted and its existing conversation state was preserved.

Docker's daemon was unavailable locally: a production container-image build and
public ingress acceptance were not performed. Source builds and Compose syntax
validation do not replace those deployment checks.

## Still required before real customers

No off-server backup destination or external alert destination was available.
The integrations are prepared, but remote retention/retrieval and alert delivery
are unverified. Configure both, retain an independent recovery identity, and
rehearse a production backup restore before customer activation.

Also complete production Auth0 and Meta setup/acceptance, verify revocation of
the previously disclosed OpenAI key and install a fresh production credential,
then run the real WhatsApp/document/follow-up/handover checks in
[the launch runbook](../../../docs/runbooks/loan-production-launch.md).
Production migration, deployment, provider activation and customer campaign
launch remain separate recorded steps.
