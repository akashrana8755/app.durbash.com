# Phase 10 governed Knowledge ingestion runbook

## Purpose and boundary

Phase 10 adds a tenant-scoped asynchronous path that publishes complete source
versions into the Phase 9 hybrid Knowledge corpus. It supports local `TEXT`,
`MARKDOWN`, `PDF`, and `MANUAL_FAQ` artifacts, preserves structured
provenance, creates exact-model embeddings, and switches one explicit current
version only after every output is complete.

This runbook does not authorize a remote URL fetch, crawler, archive extractor,
OCR, hosted parser, hosted embedding provider, customer-data egress,
production object store, retrieval cache, ANN index, or production boot. Raw
artifacts currently live in bounded PostgreSQL `bytea` rows. The deterministic
embedding provider and PDF parser perform no network I/O.

The version and capacity contract is:

| Component or limit        | Value                             |
| ------------------------- | --------------------------------- |
| Ingestion pipeline        | `phase10-governed-ingestion-v1`   |
| Text extractor            | `phase10-text-extractor-v1`       |
| Markdown extractor        | `phase10-markdown-extractor-v1`   |
| PDF extractor             | `pdfjs-6.3.289-v1`                |
| Manual FAQ extractor      | `phase10-manual-faq-extractor-v1` |
| Normalizer                | `phase10-nfkc-normalizer-v1`      |
| Chunker                   | `phase10-structural-chunker-v1`   |
| Embedding model           | `durbash-local-hash-embedding-v1` |
| Embedding dimensions      | `96`                              |
| Artifact maximum          | 524,288 bytes                     |
| PDF page maximum          | 100                               |
| Extracted text maximum    | 1,048,576 characters              |
| Extracted section maximum | 4,096                             |
| Chunk maximum             | 512                               |
| Manual FAQ maximum        | 256 entries                       |
| HTTP request body         | 1,048,576 bytes                   |
| Durable job timeout       | 30 seconds                        |
| Required schema           | 35                                |

`HTTP_BODY_LIMIT_BYTES=1048576` is the required Phase 10 local setting and its
configuration default. It leaves room for a maximum-size raw PDF after base64
encoding plus the closed JSON envelope. A lower value rejects artifacts that
are valid under the 512 KiB domain limit; a higher value does not raise that
domain limit. Keep the documented default unless the HTTP contract and every
downstream bound are reviewed together.

Do not silently raise one bound. The HTTP contract, domain pipeline,
database checks, worker timeout/capacity assumptions, tests, and threat model
must move together in a reviewed version.

## Lifecycle

```text
API transaction          Begin fenced transaction   Processor (no transaction)   Publish fenced transaction
-----------------------  -------------------------  ---------------------------  ----------------------------
authorize membership    assert lease/time          extract by source type       reassert lease/time
store source/artifact    mark PROCESSING            normalize and chunk          validate exact output identity
create DRAFT version     load immutable artifact    count prompt-like patterns   write chunks and embeddings
create QUEUED run/job    return bytes, then commit  embed every chunk            archive previous current version
append audit/events      no long-lived lock         retain bounded diagnostics   switch pointer/generation; READY
```

`knowledge.begin_ingestion`, `knowledge.publish_ingestion`, and
`knowledge.fail_ingestion` are worker-only capabilities. Each calls
`infra.assert_job_lease` before changing state. The durable status projection
is `QUEUED`, `PROCESSING`, `READY`, or `FAILED`.
Only `READY` advances `knowledge.sources.current_document_version_id` and its
monotonic `corpus_generation`. A processing or failed replacement leaves the
previous ready current version available. Retrieval never chooses a version
solely because it has the greatest ordinal. Publication holds the source lock
and rejects a delayed older retry when a newer non-failed version has already
been admitted, so activation cannot move the source pointer backward.

The job queue is `knowledge-ingestion`, the job type is
`knowledge.source.ingest`, and payload version 1 contains only
`ingestionId`, `sourceId`, and `documentVersionId`. Source bytes, extracted
content, chunk content, FAQ values, headings, page text, and vectors must never
be added to the job payload.

`Phase10KnowledgeIngestionJobHandler` also requires the partition key to equal
`sourceId`, a nonblank lease owner, and positive lease-version and attempt
values. It rejects missing or extra payload keys. Its completion result is
limited to ingestion/source/version identifiers, status, replay/publication
flags, bounded counts, and corpus generation, so the generic worker logger does
not receive source content.

First admission appends `knowledge.ingestion.queued`; first atomic publication
appends `knowledge.version.activated`. Exact replay returns the stored identity
without another outbox/lifecycle/audit write. The composed outbox handler is
local capture only and does not prove delivery to a broker or customer system.

## Required authorization

- `knowledge:write` admits a new source or a new immutable version.
- `knowledge:read` polls the safe ingestion projection.
- Active workspace membership and active workspace/base state are rechecked in
  PostgreSQL; a route pre-handler is not the only authorization boundary.
- Workspace identity comes only from the verified actor. Do not add
  `workspaceId` to a path, query, body, artifact metadata, or job payload.

`knowledge.admit_ingestion` is the app-only database capability for the write
path. It creates or replays the immutable artifact/version/run and the durable
job atomically. The worker cannot call it; the app cannot call the worker-only
begin, publish, or failure capabilities.

All four capabilities are exact-signature `SECURITY DEFINER` functions with
fixed search paths and explicit transaction-local tenant-context validation.
Do not add a runtime-role table grant as a shortcut around them.

A new source fixes its base, source type, title, sensitivity, authority,
audience, effective window, creator, and metadata. A version upload changes
only its immutable content version. Archive and governance-edit workflows are
not part of the Phase 10 product API.

`audience` is descriptive MVP provenance; do not treat its string values as
permissions. Tenant scope and Agent-to-Knowledge-base assignment authorize
retrieval. Effective dates filter retrieval, while authority and sensitivity
are propagated into the existing Context evidence boundary.

## Roll out schema 35

Drain and stop every pre-Phase-10 API and worker before applying migration 0035. Older retrieval code infers the current version by ordinal, and older
workers do not understand the ingestion job or fenced publication contract.

For the local kernel:

```bash
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
```

Then run the full release gates before restarting split API/worker processes:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm test:integration
pnpm test:security
pnpm eval:smoke
pnpm build
```

Migration 0035 is immutable after application. Rollback is stop and
fix-forward, or restore a reviewed database backup with the matching artifact.
Do not edit the migration, decrement `platform.schema_migrations`, null the
current pointer, or delete ingestion evidence to make an older artifact start.

## Submit a source

Every write requires an `Idempotency-Key`. Use a new key for a semantically new
request and repeat the exact original key/body only when recovering an
ambiguous HTTP outcome.

### Text

```bash
curl --fail-with-body \
  --request POST http://localhost:3000/api/v1/knowledge/sources \
  --header "Authorization: Bearer ${DURBASH_TOKEN}" \
  --header "Content-Type: application/json" \
  --header "Idempotency-Key: knowledge-text-policy-001" \
  --data "{
    \"knowledgeBaseId\": \"${KNOWLEDGE_BASE_ID}\",
    \"title\": \"Support escalation policy\",
    \"authority\": \"APPROVED\",
    \"sensitivity\": \"INTERNAL\",
    \"audience\": [\"ASSIGNED_KNOWLEDGE_BASE\"],
    \"content\": {
      \"sourceType\": \"TEXT\",
      \"text\": \"Escalate billing disputes to the support lead.\"
    }
  }"
```

Optional effective timestamps must be real RFC 3339 calendar instants. Values
such as February 30, a leap day in a non-leap year, hour 24, or a leap second
are rejected instead of being normalized into a different immutable window.

### Markdown

Use the same endpoint and governance fields with:

```json
{
  "sourceType": "MARKDOWN",
  "markdown": "# Refunds\n\nApproved refunds require a case reference."
}
```

Heading paths and source line ranges are retained in chunk provenance.

### Manual FAQ

```json
{
  "sourceType": "MANUAL_FAQ",
  "entries": [
    {
      "question": "When is support available?",
      "answer": "Support is available Monday through Friday."
    }
  ]
}
```

An FAQ has 1 through 256 entries. Questions and answers must be nonblank and
remain bounded by the closed request schema. Entry order becomes one-based
provenance.

### PDF

PDF content is standard base64, not a URL or data URI:

```json
{
  "sourceType": "PDF",
  "mediaType": "application/pdf",
  "artifactBase64": "JVBERi0xLjcKLi4u",
  "fileName": "approved-policy.pdf"
}
```

The decoded bytes, not base64 character count alone, must be no more than
524,288 bytes. The parser accepts at most 100 pages. Password-protected,
encrypted, malformed, unsupported, and no-text/image-only PDFs fail safely.
Do not retry an OCR-only PDF indefinitely; OCR is not implemented.

## Submit a new version

Use the immutable source ID returned by the original admission:

```bash
curl --fail-with-body \
  --request POST \
  "http://localhost:3000/api/v1/knowledge/sources/${KNOWLEDGE_SOURCE_ID}/versions" \
  --header "Authorization: Bearer ${DURBASH_TOKEN}" \
  --header "Content-Type: application/json" \
  --header "Idempotency-Key: knowledge-text-policy-002" \
  --data '{
    "content": {
      "sourceType": "TEXT",
      "text": "Escalate billing disputes to the support lead with a case reference."
    }
  }'
```

The content's `sourceType` must equal the immutable source type. Exact source
ID, raw artifact SHA-256, and ingestion-pipeline version form the processing
replay identity. Repeating identical content for the same source returns the
existing run even under a later recovery attempt; it does not create another
document version.

## Poll ingestion state

Submission returns HTTP `202` with `replayed` and a safe ingestion projection.
Poll its `ingestionId`:

```bash
curl --fail-with-body \
  --header "Authorization: Bearer ${DURBASH_TOKEN}" \
  "http://localhost:3000/api/v1/knowledge/ingestions/${KNOWLEDGE_INGESTION_ID}"
```

Interpret fields as follows:

| Field                         | Meaning                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| `pipelineVersion`             | Exact processing pipeline identity                                       |
| `chunkCount`                  | Zero before ready; bounded committed count when ready                    |
| `instructionLikePatternCount` | Diagnostic only; never an authority or sanitizer result                  |
| `failureCode`                 | Closed safe terminal classification; internal detail is omitted          |
| `corpusGeneration`            | Non-null only after the source's current pointer was atomically advanced |
| `startedAt` / `completedAt`   | Durable lifecycle timestamps, not parser timing telemetry                |

Do not display `READY` from job completion alone. `READY` means the current
pointer, full chunks, exact embeddings, corpus generation, and lifecycle
evidence committed together. Conversely, a worker crash after that commit may
leave a job completion retry; the ingestion remains the same ready identity.

## Inspect operational state safely

Use the product status endpoint for bounded tenant backlog state and the
ingestion polling endpoint for one run. The application and worker roles have
tenant-scoped `SELECT` only on `knowledge.ingestion_runs`; neither has direct
access to `knowledge.ingestion_events`. If direct event SQL is required during
local diagnosis, use the migration connection, assume `durbash_owner` in one
explicit transaction, and set both tenant identifiers before querying:

```sql
BEGIN;
SET LOCAL ROLE durbash_owner;
SELECT platform.set_tenant_context(
  :'workspace_id'::uuid,
  :'principal_id'::uuid
);

SELECT ingestion_run_id,
       source_id,
       document_version_id,
       status,
       attempt_count,
       chunk_count,
       instruction_like_pattern_count,
       corpus_generation,
       failure_code,
       submitted_at,
       started_at,
       completed_at
FROM knowledge.ingestion_runs
WHERE ingestion_run_id = :'ingestion_run_id'::uuid;

SELECT event_number, event_type, payload, occurred_at
FROM knowledge.ingestion_events
WHERE ingestion_run_id = :'ingestion_run_id'::uuid
ORDER BY event_number;
COMMIT;
```

Do not select `knowledge.source_artifacts.content`,
`knowledge.document_versions.content`, `knowledge.chunks.content`, embedding
vectors, or internal failure detail into a terminal capture, ticket, chat,
metric, or log. Hashes and identifiers are still tenant metadata.

## Failure and retry handling

### Validation failures

Empty/oversized artifacts, wrong media types, invalid UTF-8, invalid FAQ
structure, malformed/encrypted/no-text PDFs, extracted-content overflow, and
section/chunk overflow are deterministic and non-retryable. Correct the source
and submit a semantically new request with a new idempotency key. Do not change
the existing artifact or failed version.

The handler passes a closed, bounded failure-detail object containing only
stage (`BEGIN`, `PROCESS`, or `PUBLISH`), safe reason code, retryable flag, and
attempt number. A terminal failure stores that detail on the run/version. A
retry clears the run's failure fields when it returns to `QUEUED`, while the
content-free lifecycle event preserves the attempt classification. Do not add
exception text, filenames, content snippets, parser payloads, or vectors.

The handler terminalizes exactly when the failure is non-retryable or the
claimed job's current attempt is at the configured `JOB_MAX_ATTEMPTS` ceiling.
A successful terminal transition returns a bounded `FAILED` handler result so
the durable job completes once and is not reclaimed merely to rediscover the
same terminal ingestion. Otherwise it returns the ingestion to `QUEUED`
through the fenced failure function, rethrows the typed retryable failure, and
lets the durable queue schedule the retry.

### Embedding failures

`KNOWLEDGE_INGESTION_EMBEDDING_FAILED` and some unavailable classifications
may be retryable only through the durable job policy. Operators must not insert
zero vectors, copy vectors from another model/dimension, mark a version ready,
or bypass the worker fence. Preserve the exact artifact, pipeline, model,
dimension, attempt, and lease evidence.

A graceful worker drain maps interrupted processing to retryable
`KNOWLEDGE_INGESTION_ABORTED`. The fenced failure path returns the version/run
to `DRAFT`/`QUEUED` while attempts remain; the queue may then reclaim it. Once
the configured attempt ceiling is reached, the same safe path terminalizes it.

### Stuck processing

First inspect the corresponding job's status, current lease owner/version,
lease expiry, attempt count, and safe ingestion events. A reclaimed or expired
worker cannot commit because `begin_ingestion`, `publish_ingestion`, and
`fail_ingestion` all assert the job lease. Use normal job reaping/claim
behavior; do not update the ingestion row or document version manually.

### Dead-lettered work

Exhausted work must produce a terminal safe ingestion failure and a matching
dead-letter lifecycle event. The
`knowledge.terminalize_ingestion_on_job_dead_letter` trigger function
reconciles generic job dead-lettering even when the handler is not called. If a
job is `DEAD_LETTER` while its ingestion remains `QUEUED` or `PROCESSING`, stop
workers and treat that as a lifecycle integrity incident. Preserve both job
and ingestion rows. Never mark it ready without rerunning the exact fenced
publication path.

### Publication conflict

An already-ready exact replay is harmless. A ready replay with different
processed hash, component version, chunk count, location, content hash, or
embedding identity is an integrity failure. Stop the affected worker artifact,
preserve evidence, and compare exact build/dependency versions. Do not
overwrite the ready version. Chunk UUIDs are first-write storage identities,
so an adapter replay may allocate new surrogate UUIDs while ordinal, content,
hash, token, metadata, and vector identity must match the stored publication.

### Prompt-like diagnostic

A positive `instructionLikePatternCount` is neither a processing failure nor a
permission grant. Inspect the source only through an approved tenant content
workflow. Keep the document untrusted in every case; do not paste its content
into system/developer prompts or execute mentioned tools/commands.

## Rollback and recovery

There is no mutable Phase 10 feature flag or in-place document rollback. To
stop new ingestion, drain the Phase 10 API/worker artifact. The previous
current version remains available until another version publishes. If the new
ready content is incorrect, use a reviewed source archival or corrective new
version workflow; do not repoint the source or decrement corpus generation by
hand.

Database restore must restore artifacts, sources, document versions, chunks,
embeddings, current pointers, generations, ingestion runs/events, jobs,
audit/outbox evidence, and schema checksums consistently. Phase 10 does not
provide production backup/restore or erasure evidence.

## Required release evidence

- tests for all four extractors, provenance, normalization, deterministic
  chunk/hash identity, PDF failure modes, limits, and prompt-like diagnostics;
- route/service tests for permissions, tenant derivation, content bounds,
  closed schemas, API idempotency, version type matching, and safe polling;
- worker tests for processing outside transactions, typed retry, exact replay,
  job-payload content exclusion, and dead-letter terminalization;
- PostgreSQL tests for admission atomicity, processing state, complete
  activation, current pointer, monotonic corpus generation, failed replacement,
  and retrieval of only the current ready version;
- lease-race tests for wrong, stale, expired, and reclaimed worker fences;
- two-tenant security tests for artifact/status/version/chunk/embedding
  isolation and exact app/worker grants;
- a passing schema-35 catalog audit; and
- passing Phase 9 deterministic retrieval scenarios plus the Phase 10 durable
  ingestion scenario and all Phase 10 unit, integration, and security gates.

The Phase 10 evaluation scenario executes the real HTTP admission, exact
identity-only job/outbox processing, fenced publication, polling, and
PostgreSQL hybrid retrieval path twice. It verifies stable normalized
observation hashes and removes its private fixture. Raw artifact content,
query text, and the synthetic canary must not enter its report. A fixture that
directly injects processed chunks still does not count as ingestion evidence.

## Explicit MVP limitations

- PostgreSQL `bytea` is a local deterministic artifact adapter, not a
  production object store.
- There is no upload quarantine, malware scan, content-disarm process,
  per-customer encryption key, retention scheduler, legal hold, or tenant
  erasure workflow.
- PDF.js runs in the worker process without an operating-system parser sandbox;
  OCR and scanned/image-only documents are unsupported.
- There is no hosted parser/embedding provider, remote URL ingestion, crawler,
  connector, archive extraction, network egress, provider credential,
  residency decision, provider retention agreement, quota, or cost control.
- The local feature-hash embedding validates deterministic contracts, not
  natural-language semantic quality or multilingual behavior.
- Exact pgvector scanning remains the bounded Phase 9 implementation; no ANN
  recall, corpus-scale throughput, ingestion backfill, or model-migration
  evidence exists.
- `corpus_generation` is persisted for future invalidation, but there is no
  retrieval cache or distributed invalidation consumer.
- Production boot, public ingress, centralized telemetry, incident operations,
  and disaster-recovery evidence remain deferred.

Phase 10 is a governed asynchronous ingestion kernel. It must not be presented
as production document processing, production storage, or production RAG
readiness.
