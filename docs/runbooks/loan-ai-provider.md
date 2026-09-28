# Workspace OpenAI settings

With staff sign-in enabled, Owners can open **Settings → AI Provider** to replace
the workspace API key, choose the conversation and document extraction models,
test both models and see who last changed the settings. Managers and Advisors
cannot read or change these settings, including through direct API requests.
This connection is shared by the workspace's campaigns. Campaign agent JSON,
documents and funnel settings remain separate.

## Server setup

Apply migrations through the current schema (**0063**) using the migration role. Configure a stable
`LOAN_AI_PROVIDER_ENCRYPTION_KEY`: exactly 32 random bytes encoded as canonical
base64, stored in the server's protected environment or secret manager. Keep it
outside PostgreSQL and Git. Back it up separately from the database. Losing or
changing this key makes saved credentials unreadable; restore the original key
or have an Owner save a replacement API key. Never silently fall back to the
environment credential when stored ciphertext cannot be decrypted.

`LOAN_STAFF_ENABLED=true` enables the authenticated Owner routes.
`ALLOW_LIVE_LLM=true` permits connection tests. The existing response and OCR
enable/provider flags still control whether those workers call OpenAI. The
settings page alone does not enable a disabled worker or deploy WhatsApp.
Without an encryption key the page can display environment configuration but
cannot save or test settings.

Production document extraction can run before WhatsApp activation. With staff
authentication, the independent automation identity and private storage already
configured, set `ALLOW_LIVE_LLM=true`,
`LOAN_DOCUMENT_EXTRACTION_ENABLED=true` and
`LOAN_DOCUMENT_OCR_PROVIDER=openai`, then recreate the API container. Existing
lead-document extraction jobs use the saved workspace key. The Cloud transport,
live Cloud permission and response flags may remain false. This does not create
new customer attachments or enable extraction for Library/reference documents.
AI replies to WhatsApp customers still require the messaging setup and response
activation described in the production launch runbook.

Until an Owner saves a replacement, the backend may use the existing
`OPENAI_API_KEY` as a fallback. Default models come from `LOAN_RESPONSE_MODEL`
and `LOAN_DOCUMENT_OCR_MODEL`. Both selectors are restricted to the application's
validated, pinned Responses API models. Expanding that list requires validating
the response and extraction contracts, not just adding an arbitrary model name.

For the local launcher, put the encryption key in the private
`~/Library/Application Support/DurbashLocal/env.json` (mode 0600), then restart
the backend after migration. `openai-api-key.txt` remains the legacy fallback;
it is optional once staff mode and encrypted settings storage are configured.
Do not restart Whap when changing the backend settings: its display transcript
is held in memory.

## Owner workflow

1. Enter a new API key in the password field, or leave it blank to keep the
   current key. Select the conversation and document models.
2. **Test connection** checks those candidate settings using one synthetic text
   request and one tiny synthetic image request. No customer information is
   sent. These requests can incur a small API charge. Testing does not save
   draft settings. Tests are limited to one per workspace per 30 seconds.
3. **Save settings** applies the key and models. Test the saved configuration
   afterward; the saved connection status applies only to that exact key and
   model pair. Concurrent changes require reloading before saving again.

Saved credentials use workspace-bound AES-256-GCM. HTTP responses contain only
the last four key characters, safe connection metadata and model names. The key
is not written to browser storage or audit records. Audit events record the
acting Owner, models, revision and whether a key was replaced. The browser
discards a draft key after saving or leaving the page. Provider responses are
not exposed in error messages.

The next conversation model invocation resolves the current settings. A model
invocation already running keeps its captured credential. Each document worker
batch also captures one extractor configuration; the next batch resolves the
current selection. Key rotation alone does not invalidate extracted document
results. Changing the extraction model changes the extractor recipe version;
completed structured results are not automatically reprocessed.

Replacing the key in Durbash **does not revoke the old key at OpenAI**. To rotate
an exposed key, create a fresh key in the OpenAI project, test and save it here,
then revoke the old key in OpenAI. Remove an obsolete fallback from server
configuration as part of that rotation. This implementation does not automate
OpenAI account key creation, revocation or billing management.

## Verification

The regression suite covers encryption and workspace binding, tenant isolation,
Owner authorization and stale permission rejection, concurrent save/test
handling, safe provider errors, rate limits, runtime key/model changes and UI
secret clearing. Run database tests against an isolated database with the current schema.
Connection status is a point-in-time access check, not continuous monitoring or
a guarantee of future quota availability.
