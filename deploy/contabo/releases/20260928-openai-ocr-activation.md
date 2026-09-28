# OpenAI connection and OCR activation — 2026-09-28

After the Owner saved the production API key, the server's OpenAI access was
enabled and the existing Owner connection test passed at 03:06:33 UTC. Both
the text request and synthetic-image request passed using the saved conversation
and document models, `gpt-4.1-mini-2025-04-14`. No customer information was sent
by this test, and no API key was copied into source or command output.

Release `20260928-c032513`, commit
`c032513124a884e5f13a6df2781c0e17681cc891`, removes OCR's production startup
dependency on the WhatsApp runtime. It requires authenticated staff mode,
private files and an independent automation identity; startup validates that
identity's service membership. Customer reply and transport controls retain
their previous behavior. Forty-nine focused tests, typecheck, lint, formatting,
architecture checks and an independent review passed before deployment.

The production settings now enable:

- `ALLOW_LIVE_LLM=true`
- `LOAN_DOCUMENT_EXTRACTION_ENABLED=true`
- `LOAN_DOCUMENT_OCR_PROVIDER=openai`

`LOAN_WHATSAPP_CLOUD_ENABLED`, `LOAN_WHATSAPP_CLOUD_ALLOW_LIVE` and
`LOAN_RESPONSE_ENABLED` remain false. OpenAI is connected; automatic customer
replies still await WhatsApp activation. OCR handles lead-document extraction
jobs independently. This change does not add OCR to Library/reference uploads.

API, worker and web images were built from committed source and deployed to
the existing stack. Schema remains 62; no migration was needed. All four
containers became healthy, online preflight passed, and the monitor passed with
only its expected provider-managed backup warning. The saved provider test
remained successful after restart. Startup logs contained no API errors or
extraction-worker failure events in the inspected window.

The previous images and protected configuration remain available for recovery.
Build/preflight/monitor results, `before-ocr.env`, a protected deployed
configuration snapshot and sanitized `activation-evidence.json` are under
`/opt/durbash-loan/releases/20260928-c032513`. Initial activation configuration
and provider-test evidence are under
`/opt/durbash-loan/releases/20260928-ai-activation`.

Verification establishes model connectivity and enabled worker startup. A real
lead-document extraction job and end-to-end customer reply were not exercised
in production during this activation; no demonstration leads or attachments
were created. Complete those checks with the planned live-channel acceptance.
