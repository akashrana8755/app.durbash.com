# Loan document extraction

Customer files received through WhatsApp stay attached to the correct lead. The extraction worker reads their contents for conversation context and advisor review. It never marks a document verified, approves a loan, or sends a WhatsApp message by itself.

Readable PDFs are transcribed locally first. With OpenAI enabled, one text-only request classifies those pages and extracts typed observations. Scanned PDFs and PNG/JPEG images combine OCR, classification and typed extraction in one OpenAI request. The CRM shows **Received**, **Extraction complete** (or another extraction status), and **Not verified** independently.

## Enable it

This implementation is wired into the local `loan-whap-server` runtime. The production persistence-only `loan-server` entrypoint does not start this worker.

Apply the database migrations using the application's normal migration procedure, including `0054_loan_document_extraction.sql`. Configure the local runtime's protected server environment, with private chat storage already enabled through `LOAN_DOCUMENT_STORAGE_DIR` and `WHAP_MEDIA_BASE_URL`:

```dotenv
LOAN_DOCUMENT_EXTRACTION_ENABLED=true
LOAN_DOCUMENT_OCR_PROVIDER=openai
ALLOW_LIVE_LLM=true
LOAN_DOCUMENT_OCR_MODEL=gpt-4.1-mini-2025-04-14
LOAN_DOCUMENT_OCR_TIMEOUT_MS=60000
```

Reuse the existing server-side `OPENAI_API_KEY`. Keep it in the protected environment or secret store used by the running kernel; do not put it in the browser, a `VITE_` variable, agent JSON, a source-controlled file, or a support screenshot. OpenAI documents environment-based API key setup in its [developer quickstart](https://developers.openai.com/api/docs/quickstart).

The pinned model above is the current application default. The model supports image input; see the official [GPT-4.1 mini reference](https://developers.openai.com/api/docs/models/gpt-4.1-mini). The server validates models against its approved pinned-model list. The OCR timeout accepts 1,000–120,000 ms and defaults to 60,000 ms.

Restart the local backend through its normal supervisor after changing these settings. This runbook does not change credentials, restart services, or enable paid calls automatically.

For local PDF extraction without OpenAI calls, set:

```dotenv
LOAN_DOCUMENT_EXTRACTION_ENABLED=true
LOAN_DOCUMENT_OCR_PROVIDER=disabled
```

Extraction is disabled when `LOAN_DOCUMENT_EXTRACTION_ENABLED` is absent or `false`. Configuring OpenAI while extraction is disabled is rejected. OpenAI also requires `ALLOW_LIVE_LLM=true` and a valid server key. No Google Cloud project or credentials are needed.

## What happens to a file

1. The response handler downloads the attachment to private storage and links its source message, contact, campaign and lead.
2. The worker discovers stored, assigned files and creates a job pinned to the source hash and extractor version. It leases the job before processing; repeated polling does not create another model call.
3. A readable PDF uses native text extraction and preserves that transcription unchanged. If OpenAI is enabled, it receives those pages as text for classification and typed extraction. If a PDF needs OCR, or the file is a supported image, the configured adapter receives the bytes and returns transcription plus typed extraction together. PDF input includes page content; see OpenAI's [file input guide](https://developers.openai.com/api/docs/guides/file-inputs).
4. The backend checks document types against content evidence and a predefined field registry. Mixed files contain separate page/section records; every page must be covered. Unsupported types, uncertain classification, ambiguous values and conflicts remain reviewable. A filename cannot establish the document type.
5. The worker stores the full bounded transcription, raw label/value pairs, and versioned `documentData` inside the existing private `loan.document_extraction_jobs.result` JSONB value. Each observation keeps its literal raw value, normalized value/type, currency and reporting period when explicitly supported, source page/excerpt, status and null confidence. The job already pins the result to the file SHA-256 and original contact, campaign and lead. Extraction does not overwrite CRM or verification fields.
6. The CRM displays those observations for review. Ordinary conversation context receives document metadata and compact typed observations, not the complete OCR text. Read-only document tools can fetch scoped structured fields directly from PostgreSQL or bounded matching source passages when needed. Completion alone does not send a follow-up reply.

The local backend polls every five seconds, with one nonoverlapping batch of up to five files. Jobs, attempt history and retry commands use the existing PostgreSQL database; original bytes remain in private file storage. No Redis or separate OCR database is required. Upload/download handling does not wait for an OCR request.

The worker defers discovery and publication while that contact has an active response lease. If an OCR request finishes during a reply, its result is cached privately and published after the reply completes, including after a worker restart. That publication does not change the workspace aggregate revision or trigger another OCR request.

With OpenAI disabled, native PDF transcription adds **zero LLM calls** and its structured classification is `other` / `NEEDS_REVIEW`; the backend does not guess a document type from a filename. With OpenAI enabled, readable PDFs ordinarily add **one text classification/extraction request**, and scans add **one combined OCR/classification/extraction request per file and extractor version**. These background requests are separate from ordinary conversation calls. Retries may add requests; they are not free repeats. The worker allows at most three attempts per job.

The structured recipe is `loan-extraction-v2`, with `documentData.schemaVersion = loan-document-data-v1`. Historical successful results missing that schema are discovered for a one-time upgrade when the current engine supports it. Before upgrading, the worker rereads and verifies the original file bytes. It can then reuse an earlier successful transcription only when its file hash, contact, lead and campaign match, passing those pages to `structureExisting` instead of doing OCR again. The earlier result and attempts remain intact. Repeated polling does not repeat the same version, and a successful result already carrying the current structured schema is not automatically reprocessed. A changed recipe can still create a new job for an unsuccessful file.

The field registry supports salary slips (employee/employer, pay period, gross/net salary, deductions), bank statements (holder, bank, masked account number, statement period, balances and explicitly labelled salary credits), identity documents (name, date of birth, address, type), and property documents (property address, parties, dates and stated value). Unknown types are `other` and need review. Recognition currently checks conservative English/Hindi content signals; unsupported layouts/languages may require review rather than automatic classification.

Gross income and net income retain their own document labels and values. Missing or ambiguous values remain missing or flagged for review. OpenAI and native extraction do not supply calibrated confidence scores: their values are `null`, so the UI does not invent percentages. Money is stored as exact decimal strings without annualization, averages or arithmetic inference. Currency and period are retained only when the cited text supports them. Ambiguous dates remain literal and marked ambiguous. Conflicting values for the same field/period remain separate and flagged. Identity numbers are not typed fields; bank account values are normalized to a masked form, while the original private text remains available to authorized reviewers. Page references identify source locations, not proof that a value is correct.

Inputs are limited to 10 MiB. Native PDF inspection accepts up to 50 pages; the OpenAI fallback accepts up to 15 pages per file. Results are bounded to 100 fields, 100,000 text characters and 240,000 serialized bytes. Oversized or incomplete output is flagged instead of silently accepted as complete. Advisor page-text previews are limited to 12,000 characters; the full bounded result remains private in PostgreSQL. Ordinary conversation context does not receive those page previews. Structured-field reads use database lookups, while document-text search is a bounded, lead-scoped fallback; it is separate from shared campaign knowledge retrieval. OpenAI requests use the fixed Responses endpoint, `store: false`, structured output and no tools.

## Review in Durbash

Open the lead or conversation and find **WhatsApp files**:

- **Received** means the original file was stored. Download it to check the source.
- **Extraction queued / Extracting** means a background job is waiting or running.
- **Extraction complete** means text was extracted; the separate **Not verified** badge still applies.
- **Extraction needs review** means content was incomplete or uncertain. Check the source or ask the customer for a clearer copy.
- **Extraction failed / unavailable** means the original remains available but extraction could not finish with the current input/settings.

Expand **Review extraction details** to see document sections and types, typed observations with exact currency/period, missing fields, ambiguity/conflict indicators, source excerpts/pages, original labels and page text previews. Every extracted observation remains unverified. **Technical details** contains the extractor version, attempt count and file SHA-256. These previews are bounded; download the original for a complete review.

The panel polls active extraction jobs while visible. Newly received or downloading files get a bounded discovery grace period of one minute. It stops polling on completion, errors, a contact change, or when no job appears within that grace period. Hidden tabs pause periodic requests. Use **Refresh files** if the worker starts later or configuration changes.

**Retry extraction** appears only when the server permits a retry for a failed, unsupported or needs-review job. It requires a human owner/operator with the existing `loan:write` permission and submits an idempotent command plus the expected file hash. A successful extraction cannot be retried through this action. Transient provider errors can retry automatically with backoff; a needs-review result waits for a human decision. Never use a retry as evidence that a document was verified.

## Troubleshooting

| Result                                        | Action                                                                                                                                                                     |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extraction not started                        | Confirm extraction is enabled and the worker is running. Wait for discovery, then refresh. Unassigned files need attachment to the correct active lead first.              |
| Provider not configured                       | Native extraction could not read the document. Enable the OpenAI fallback, or ask for a readable PDF.                                                                      |
| Provider authentication/rejection             | Check the server key, permitted model and project access; keep credential values out of logs and screenshots.                                                              |
| Rate limited / timeout / provider unavailable | Allow bounded retries to finish. If the job remains terminal and retry is available, retry after resolving the provider issue.                                             |
| Encrypted, malformed or oversized document    | Request an unencrypted, valid file within the application's attachment limits. Retrying identical unsupported bytes will not repair them.                                  |
| Needs review / uncertain fields               | Review the original, distinguish gross from net amounts, and request clarification when needed. Extraction cannot certify authenticity.                                    |
| File or extraction changed                    | Refresh the lead before retrying. The source hash and current assignment are checked by the server.                                                                        |
| CRM unchanged after extraction                | Expected: extraction itself does not auto-fill or verify CRM facts. Relevant facts can be considered during the next conversation turn and existing guarded tool workflow. |

Use fictional documents for smoke tests. Check a readable PDF first: native transcription, separate receipt/verification states, and preserved source text. With OpenAI disabled it should make no cloud call and classification should need review. With OpenAI explicitly enabled, a readable PDF should make one text classification request; a scanned PDF/image should make one combined OCR/classification request. Check typed fields, page evidence and null confidence. Confirm duplicate refreshes do not re-extract a completed version. Live results should be recorded separately from unit-test results.
