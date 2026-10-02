# WhatsApp Cloud API connection

Owners manage **Settings → Connections → WhatsApp Cloud API**. Whap remains the
sender for existing simulator campaigns. Saving credentials, validating them,
verifying the callback, importing a template, and activating campaigns are
separate actions. Activation does not launch a campaign.

## Connect later

1. Use a registered Meta business phone number, its Phone Number ID and WhatsApp
   Business Account ID, and the matching Meta App ID, App Secret and access token.
   Use a suitable system-user token with `whatsapp_business_messaging` and
   `whatsapp_business_management`; temporary dashboard tokens can expire.
2. Save these in Connections. Only the token suffix and whether an app secret
   exists are returned after saving. Click **Validate credentials** to check the
   app, token permissions, account and phone ownership. No message is sent.
3. Configure a public HTTPS origin on the server, then copy the displayed callback
   URL and reveal/copy its verify token into Meta. Subscribe the app to the WABA
   and to the `messages` and `message_template_status_update` webhook fields.
   Meta's verification GET must succeed.
   Reload settings to see the verified status. Localhost cannot receive Meta
   callbacks directly; a deliberately configured HTTPS tunnel can be used for
   local testing. The app does not create or expose a tunnel automatically.
4. Load approved templates. **Add template to workspace** imports supported Meta
   templates into Templates; select them in campaigns and funnel follow-ups.
   Marketing/Utility templates support text, image, video and document headers,
   body, footer, quick replies, website and call buttons. Map numbered or named
   variables to CRM, active-lead, campaign and assigned-advisor fields in Templates.
   Local simulator approval is never accepted as Meta approval.
5. Optionally choose a static approved template and a specific recipient, then
   click **Send test message**. This sends one real template message; it does not
   activate campaigns. Account/test-number restrictions still apply at Meta.
6. Create a new draft campaign with new test contacts, import the approved opening
   template, and choose that campaign in Connections. Click **Activate live
   sending**, then launch the campaign from Campaigns when ready.

Campaigns or contacts with existing transcripts, simulator admissions, outbound
commands or scheduled jobs cannot be newly assigned to Cloud API. This prevents
old testing work from becoming real customer outreach. Assigned campaigns remain
bound to the Cloud connection after deactivation; they never fall back to Whap.
Pause individual campaigns through their existing campaign controls. Deactivate
the Cloud connection to stop subsequent live sends. Already begun provider
requests finish under the existing workspace send fence.

## Replace a test connection with a production connection

Use **Replace connection** when changing the Phone Number ID, WABA ID or Meta App
ID. This is an explicit Owner action with a review step. The request includes the
current connection ID and revision; another settings change causes a conflict.
Enter a fresh access token. The saved app secret may be reused only when the Meta
App ID is unchanged; a different app requires its own secret.

Replacement retires the original connection permanently and creates a new,
disabled connection. The new connection has its own callback URL and verification
token, no campaign assignments, and no inherited validation or webhook status.
Validate its credentials, verify its displayed callback, subscribe the production
WABA and the `messages` field, import the appropriate approved templates, then
explicitly assign new eligible draft campaigns. Activation and campaign launch
remain separate actions. A replacement never sends a message by itself.

The retired account, encrypted credentials, campaign assignments and message
history remain intact. Its assigned campaigns cannot move to the successor or
fall back to Whap, even if the campaigns had no messages. Create a new draft
campaign for production. The old callback can still authenticate historical
signed delivery receipts; incoming messages to that account remain ignored. If
the test and production WABAs share an app, configure Meta's production WABA
callback override when retaining the old app callback is necessary. Never point
an old account's events at a different connection's callback.

Replacement refuses unresolved sends, response work, incoming events, scheduled
follow-ups, launches, extraction jobs and relevant queued infrastructure jobs.
UNKNOWN delivery must be reconciled through the existing delivery reconciliation
flow. Unfinished validation/test requests also block replacement, credential
saving and another provider probe, including after the normal provider deadline.
Investigate an interrupted request before retrying; a timeout alone is not proof
of completion. Completed probes from older releases are recognized from their
durable validation timestamp or audited test completion.

Deployment requires schema **65** before starting the API and worker artifacts.
Migration 0064 adds the immutable, tenant-scoped retirement archive without
changing any existing connection or campaign. Back up the database and wrapping
key before migration. Migration 0065 adds durable template submission reservations
and a template-status inbox. An application rollback must also support schema 65; do
not delete archived rows or restore old settings as a rollback shortcut after a
replacement. Production callback/payment/token setup is performed separately
from deployment and does not authorize campaign outreach.

## Server configuration

The local staff-enabled entrypoint includes connection settings automatically.
Its protected configuration remains in `~/Library/Application Support/DurbashLocal`.
No Meta credentials are required until the Owner saves them.

| Variable                                      | Purpose                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LOAN_WHATSAPP_CLOUD_ENCRYPTION_KEY`          | Canonical base64 32-byte wrapping key, outside the database. Falls back to `LOAN_AI_PROVIDER_ENCRYPTION_KEY` with a separate encryption purpose. |
| `LOAN_WHATSAPP_CLOUD_ALLOW_LIVE=true`         | Allows explicit validation/test requests and enabled live sending. Saving settings alone does not send.                                          |
| `LOAN_WHATSAPP_CLOUD_GRAPH_VERSION`           | Pinned Graph API version; default `v23.0`. Validate again after changing it.                                                                     |
| `LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL` | Public HTTPS origin, with no path/query/credentials.                                                                                             |
| `LOAN_WHATSAPP_CLOUD_ENABLED=true`            | Opts the production `loan-server` entrypoint into the response/file runtime. Not required by the existing local Whap runtime.                    |

Production Cloud runtime additionally requires staff authentication, an independent
`LOAN_AUTOMATION_PRINCIPAL_ID`, `LOAN_RESPONSE_ENABLED=true`, an explicitly enabled
OpenAI response provider, and an absolute private `LOAN_DOCUMENT_STORAGE_DIR`.
Use the existing OCR settings if document extraction is required. The production
entrypoint never enables the simulator or the fake response model.

The deployment compose file supplies a `/data/loan-private` bind mount. Before
deployment, create `private-files` with ownership matching the container runtime
user and restrictive permissions. Back up these files and the encryption key
separately from PostgreSQL. Nginx config includes the Cloud settings and webhook
paths with access logging disabled; these changes do not deploy automatically.

## Processing and storage

- Migration 0060: `loan.whatsapp_cloud_settings`, workspace RLS, encrypted secrets,
  optimistic revision checks, audited Owner mutations and permanent campaign
  assignments. Account identity is `meta:<connection UUID>`, distinct from Whap.
- Migration 0064: `loan.whatsapp_cloud_retired_connections`, append-only archived
  credentials and assignments, exact-identity webhook resolution, and permanent
  runtime/Whap dispatch refusal for retired accounts.
- Migration 0061: durable `loan.whatsapp_cloud_inbox` and sanitized
  `loan.whatsapp_cloud_receipts`. Webhooks verify the exact raw-body HMAC, WABA
  and phone ID before committing events and returning success.
- Migration 0065: `loan.whatsapp_template_submissions` and
  `loan.whatsapp_template_status_inbox`, both tenant-scoped with RLS. Submission
  reservations prevent duplicate provider creation after timeout or restart.
  Authenticated template events commit before webhook acknowledgment; a leased
  worker fetches canonical status and retries failed processing. Idle ticks make
  no Meta requests, and there is no periodic Meta status polling.
- A two-second worker claims inbox events with a database lease, then uses the
  existing admission → documents → context → tools → response pipeline. Retries
  preserve the provider message ID; admissions and send intents deduplicate.
  Events received while disabled remain ignored. Events predating the current
  activation cannot restart automation after reactivation (provider timestamps
  have second precision). Adding campaigns to an already enabled connection
  preserves its activation time, so queued replies to existing campaigns remain
  eligible for processing.
- Free-text/document replies require a recent inbound message on the same Cloud
  account within the customer-service window. Campaign and follow-up templates
  are sent as actual templates after checking Meta's current approved definition.
- Incoming PDF/JPEG/PNG files use authenticated Graph media lookup and an
  allowlisted Meta download host, bounded to 10 MB. They attach through the
  existing lead/document/OCR path. Outbound supported documents upload privately
  to Meta before sending; arbitrary customer URLs are not fetched.
- Sent/delivered/read/failed receipts are stored independently. Read-time overlays
  provide message delivery status without modifying the append-only transcript.
  Campaign launch delivery changes only after a receipt, never just HTTP success.
  Out-of-order receipts cannot downgrade a delivered/read message.

## Create and manage templates

1. In **Templates**, build the message and preview its header, body, footer and
   buttons. Use lowercase names and a Meta language code (`en`, `hi`, etc.).
   Body/header variables may be named or numbered; numbered variables start at
   `{{1}}` in each component. A dynamic website button supports trailing `{{1}}`,
   including when the message body uses named variables.
2. Choose a value source and review sample for every variable. Review samples
   are used only for preview and Meta review. Actual sends resolve the customer's
   active lead, campaign and assigned staff advisor. Missing required values
   block sending; no model call or guessed value is used. Fixed values must be
   entered explicitly. Existing `{{name}}`/`{{loan_type}}` templates keep working.
3. For a media header, upload a PDF, JPEG/PNG or MP4 sample for review (up to
   10 MB). Configure the HTTPS media URL separately for actual delivery. A review
   upload handle is not a customer-delivery media URL; Meta fetches that delivery
   URL. Both deployment proxies must include the 15 MiB sample-upload route.
4. **Save draft**, wait for **Saved**, then choose **Submit to Meta** as the Owner.
   Saving alone never submits. Durbash uses the saved connection's WABA. Pending
   templates cannot send; approval is granted by Meta. Submitted content remains
   read-only, while mappings and delivery media remain editable. Create a new
   draft/name to change submitted message content.
5. Status events update Approved, Pending, Rejected, Paused, Disabled, Deleted or
   In appeal, including the provider's review reason and last checked timestamp.
   **Refresh statuses** (all linked templates) or **Refresh status** (one template)
   fetches all provider states rather than just Approved. Browser metadata refresh
   displays saved status changes using the existing workspace refresh mechanism.
6. Every live send rechecks the canonical approved definition and exact account
   identity. Status changes do not break existing campaign/funnel references;
   runtime guards stop sends for templates that are no longer approved. Unsupported
   provider template types remain unsupported and cannot be silently simplified.

Submission retries after an uncertain provider POST only reconcile by name and
language; they never issue a second creation POST. A confirmed validation rejection
or a pre-submission name conflict lets the Owner correct the draft. Unknown outcomes
remain fenced until Meta's catalog confirms the result. The feature does not enable
subscriptions in Meta automatically: configure `message_template_status_update`
for the exact connection's callback when deploying.

- Known local pre-send refusals cancel/suppress the send; uncertain network or
  commit outcomes remain UNKNOWN and require the existing reconciliation flow.
  They are never automatically retried as a new send.
- Owner validation, template listing/import and test-message routes allow a
  45-second socket timeout after authentication. Each provider operation has one
  30-second total budget across pagination and sending, with at most 10 seconds
  per request. The explicit test action validates its static template and sends
  once within that budget; an uncertain send is not retried automatically.
  Other production routes retain the normal short connection timeout.

## Verification performed

Mocked HTTP tests exercise text/template/media calls, credential checks, signed
webhooks, host/account isolation, and messaging windows. Isolated PostgreSQL tests
exercise Owner/RLS controls, revision races, assignment guards, template import,
durable queue recovery, duplicate events, receipt ordering and immutable message
history. Existing Whap admission, response, outbound and follow-up suites pass.
Regression coverage exercises queued replies across live campaign additions and
true reactivation, atomic replacement and revision races, archived signature
verification, retired simulator/Whap exclusion, pending and UNKNOWN work refusal,
legacy probe completion and unfinished probe fencing, aggregate provider timeouts, and a real keep-alive socket that
allows a slow authenticated test send then restores the ordinary route timeout.
The Owner settings page was checked in the local browser at desktop and mobile
widths. A real Meta round trip still requires credentials and public webhook setup.

Protocol references: [Meta Cloud API messages](https://www.postman.com/meta/whatsapp-business-platform/folder/o48mro7/messages),
[Meta Cloud API collection](https://www.postman.com/meta/whatsapp-business-platform/collection/wlk6lh4/whatsapp-cloud-api).
