# Reviewed document-to-Q&A knowledge

The loan application's **Database** page connects to its authenticated API and PostgreSQL. It stores uploaded document bytes, extracted passages, Q&A drafts, review decisions, and version history. The existing Library/campaign handouts remain separate from this reference-knowledge workflow.

## Local setup

1. Stop older API/worker processes before upgrading. Configure PostgreSQL with the repository bootstrap roles and pgvector extension, then run `pnpm db:migrate` and `pnpm db:seed`. Schema version 40 includes `0039_curated_knowledge_qa.sql` and `0040_knowledge_publication_worker_scope.sql`, and requires matching API and worker binaries.
2. Run the API and publication worker (`pnpm dev:kernel` runs both in local development) and start the harness with `pnpm dev:harness`.
3. Connect through the loan workspace's **Workspace access token** form. Database reuses the same tab session (`durbash.loan-access-token`); it has no separate login, legacy token fallback, or `VITE_DEV_TOKEN` fallback. The Vite proxy forwards `/api` to `VITE_PROXY_TARGET`, defaulting to `http://127.0.0.1:3000`.
4. Create a collection, upload a reference document, review Q&A, publish approved answers, then assign the collection to an actual kernel agent. Uploaded loan-UI agent JSON records are not registered runtime agents.

Reads require `knowledge:read`; writes require `knowledge:write`. Agent knowledge assignment additionally requires an owner membership. Tenant identity comes from the authenticated actor, never a request parameter. New tables use forced PostgreSQL row-level security, tenant-first keys and references, and restricted runtime roles.

## Contabo release

The dedicated production API is hardwired to local extractive generation. Its
`knowledge-worker` companion processes publication jobs only, using a distinct
SERVICE identity with `job:execute`. `bootstrap-knowledge.sql` adds knowledge
read/write permissions to the existing loan operator and registers the worker
specified by `LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID`. It grants no owner membership;
runtime-agent collection assignment remains an owner-only operation. Start all
three services with `docker compose up -d --wait api knowledge-worker web`.
See the [Contabo runbook](../../deploy/contabo/README.md) for migration, backup,
and rollback steps. The PostgreSQL backup includes reference uploads and their
review/publication records; Library and applicant-file bytes remain unsupported.

## Generation modes

In the guarded development kernel, the default `KNOWLEDGE_QA_PROVIDER=extractive` creates **local extractive drafts**, visibly labelled in the UI. It makes no model request. It is useful for verifying ingestion and review, but its question wording is simpler than AI generation. Manual FAQ input preserves the supplied questions and answers.

To evaluate AI-generated questions in the guarded development kernel, run the
API and worker as separate processes and configure the **API process**. These
options do not enable OpenAI generation in the dedicated Contabo API:

```dotenv
KNOWLEDGE_QA_PROVIDER=openai
KERNEL_PROCESS_MODE=api
KNOWLEDGE_QA_DATA_EGRESS_ACKNOWLEDGED=true
KNOWLEDGE_QA_OPENAI_API_KEY=<dedicated-project-key>
KNOWLEDGE_QA_MODEL=gpt-4.1-mini-2025-04-14
KNOWLEDGE_QA_TIMEOUT_MS=25000
```

Start a separate worker with `KERNEL_PROCESS_MODE=worker pnpm dev:kernel` and
its worker database configuration. Combined `all` mode is supported only for
local extractive generation; AI generation requires process isolation so the
publication worker does not retain the generation credential.

This is a separate configuration from the conversation model. It does not enable live agent replies. Uploaded reference passages are sent to the configured OpenAI Responses adapter; `store:false` is used. The adapter uses a fixed endpoint, pinned supported model, bounded structured output, no tools, and no automatic provider retries. Never place its credential in a `VITE_*` variable. The request format follows the official [Structured Outputs documentation](https://developers.openai.com/api/docs/guides/structured-outputs).

AI output must cite an exact passage and return answers grounded in source excerpts. Invalid or unsupported output fails generation; it does not fall back silently to local drafts. Human reviewers can edit wording and must verify that edited answers still match the displayed source evidence.

## Review and publication

- Supported inputs: UTF-8 text, Markdown, text PDFs, and manual FAQ. Maximum uploaded artifact size is 512 KiB. Scanned/image-only PDFs need external OCR first. Existing PDF page and extraction limits still apply. AI generation supports up to 128,000 extracted characters and bounded Q&A output; split larger sources.
- Upload persists the original bytes before bounded generation runs outside a database transaction. A failed source can be retried. A crashed attempt can be reclaimed after its processing lease expires; retries use a new token so stale attempts cannot overwrite newer work.
- Draft, approved, and rejected entries remain separate from searchable knowledge. Review writes use an expected revision to avoid overwriting another reviewer's edits. Each entry keeps exact source quotes and page/line locations.
- Publication rejects matching questions with different approved answers within a version or across sources in the same collection, product, lender, language and overlapping effective period. Review the conflicting drafts or replace the outdated source. This conservative check does not detect every contradiction expressed using different wording.
- **Publish** submits only approved answers to the existing durable ingestion queue. `PUBLISHING` means the worker has not completed activation. The UI derives `PUBLISHED` from the ingestion record and current source pointer.
- If publication exhausts the worker retries, upload a replacement version and publish its reviewed answers. Published/submitted versions remain immutable; the generation retry action applies only to a failed or expired generation attempt.
- Replacing a file creates a new draft. The existing published source remains searchable until the worker atomically activates the replacement. Published Q&A and source evidence are immutable. Product, lender, language, title, and effective dates belong to the source; create a new source to change them.
- Approved answers and original source/version/page references are included in the published FAQ corpus. Original excerpts remain available in the review and test screens; full chunks are not appended to published answers, because a chunk can contain a rejected sibling Q&A. Conversation retrieval continues through the existing PostgreSQL full-text/pgvector pipeline and agent collection assignments. The existing 96-dimensional deterministic embeddings remain a development implementation; this change does not introduce production semantic embeddings.
- Collection assignments can be revoked without deleting retrieval history. Revoked assignments are excluded from both lexical and hybrid conversation retrieval.

## Test knowledge

The collection test panel previews published approved Q&A with evidence and optional product, lender, and language filters. It combines PostgreSQL full-text matching with vector search over retained source evidence, using the kernel’s deterministic embedding provider and reciprocal rank fusion. It honors source effective dates and reports missing evidence or conflicting matches explicitly. Conflict detection catches matching questions with differing answers; it is not a general contradiction detector. It does not synthesize a new model answer or send a WhatsApp message. It is an administrator's collection preview; actual conversations also enforce the agent's collection assignments. Product/lender/language selectors currently scope this test panel. Runtime conversations use collection assignment scope, so assign lender/product-specific collections when those boundaries are required; automatic selection from loan application fields is not part of this slice.

Upload lender policies, product descriptions, document checklists and agency FAQs. Applicant-specific identity, income and bank documents belong with their application records, rather than a shared reference collection. Internal knowledge approval is independent of Meta's WhatsApp template approval.

## Boundaries

Draft generation is a bounded API operation with durable draft state and manual retry, rather than a background generation worker. Publication uses the durable queue, processed by the dedicated publication worker on Contabo. Live provider quality/cost must be evaluated with representative approved reference documents before enabling AI generation in an operating agency. The broader kernel's production/ingress restrictions remain in force; the dedicated production API exposes the loan and curated-knowledge routes.

The source list returns the newest 200 documents per collection. Document detail
returns its latest 20 versions plus the currently published version; older
history remains stored. Test questions are limited to 512 characters, and
reviewed answers to 4,000 characters. OCR, learned multilingual embeddings,
and automatic loan-application context filters remain future work.
