# Loan tools and local response runtime

The local Whap runtime can now build context, obtain a structured response proposal, execute supported CRM actions, and send a confirmed reply to the simulator. It is opt-in: without `LOAN_RESPONSE_ENABLED=true`, the default remains context construction only. Neither mode is a production WhatsApp Cloud API integration.

The Context Engine remains a read/composition module. The response runtime calls the model, validates its output, controls execution, and records delivery. Agent JSON supplies conversation instructions; it cannot register code, define executable tools, select a tenant, or change a lead's campaign.

## Supported actions

| Tool                           | Implemented behavior and limits                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_customer_document_fields` | Reads explicitly requested canonical field keys from the server-selected lead; at least one key is required. Reuse fields already visible in context. Results include document type, period, page evidence, missing fields and conflicts. Optional attachment ID narrows that lead only; no tenant/contact/lead selector is accepted. |
| `search_customer_documents`    | Retrieves bounded exact page excerpts from the active lead's stored OCR for questions outside structured fields. Deterministic private text search, not shared campaign RAG.                                                                                                                                                          |
| `send_document`                | Sends one approved campaign handout requested in the current customer message. The document must be listed in the supplied context; its caption is delivered with the file instead of a separate text reply. Private applicant files and arbitrary URLs are excluded.                                                                 |
| `update_contact_details`       | Patches permitted name, email, city, state, language, occupation and employer fields. Phone identity, ownership and consent cannot be patched through this tool.                                                                                                                                                                      |
| `update_lead_details`          | Patches amount and applicable loan details, including income, EMI, purpose, tenure and product-specific fields. Other-product fields are rejected. Customer-reported values are not marked verified.                                                                                                                                  |
| `change_funnel_stage`          | Keeps the current stage or advances one position in the assigned funnel. Supported targets stop at `Under review`. Submission/review require a positive amount, customer name, and a nonempty document checklist whose entries are received and verified. Approval and disbursement are excluded.                                     |
| `set_next_action`              | Records the next action. An explicit future ISO timestamp creates or updates the current tool-created callback task for the active lead; `null` records only the description. A task does not itself schedule an outbound message.                                                                                                    |
| `classify_lead_document`       | Classifies an existing `READY` attachment owned by the current lead/campaign. It may match exactly one existing checklist item and mark it received. It never sets verification or transfers ownership.                                                                                                                               |
| `save_conversation_summary`    | Writes a new immutable summary version covering the admitted incoming message, with scoped segments and supporting message IDs. Coverage and the prior summary version are checked.                                                                                                                                                   |
| `handoff_to_advisor`           | Assigns the campaign's advisor owner and records a human-takeover note. Further automatic conversation processing is suppressed.                                                                                                                                                                                                      |
| `record_contact_opt_out`       | Records an explicit stop request as `Opted out`; automated replying is suppressed. Negative sentiment alone is not an opt-out instruction.                                                                                                                                                                                            |
| `close_lead`                   | Records `Withdrawn` or `Not interested`, the reason and lifecycle history. The funnel must support `Closed`. It cannot record approval, disbursement or lender rejection.                                                                                                                                                             |

The model proposes intent, sentiment, a reply draft and at most twelve actions. Each action has a unique ID, a server-defined tool name, validated arguments, and message/attachment evidence IDs. The implementation uses structured JSON action proposals, then invokes the backend registry; the provider is not allowed to run tools directly. Unknown arguments, identifiers supplied as authority, arbitrary tool names and invalid values are rejected without coercion.

The OpenAI wire format uses one required nullable slot per tool. A null slot means no action; a populated slot carries the matching tool name, permitted arguments and evidence. The adapter assigns a unique round-specific action ID, then validates the usual backend action array. Document classification without attachment evidence, tools already applied in the first round, and both document read tools in the second round are null-only. This prevents duplicate tool proposals structurally; the backend contract and permissions remain unchanged. Complete all-null CRM field patches are treated as no-ops only after their original shape and evidence pass validation.

The server derives contact, campaign, lead and agent identity from the persisted admission. It checks current membership, permissions, contact/lead ownership, active binding, CRM revision, summary version, source evidence and processing lease. A batch is planned and committed atomically: a rejected action prevents the batch's business mutations. Rejections are auditable and prevent release of the first draft. A conditional second model round can correct a rejected batch or return a clarification instead. Successful handoff, opt-out and closure suppress automation immediately; they do not trigger a second call.

The model adapter completes a summary action's aggregate evidence list from the message IDs already supplied in its individual segments. This resolves a redundant-field omission without another model call. Every resulting ID still passes the existing context and backend validators; unknown IDs, excessive evidence, unsupported tools and cross-scope references remain rejected.

Summary maintenance is required once eight inbound/outbound messages remain uncovered by the saved summary, including the current input. Notes and already summarized messages in the recent window do not count. The model's summary slot becomes mandatory for that turn, while a summary already applied in round one cannot be repeated. Model-generated cumulative summary segments are limited to 8 KiB including their persisted scope identifiers and evidence. They retain relevant facts, corrections, conflicts and pending work rather than copying greetings or whole replies. The summary watermark advances only when the normal validated tool batch commits; all uncovered messages remain available until then. Tools-disabled and topic-clarification turns do not attempt summary writes.

The provider schema shares message-ID definitions across summary and reply evidence instead of repeating the same lists. This reduces request size without changing the permitted evidence, truncating messages or increasing the input limit. The final provider input, including repair or continuation instructions, still has to fit the configured bound.

Handoff sends one server-written confirmation through the existing durable response outbox before future automated replies remain paused. The receipt is allowed only while the exact control note created by that successful tool is still current; a newer takeover/return-to-AI, opt-out or lead closure cancels it. Delivery retries do not duplicate the receipt. Returning to AI preserves conversation history but supersedes previous handoff requests: all customer-message evidence cited for a new handoff must be newer than the latest AI resume. Otherwise the whole batch rejects with `HANDOFF_EVIDENCE_BEFORE_AI_RESUME`, allowing the normal second model round to respond to the current input.

## Turn flow and retries

```text
Signed Whap input
  -> save/deduplicate message and admission identity
  -> retrieve and privately store media, when configured
  -> claim the contact's ordered response turn
  -> build CRM + agent + history + summary + RAG + attachment context
  -> generate and validate intent/sentiment/reply/actions
  -> persist the proposal before executing actions
  -> validate and commit the first tool batch
  -> if required: rebuild context, call model with confirmed tool results
  -> validate and commit any final proposed actions (maximum second round)
  -> recheck permissions, scope and source freshness
  -> persist a send intent, send to local Whap, save outbound transcript
```

The final knowledge gate holds campaign-scoped shared publication, collection and source locks through tool execution or the bounded send transaction. Knowledge validity windows are checked at that gate; time itself is not frozen during network delivery.

Choose the lookup by the requested fact, not the document type. Questions about narrative notes, clauses, conditions, deadlines, fees or codes outside predefined field keys use text search immediately. Field results cover only selected structured observations, even with `FOUND` and `truncated:false`; passage results cover only matching excerpts. Neither result proves the original document lacks an omitted fact.

A document lookup runs in the first tool batch and requires the final model round to use its results. That first batch may also save the independent conversation summary; other mutations cannot accompany a read and reject atomically with `DOCUMENT_READ_REQUIRES_SEPARATE_ROUND`. Dependent CRM/funnel actions run after the read in round two. Reads are prohibited in round two, so no third lookup loop is possible. Each read returns at most three documents and 4 KiB of JSON; text results include at most three bounded page excerpts per document. Omitted results are marked `truncated`, and an empty/truncated result never proves a fact absent.

A reply with no actions, or only a successful summary update or document send, uses one logical model round. Any rejected batch or successful customer-facing action (CRM, stage, callback or document classification) triggers a second call with refreshed context, the previous proposal and correlated tool results. The second round can revise the reply, correct rejected actions or propose a still-required tool. It cannot repeat any tool already applied in the first round, even with another action ID. There is no third model round: a rejected second batch withholds the reply. Each batch is atomic independently; successful first-round changes remain committed if the second round fails. A `BLOCKED` context sends nothing. A `NEEDS_CLARIFICATION` context uses a fixed clarification reply with no model call and no CRM tools. The local demonstration provider also makes no external model call; it returns a clearly labelled test acknowledgement and no actions. Business-action integration tests inject scripted proposals into the same executor.

Both proposals, post-tool context and per-round execution results are persisted and reused on retries. The four-minute contact and admission leases accommodate two logical model rounds of up to 60 seconds each plus processing overhead. An interrupted or failed model request can be retried for the same logical round; “two rounds” is not a claim that failed network attempts or pre-action source rebuilds can never issue extra provider requests. A failed second request never reruns the saved first proposal or its committed tools. A duplicate inbound does not repeat committed CRM changes or successful outbound messages. Per-contact leases serialize turns, and an unfinished earlier turn blocks a later turn from overtaking it. Retryable handler errors return non-success so the same provider event can be retried; there is no new autonomous recovery worker.

Within each logical round, a completed JSON response that fails the proposal contract can be regenerated once with fixed server correction guidance. No invalid proposal is executed or sent, and the rejected content is not repeated in the prompt. Both attempts share the configured per-round timeout and the same 128,000-byte UTF-8 local input bound. Successful replies normally use one or two provider requests; format repair can increase that to at most four requests across the two rounds. Refusals, incomplete responses, provider HTTP failures, timeouts and invalid input do not trigger this automatic format repair. Exhausted repairs remain a failed admission for the normal same-event recovery flow; there is no unbounded loop or third tool round.

When CRM, summary, attachment or knowledge evidence changes before actions commit, the stale attempt is archived and the saved turn can rebuild on retry. Repeated source changes are capped at three archived attempts, after which the turn is suppressed for inspection. A changed campaign binding never reassigns the old turn to the new campaign. A second call uses fresh context only when its CRM and summary versions match the confirmed first-round result; unrelated intervening edits suppress the turn. If actions already committed and sources then change, the reply is withheld with `SOURCE_CHANGED_AFTER_ACTIONS`; committed actions are not repeated or silently rolled back.

If a send may have reached Whap but acknowledgement or the database commit is uncertain, the outbox becomes `UNKNOWN`. The runtime does not automatically resend it. This avoids claiming exactly-once delivery across an external provider boundary. The unresolved turn blocks later automated replies for that contact until an owner reconciles it.

## Local configuration

Use the dedicated `loan-whap-server` entrypoint, `NODE_ENV=development` or `test`, a loopback application listener and PostgreSQL database, a configured receiving account, a fixture contact and an explicitly active campaign lead. The agent must have valid uploaded JSON. Apply repository migrations through **0055**, matching `KERNEL_MIGRATION_VERSION=55`. See [local Whap setup](../../apps/kernel/src/loan-whatsapp/WHAP.md) for base authentication, receiving-account mapping and simulator startup; use the schema version specified here for this implementation.

The operator membership needs `loan:read` and `loan:write`; RAG also requires `knowledge:read`. Keep `LOAN_WORKSPACE_ID`, `LOAN_PRINCIPAL_ID`, `LOAN_ACCESS_TOKEN_SHA256`, `LOAN_ACCESS_TOKEN_EXPIRES_AT`, `DATABASE_URL`, `WHAP_WEBHOOK_SECRET` and `WHAP_ACCOUNTS_JSON` in the protected server environment. Never use production credentials in these tests. The entrypoint does not automatically load `.env`.

For a no-egress wiring check, add:

```sh
export LOAN_RESPONSE_ENABLED=true
export LOAN_RESPONSE_PROVIDER=local
pnpm --filter @durbash/kernel dev:loan-whap
```

This deliberately does not simulate loan reasoning or CRM updates. To use the implemented OpenAI adapter, explicitly configure the following in the server environment instead:

```sh
export LOAN_RESPONSE_ENABLED=true
export LOAN_RESPONSE_PROVIDER=openai
export ALLOW_LIVE_LLM=true
export LOAN_RESPONSE_MODEL=gpt-4.1-mini-2025-04-14
export LOAN_RESPONSE_TIMEOUT_MS=45000
# Supply OPENAI_API_KEY through your protected server environment.
```

The current code allowlist contains `gpt-4.1-2025-04-14` and `gpt-4.1-mini-2025-04-14`; these are implementation compatibility identifiers, not a claim that they are the newest models. The adapter sends the prepared customer context to the configured provider using a bounded stateless Responses request, `store:false`, and at most 8,192 output tokens. Provider output still must pass the backend schema and evidence checks. Credentials are never browser/Vite settings. Live mode requires a valid key and explicit opt-in. Provider adapter tests use synthetic HTTP responses; the local home-loan fixture has also been exercised through real model requests and confirmed Whap delivery.

## Chat documents and pending assignment

Enable private document processing in the Durbash server with both settings:

```sh
export LOAN_DOCUMENT_STORAGE_DIR=/private/tmp/durbash-loan-private-files
export WHAP_MEDIA_BASE_URL=http://127.0.0.1:3311
```

Use an absolute, private directory outside static/public assets. The directory must resolve without symlink traversal and have mode 0700; stored files use 0600. The example is temporary local storage, not a production retention policy.

In the separate Whap UI server environment, set `WHAP_MEDIA_WEBHOOK_URL=http://127.0.0.1:3319/webhooks/loan-whatsapp/whap` and `WHAP_MEDIA_WEBHOOK_SECRET` to the same secret used by Durbash, then run `pnpm dev:whap-ui`. The secret stays server-side. This signed native bridge is needed because the pinned upstream simulator emits only text. Without the bridge, the UI's original standalone attachment mode sends a text notice; text URLs are never ingested as customer documents. See [Whap UI setup](../../scripts/whap-ui/README.md).

PDF, JPEG and PNG files are limited to 10 MiB. The backend validates content signatures, bounded download and the signed digest, then stores file metadata in the existing PostgreSQL database. File receipt is separate from classification and verification. Opt-in background extraction parses readable PDFs locally and uses OpenAI for scans/photos. Ordinary context contains a document catalogue and at most 4 KiB of typed field observations across attachments; original pages, full OCR text, preview and generic raw fields are excluded. The full extraction remains in private PostgreSQL. Structured fields are retrieved directly from the stored JSONB when required; page passages enter only the requested read-tool continuation. Source SHA, active lead, contact, campaign, admission watermark and extraction status constrain reads. Matching fields from different documents with the same period/currency and different values are marked as conflicts before result limiting. Incomplete/review extractions may be inspected for clarification but cannot supply automatic CRM evidence. Each read result is durably correlated to its applied action; retries reuse it, and changing the source hash before dependent CRM actions fails closed. See the [extraction runbook](loan-document-extraction.md) for configuration, status and retry handling. Customer documents never become shared campaign RAG sources.

Document-backed contact/lead updates can populate missing values, but a different existing CRM value rejects the batch with `DOCUMENT_VALUE_CONFLICT`. The continuation asks the customer or advisor to clarify. Gross salary, net pay, statement credits, currency and payment period must remain distinct. A confirmed customer correction can use its own message evidence; extraction never verifies the document or approves a loan.

The file remains associated with the original admitted lead even if the active campaign changes during download. Missing active scope, a quoted old topic or a conflicting loan-product caption leaves it `PENDING_ASSIGNMENT`. The CRM's document panel exposes pending files for explicit human resolution; a model cannot assign them to a different lead.

All document endpoints use the existing bearer authentication and tenant scope:

| Method and path                                     | Purpose                                                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/loan-documents/leads/:leadId`          | Attachment metadata for the lead; requires `loan:read`.                                                          |
| `GET /api/v1/loan-documents/contacts/:contactId`    | Contact attachments plus `activeBinding: {leadId,campaignId,bindingVersion}` or `null`; includes pending files.  |
| `GET /api/v1/loan-documents/:attachmentId/download` | Private download with `no-store`, forced attachment disposition and `nosniff`.                                   |
| `POST /api/v1/loan-documents/:attachmentId/assign`  | Explicit HUMAN OWNER/OPERATOR resolution with `loan:write`; body is `{commandId,expectedBindingVersion,reason}`. |

Assignment derives the destination from the same contact's current active lead. It requires a successfully stored pending file and matching binding version; it rejects webhook callers and arbitrary target fields. It is idempotent, audited, and cannot retarget an already assigned file. Original message/admission provenance is preserved.

## Audit and uncertain delivery

All records remain tenant-scoped in the existing PostgreSQL database:

- `loan.tool_executions` stores each immutable batch result, uniquely keyed by admission and round (1 or 2), including private bounded `documentReads` snapshots; `loan.tool_audit` stores action evidence and changed values, including rejections.
- `loan.crm_field_sources` distinguishes customer-message and actual document-extraction provenance. These are source labels, not verification.
- `loan.context_summaries` stores versioned summary coverage; the last eight messages remain an indexed transcript query.
- `loan.response_turns`, `loan.response_attempts` and `loan.response_contact_locks` store private context/proposal state, source-rebuild attempts and ordered processing leases.
- `loan.response_outbox` stores one send intent per turn; `loan.response_reconciliations` records explicit owner decisions.
- `loan.lead_attachments` and `loan.attachment_assignments` store file provenance and human assignment audit.
- `loan.document_extraction_jobs`, `loan.document_extraction_attempts` and `loan.document_extraction_retries` persist private extraction results, lease recovery and idempotent retry commands.

Context build traces remain redacted, but response snapshots and tool audit values contain customer information. They are private application data, not safe public diagnostic logs.

`GET /api/v1/loan-responses/:turnId` requires `loan:read` and returns status, reason, final intent/sentiment, final tool result, `initialToolResult`, `continuationResult`, `continuationReason`, `modelRounds` (validated model outputs), delivery status and provider message ID. First-round context and output remain separately stored for audit; they are not overwritten with round two. For `UNKNOWN`, inspect the local provider history before taking an owner action:

```text
POST /api/v1/loan-responses/:turnId/reconcile
Authorization: Bearer <owner token>

{
  "reconciliationId": "<new UUID, retained for retries>",
  "outcome": "CONFIRMED_SENT",
  "providerMessageId": "<observed provider message ID>",
  "reason": "Confirmed the original send in local provider history."
}
```

`CONFIRMED_SENT` requires the observed provider ID and records the original outbound message as sent. `CANCELLED` requires a reason, omits the provider ID, suppresses the turn and releases the conversation. Neither operation sends another message. Identical reconciliation retries are safe; conflicting command replays are rejected. Do not turn an uncertain send into a retry by editing database status manually.

## Verification and remaining work

Focused units live in `src/loan-tools`, `src/loan-response`, `src/loan-documents` and the Whap boundary suites. Database coverage includes:

```sh
pnpm --filter @durbash/kernel exec vitest run \
  --config vitest.integration.config.ts \
  src/composition/postgres-loan-tool-service.integration.test.ts \
  src/composition/postgres-loan-document-service.integration.test.ts \
  src/loan-response/runtime.integration.test.ts \
  src/loan-response/continuation.integration.test.ts
node --test scripts/whap-ui/*.test.mjs
```

Set `TEST_DATABASE_URL`, `TEST_WORKER_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL` to an isolated migrated test database first. The suites cover tenant boundaries, atomic rejected batches, evidence and scope checks, summary coverage, replay/lease fencing, source changes, uncertain sends, private media, explicit assignment and the actual local upload bridge. The separate local runtime includes a follow-up scheduler and opt-in document extraction. Production WhatsApp delivery and automatic document verification remain outside this implementation.
