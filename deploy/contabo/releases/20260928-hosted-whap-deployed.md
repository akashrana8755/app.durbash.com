# Hosted Whap deployment — 2026-09-28

Hosted Whap is available at <https://app.durbash.com/whap/>. Owners can also
open **Test with Whap** from the Durbash account menu. It uses the familiar
local simulator interface with authenticated, explicitly enrolled fictional
campaigns and durable server-side conversations. It runs inside the existing
application stack; no public development Whap server is required.

## Deployed release

- Source: `68a7001b0523931944485cd2f4284dadc0f394ec` on
  `codex/loan-workspace-library`, pushed to GitHub.
- Release: `/opt/durbash-loan/releases/20260928-hosted-whap-68a7001`.
- API/worker image: `durbash-loan-api:20260928-hosted-whap-68a7001`.
- Web image: `durbash-loan-web:20260928-hosted-whap-68a7001`.
- Database schema: **63**. Simulator campaign enrollment, lead bindings and
  incoming commands have persistent, workspace-scoped tables.
- Staff authentication, hosted simulation, managed OpenAI responses and
  OpenAI document extraction are enabled. Existing encrypted provider
  credentials and independent service identities are retained.
- `LOAN_WHATSAPP_CLOUD_ENABLED=false` and
  `LOAN_WHATSAPP_CLOUD_ALLOW_LIVE=false`. No real WhatsApp delivery was enabled
  or exercised.

The API and both nginx configurations were deployed together, including upload
limits and JavaScript module MIME types. The existing Mailcow nginx configuration
was validated and reloaded. The monitoring timer is active. All four Durbash
containers were healthy after deployment; offline/online preflight and monitoring
passed. The monitor reported no pending, retrying or failed simulator commands.
Its only warning concerns externally managed hosting-provider backups, whose
coverage and recoverability remain unverified by this application.

## Live acceptance with fictional data

An additive fixture was created through the normal workspace service; existing
workspace content was preserved:

| Record | Name | ID |
| --- | --- | --- |
| Campaign | SAMPLE · Hosted Home Loan Test | `bf4cd466-cabb-4902-9733-c9cfee2ad0be` |
| Contact | Rahul Simulator | `b98fbeea-efbd-4191-8d1a-199956541748` |
| Lead | Home loan, Documents pending | `5911453e-48b3-4d02-84bb-7eefb74454ec` |
| Agent | Asha · Hosted Home Loan Test | `815558ca-75fb-485f-a594-6001427bb6fb` |
| Funnel | SAMPLE · Hosted Home Loan Funnel | `226b150a-153a-44ec-8162-2821a7bd48b0` |

The Owner enrolled the test campaign and launched it from Durbash. Its opening
template appeared in Whap. Three subsequent incoming commands completed on their
first attempt through the actual response handler, context engine and managed
OpenAI runtime:

1. Interest and financial details produced a reply, updated monthly income and
   existing EMI, moved the lead to Interested and saved a conversation summary.
2. A sample PNG and employment duration attached to the correct lead, updated
   employment months, marked Income documents received (not verified), moved
   the lead to Documents pending and saved another summary.
3. A request for an advisor created a Daily work human-reply item, paused AI
   handling and produced a handover confirmation. A manual advisor reply from
   Durbash appeared in Whap. Returning the conversation to AI restored AI handling.

Intent and sentiment were persisted alongside the response turns. Three summary
versions were saved. Whap displayed eight customer-visible messages; two
internal notes remained excluded. Reloading Whap after the application restart
preserved the full visible conversation and uploaded attachment. A subsequent
staff sign-in also succeeded.

The sample image attachment is
`bcd537de-297c-4f1e-9a46-ecb6a547d5fd`. The initial OCR attempt exposed a case
where rejected structured fields discarded otherwise valid transcription.
Commit `68a7001` preserves validated OCR text and literal fields while discarding
unsupported structured facts and requiring review; strict validation remains
in place. After deployment, the new extraction attempt retained 477 characters
and seven literal fields from the fictional image. Its status is **NEEDS_REVIEW**
(`EXTRACTION_REVIEW_REQUIRED`), because the sample format is classified as
`other`. The document was not automatically verified and no extracted facts
were silently approved into CRM.

Unauthenticated requests to both `/api/v1/loan-whap/state` and the sample
attachment's private download URL returned **401**. Automated integration tests
cover non-Owner access, binding changes, queue idempotency and isolation. The
live fixture did not have campaign reference documents assigned, so this session
does not establish a live RAG retrieval result. Delayed follow-ups and stale
binding recovery were covered by automated tests rather than a timed live run.

## Validation

Before rollout, 1,102 kernel unit tests, 285 harness tests, 53 Whap tests and
four mocked browser tests passed. The integration run passed 68 tests, including
ten hosted simulator tests; two optional external-Whap tests were skipped.
Schema 63 catalog checks and backup file-reference SQL passed. Deployment
operations, backup and SMTP suites passed (25, 14 and 21 tests respectively),
alongside builds, typechecks, scoped lint/format checks and architecture checks.

The OCR refinement additionally passed 46 extraction/structured-facts tests and
kernel typecheck/lint. An offline regression using the captured fictional OCR
response retained transcription while rejecting unsupported structured fields.
Production images were rebuilt from committed source and preflight/monitoring
were rerun after this refinement.

## Recovery and operations

Protected release evidence, migration results, build logs, deployed configuration
and preflight/monitor output are stored in the corresponding server release
directory. Credentials are not included in this note or the repository.

Recovery snapshots include the database, private files and matching configuration:

- `20260928-hosted-whap-ec3092e/before-upgrade`: pre-simulator schema 62 state.
- `20260928-hosted-whap-68a7001/before-upgrade`: schema 63 state before the OCR
  refinement, including the fictional test conversation and files.

These paths are relative to `/opt/durbash-loan/releases`. A rollback to the
schema 62 release requires matching database/configuration recovery; do not point
the older application at schema 63. The preceding `ec3092e` application release
already uses schema 63.

See [Hosted Whap operations](../../../docs/runbooks/loan-hosted-whap.md) for
enrollment, access, persistence and troubleshooting. Simulator acceptance does
not establish Meta approval, webhook verification, real delivery/read receipts
or real customer opt-in.
