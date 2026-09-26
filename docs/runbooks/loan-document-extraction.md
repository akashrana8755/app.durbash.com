# Loan document extraction

Customer files received through WhatsApp stay attached to the correct lead. The extraction worker reads their contents for conversation context and advisor review. It never marks a document verified, approves a loan, or sends a WhatsApp message by itself.

Readable PDFs are processed locally first. Scanned PDFs and PNG/JPEG images can use the optional OpenAI fallback. The CRM shows **Received**, **Extraction complete** (or another extraction status), and **Not verified** independently.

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
3. A readable PDF uses native text extraction. If a PDF needs OCR, or the file is a supported image, the configured OpenAI adapter receives the bytes and returns structured text and labelled fields. PDF input includes page content; see OpenAI's [file input guide](https://developers.openai.com/api/docs/guides/file-inputs).
4. The worker stores the bounded result, source page numbers, raw field labels, provider/version, warnings and attempt status. Extraction does not overwrite CRM income or verification fields.
5. The CRM displays the result for review. The next customer message can use the completed extraction in conversation context. Completion alone does not send a follow-up reply.

The local backend polls every five seconds, with one nonoverlapping batch of up to five files. Jobs, attempt history and retry commands use the existing PostgreSQL database; original bytes remain in private file storage. No Redis or separate OCR database is required. Upload/download handling does not wait for an OCR request.

The worker defers discovery and publication while that contact has an active response lease. If an OCR request finishes during a reply, its result is cached privately and published after the reply completes, including after a worker restart. That publication does not change the workspace aggregate revision or trigger another OCR request.

Native PDF extraction adds **zero LLM calls**. A successful OpenAI fallback ordinarily adds **one OCR request per file and extractor version**, separate from ordinary conversation calls. Retries may add requests; they are not free repeats. The worker allows at most three attempts per job. A changed extractor configuration/version can create a new job for an unsuccessful file; successfully extracted files are not automatically reprocessed.

Gross income and net income retain their own document labels and values. Missing or ambiguous values remain missing or flagged for review. OpenAI and native extraction do not supply calibrated confidence scores: their values are `null`, so the UI does not invent percentages. Page references identify source locations, not proof that a value is correct.

Inputs are limited to 10 MiB. Native PDF inspection accepts up to 50 pages; the OpenAI fallback accepts up to 15 pages per file. Results are bounded to 100 fields, 100,000 text characters and 240,000 serialized bytes. Oversized or incomplete output is flagged instead of silently accepted as complete. Context and review text previews are limited to 12,000 characters; the full bounded result remains private in PostgreSQL. OpenAI requests use the fixed Responses endpoint, `store: false`, structured output and no tools.

## Review in Durbash

Open the lead or conversation and find **WhatsApp files**:

- **Received** means the original file was stored. Download it to check the source.
- **Extraction queued / Extracting** means a background job is waiting or running.
- **Extraction complete** means text was extracted; the separate **Not verified** badge still applies.
- **Extraction needs review** means content was incomplete or uncertain. Check the source or ask the customer for a clearer copy.
- **Extraction failed / unavailable** means the original remains available but extraction could not finish with the current input/settings.

Expand **Review extraction details** to see original field labels, values, page references, warnings and page text previews. **Technical details** contains the extractor version, attempt count and file SHA-256. These previews are bounded; download the original for a complete review.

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

Use fictional documents for smoke tests. Check a readable PDF first: one native extraction, separate receipt/verification states, visible source text, and no OCR call. With OpenAI explicitly enabled, check a scanned PDF/image: structured fields and page text, null confidence, and a separate OCR attempt. Confirm duplicate refreshes do not re-extract a completed version. Live results should be recorded separately from unit-test results.
