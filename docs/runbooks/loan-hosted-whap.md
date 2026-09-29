# Hosted Whap simulator

> Retired from the production deployment on 2026-09-29. Production builds omit
> Whap assets, both proxies block its URLs, and Compose disables its runtime.
> The instructions below describe the previous simulator and local test support.
> Use the [WhatsApp Cloud setup](loan-whatsapp-cloud.md) for the deployed channel.

Hosted Whap reuses the familiar WhatsApp-style test interface at `/whap/` with
the deployed Durbash application. It is an authenticated, Owner-only simulator
for fictional contacts and sample documents. It exercises the real response
handler, active-lead resolution, context engine, managed OpenAI model, CRM/funnel
tools, summaries, follow-ups, private files and optional OCR. It does not deliver
messages to a customer's WhatsApp account or establish Meta approval.

## Configuration

Apply migrations through **0063** using the normal migration role. Migration
0063 adds explicit simulator campaign/lead enrollment and a durable incoming
queue; it does not automatically enroll existing campaigns. Deploy API, web and
both nginx proxy configurations together. No separate Whap server or container
is required, and no database port is exposed.

The production configuration requires:

```dotenv
LOAN_STAFF_ENABLED=true
LOAN_SIMULATOR_ENABLED=true
LOAN_RESPONSE_ENABLED=true
LOAN_RESPONSE_PROVIDER=openai
ALLOW_LIVE_LLM=true
LOAN_DOCUMENT_STORAGE_DIR=/data/loan-private
LOAN_WHATSAPP_CLOUD_ENABLED=false
LOAN_WHATSAPP_CLOUD_ALLOW_LIVE=false
```

Retain the existing OIDC configuration, independent
`LOAN_AUTOMATION_PRINCIPAL_ID`, persistent
`LOAN_AI_PROVIDER_ENCRYPTION_KEY` and the Owner's saved OpenAI settings. The
private-file mount must already exist, owned by container UID/GID 1000 with mode 0700. Test the saved model connection under **Settings → AI Provider**. Do not
copy provider credentials into the browser, source or deployment logs.

For scanned applicant documents, also enable
`LOAN_DOCUMENT_EXTRACTION_ENABLED=true` and
`LOAN_DOCUMENT_OCR_PROVIDER=openai`. These settings use the workspace's saved
document model and key. Readable native-PDF extraction and OCR remain background
work; storage and lead attachment can finish before extraction finishes.

`LOAN_SIMULATOR_ENABLED` is separate from the old local
`LOAN_WHATSAPP_ENABLED` adapter. The latter remains restricted to development
and loopback addresses. Do not publish the local `/mock` endpoints, its signed
media bridge or local Whap service on the production server.

Run ordinary offline and online deployment preflight for hosted testing.
`--require-live` continues to check the later real-Meta customer launch and must
not be treated as a simulator activation gate. Real Cloud and simulator modes
can coexist only through explicit campaign routing; this initial rollout keeps
both Cloud flags false.

## Create and use a test campaign

1. Sign in to Durbash as an Owner. Create a clearly labelled test campaign with
   fictional contacts, a valid uploaded agent JSON, a loan product, a funnel,
   sample reference documents and simulator-compatible message templates.
2. Open **Test with Whap** from the Owner account menu, or open `/whap/`.
3. Expand **Enable a test campaign**, select the campaign and confirm that it
   contains only fictional contacts and sample documents. Enrollment records
   the campaign's current lead membership and phone numbers; it does not make
   unrelated contacts eligible for simulation.
4. Activate the campaign and its leads in the regular Durbash UI. Whap lists
   registered leads and allows sending only when the selected lead is still
   the contact's current active lead in the enrolled campaign. Inactive
   histories remain readable. Re-enroll deliberately when the campaign's test
   membership changes.
5. Select a registered lead and type as that customer. Send text, or attach a
   PDF, PNG or JPEG up to 10 MiB with an optional caption. Wait for the queued
   message to finish processing and the response to appear. Inspect CRM,
   funnel, Daily work and attachment extraction status in Durbash.

The browser submits a lead identity; the server resolves and checks the
registered account, campaign, contact and phone binding. Owners cannot use the
simulator to impersonate an arbitrary unregistered phone number. Managers,
Advisors and unauthenticated callers cannot access its API. Mutations require
the regular same-origin staff session and CSRF protection.

## Persistence and recovery

The server queues each incoming command durably before returning. The UI polls
command status and paginates stored conversation messages; closing or reloading
the page does not erase the conversation or cancel already queued work.
Stable command IDs protect retries from duplicate admission. The worker uses
bounded retries and recovers expired processing leases after an application
restart. A changed or inactive lead binding must stop stale queued work from
replying under another campaign.

Conversation records, simulator enrollment and queue state reside in the
application database. Uploaded bytes reside in the private-file store and are
attached through the normal lead-document flow. Include the database, complete
private-file directory and matching protected configuration/encryption keys in
the existing recovery process. Do not use a browser clear/reset action or
container replacement as a data cleanup procedure.

If processing fails, inspect the command status, protected application logs and
aggregate monitoring results. Resolve the underlying model, file or active-lead
configuration issue before retrying. Never blindly resend an outgoing message
whose delivery is marked `UNKNOWN`; use the existing reconciliation path.

## Deployment acceptance

Verify the deployed public URL with fictional records:

- Owner access works; unauthenticated and non-Owner direct API requests fail.
- Text produces an actual model response and expected CRM/funnel/summary tools.
- Uploaded sample PDF/image attaches to the selected lead, and extraction/OCR
  reaches a reviewable result when enabled. Test uploads through both proxies.
- Refreshing the browser and restarting the API preserve history, files and
  queued-command recovery. Repeated command IDs do not add duplicate messages.
- Switching the active campaign or closing the lead blocks stale simulation
  and cancels inapplicable follow-ups through the existing runtime rules.
- Handover appears in Daily work and pauses automatic replies until resumed.
- The internal API readiness, all four container healthchecks and monitoring
  pass. Both Meta flags remain false for simulator-only acceptance.

Record concrete evidence in a release note. Simulator acceptance does not prove
Meta webhook verification, real delivery/read receipts, approved templates or
customer opt-in; complete the [real launch runbook](loan-production-launch.md)
when the channel is approved.
