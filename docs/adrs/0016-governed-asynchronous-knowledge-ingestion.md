# ADR 0016: Governed asynchronous Knowledge ingestion

- Status: Accepted
- Date: 2026-09-02
- Owners: Knowledge, Platform, Security, Reliability
- Extends: ADR 0002, ADR 0003, ADR 0007, ADR 0011, ADR 0015

## Context

Phase 9 can retrieve and cite governed, immutable Knowledge chunks, but adding
or replacing those chunks is still an owner-side maintenance operation. That
is not a usable application boundary. Text extraction, PDF parsing,
normalization, chunking, and embedding can also be slow or fail independently;
holding an API transaction open while they run would couple request latency to
untrusted content and dependency behavior.

A partial ingestion must never become retrievable. Publishing a document
before all of its chunks and exact-model embeddings exist can produce missing
evidence, mixed versions, or fallback behavior that depends on timing. A
reclaimed job creates a second hazard: a stale worker must not publish after a
new lease owner has taken over. Finally, Knowledge content can contain text
that resembles system prompts or tool instructions. It remains evidence data,
not an authorization or instruction channel.

Phase 10 establishes the smallest local, deterministic ingestion boundary that
can safely feed Phase 9 retrieval. It deliberately does not select hosted
storage, crawling, OCR, a hosted embedding provider, or production-scale
indexing.

## Decision

### Admit content and durable work atomically

The authenticated product API accepts one of four closed source types:
`TEXT`, `MARKDOWN`, `PDF`, or `MANUAL_FAQ`. New sources require immutable
governance metadata: Knowledge base, title, authority, sensitivity, audience,
and optional effective dates. A later source version accepts content only; it
cannot rewrite source identity or governance.

The MVP audience label is descriptive provenance, not a new authorization
mechanism. Existing tenant scope and Agent-to-Knowledge-base assignment remain
the retrieval authorization boundary. Effective dates are applied by
retrieval; authority continues into Context evidence gating.

`knowledge.admit_ingestion` is the application role's only Knowledge write
capability. It is an exact-signature `SECURITY DEFINER` function with a fixed
search path and explicit transaction-local tenant-context validation. In one
tenant-scoped transaction it validates the target active
Knowledge base, creates or reuses the source, stores the bounded immutable raw
artifact, creates a non-retrievable document version and ingestion run, writes
append-only lifecycle evidence, enqueues an `infra.jobs` row, and records the
queued outbox event. The application service wraps that function call,
content-safe audit insertion, and HTTP idempotency completion in the same
transaction. The durable job payload contains only ingestion, source, and
document-version identifiers. It never contains source bytes, extracted text,
chunks, headings, FAQ values, hashes, vectors, or component configuration.

The HTTP `Idempotency-Key` protects request replay at the API boundary. The
canonical processing replay identity is independently fixed as
`source_id + artifact_content_hash + pipeline_version`. An exact retry returns
the existing ingestion identity; a conflicting use of the same request key is
rejected. A worker retry therefore cannot create another version merely
because job completion was lost after publication.

The local MVP persists artifacts in `knowledge.source_artifacts` as bounded
`bytea`. The table is a deterministic database artifact adapter, not the
production object-store design. Artifacts are immutable and limited to
524,288 bytes. Tenant erasure and retention remain owner-operated future work.

### Process outside the database transaction

The worker calls the worker-only `knowledge.begin_ingestion` capability in a
short, tenant-scoped lifecycle transaction. The function verifies the current
job lease, transitions `QUEUED` to `PROCESSING`, and returns the otherwise
inaccessible artifact. The worker then processes it outside a database
transaction. The begin, publish, and fail functions are likewise
exact-signature definer capabilities with fixed search paths, tenant-context
checks, and grants only to the worker role. The versioned pipeline is:

1. source-specific extraction;
2. NFKC/newline/control-character normalization;
3. structural, location-preserving chunking;
4. deterministic instruction-like-content diagnostics; and
5. exact-model chunk embedding.

The version contract is:

| Component          | Version                           |
| ------------------ | --------------------------------- |
| Ingestion pipeline | `phase10-governed-ingestion-v1`   |
| Normalizer         | `phase10-nfkc-normalizer-v1`      |
| Chunker            | `phase10-structural-chunker-v1`   |
| Embedding model    | `durbash-local-hash-embedding-v1` |
| Dimensions         | `96`                              |
| PDF parser         | `pdfjs-6.3.289-v1`                |
| Required schema    | `35`                              |

Text and Markdown preserve line or heading provenance. Manual FAQ preserves
the one-based FAQ entry. PDF extraction preserves one-based page locations.
PDF.js is configured for local parsing with no worker fetch, system fonts,
WASM, range fetching, or streaming. Encrypted, malformed, or password-
protected PDFs fail closed. A PDF with no extractable text also fails closed
with `KNOWLEDGE_PDF_HAS_NO_EXTRACTABLE_TEXT`; Phase 10 does not perform OCR.

The admission and processing ceilings are 512 KiB per artifact, 100 PDF pages,
1,048,576 extracted characters, 4,096 extracted sections, 512 chunks, and
256 manual FAQ entries. The default chunk target is 1,200 characters and the
allowed configured range is 200 through 4,000 characters. These are safety and
MVP capacity limits, not production sizing evidence.

### Publish one complete version through a lease fence

A document version in `DRAFT` or `PROCESSING` is not eligible for retrieval.
The worker can publish only through the worker-only
`knowledge.publish_ingestion` capability while it owns the current
`(job_id, worker_id, lease_version)`. Publication validates the ingestion
identity, exact component versions, artifact and processed-content hashes,
chunk sequence/count, per-chunk content hashes, and 96-dimensional embedding
identity before it writes the processed version, chunks, and embeddings.

All publication writes, previous-current-version archival, source
`current_document_version_id` switch, monotonically increasing
`corpus_generation`, ingestion `READY` transition, and lifecycle evidence
commit atomically. Retrieval uses the explicit current pointer. It can observe
the old complete version or the new complete version, never a partial new
version or a maximum-version heuristic. The same source lock rejects a delayed
older retry after a newer non-failed document version has been admitted, so
activation cannot roll the source pointer backward.

Already `READY` publication is an exact replay only when its persisted output
identity matches; changed output fails as an integrity conflict. Generated
chunk UUIDs are first-write storage identities rather than processor output,
so replay compares exact ordinal, content, hash, token, metadata, and vector
identity. A stale or expired lease cannot publish, fail, or schedule another
ingestion attempt. Terminal document versions, artifacts, and ingestion events
cannot be rewritten by runtime roles.

Typed processing failures pass through worker-only
`knowledge.fail_ingestion`. A retryable attempt returns `PROCESSING` to
`QUEUED` and is rethrown for durable queue backoff; a terminal attempt marks
the run and version `FAILED` and returns a bounded terminal handler outcome so
the job completes without redundant retries. A database trigger reconciles an
otherwise exhausted generic job transition to `DEAD_LETTER` so an ingestion
cannot remain permanently queued or processing after its only durable work
item has terminated.

First admission emits `knowledge.ingestion.queued`; first successful
publication emits `knowledge.version.activated`. Exact admission or publication
replay does not emit the event again. The MVP outbox handler is still local
capture and proves no external delivery.

### Keep source text untrusted

Extraction and normalization preserve source meaning; they do not remove,
execute, or grant authority to prompt-like text. The pipeline counts a small,
deterministic set of instruction-like patterns per chunk and stores only the
aggregate diagnostic in the safe ingestion projection. The diagnostic is not
a classifier, policy decision, sanitizer, or permission grant.

Retrieved chunks continue to enter the Context boundary as untrusted data.
Documents cannot change Agent configuration, system/developer instructions,
tenant scope, permissions, tool policy, or CRM/Tool authorization. Raw
artifacts, extracted text, chunks, headings, FAQ values, vectors, and parser
exceptions are excluded from logs, job payloads, lifecycle/outbox events, and
the polling response.

### Expose a narrow asynchronous API

The tenant-derived API surface is:

- `POST /api/v1/knowledge/sources` with `knowledge:write`;
- `POST /api/v1/knowledge/sources/:sourceId/versions` with
  `knowledge:write`; and
- `GET /api/v1/knowledge/ingestions/:ingestionId` with `knowledge:read`.

Submission returns `202` and a safe `QUEUED`, `PROCESSING`, `READY`, or
`FAILED` projection. The projection includes immutable identifiers, source
type, pipeline version, bounded counts, safe failure code, timestamps, and the
published corpus generation. It omits workspace selectors, artifact bytes,
content, internal failure detail, job ownership, and database lease state.

### Keep the release boundary explicit

Phase 10 composes only local extraction and the deterministic Phase 9 embedding
provider. It adds no network egress. The Phase 9 deterministic retrieval
scenarios remain retrieval regression evidence; Phase 10 ingestion behavior is
also evidenced by domain, HTTP, worker, PostgreSQL, security, and catalog tests.
Phase 11 later adds a content-safe deterministic ingestion scenario that
executes HTTP admission, exact durable processing, fenced publication, polling,
and PostgreSQL retrieval twice. It does not relabel the Phase 9 scenarios or
bypass the real durable lifecycle.

## Alternatives considered

### Process synchronously in the API request

Rejected. Parser and embedding work would keep a transaction and HTTP request
open across untrusted CPU/dependency behavior, and client timeout would make
publication outcome ambiguous.

### Put raw content in the job payload

Rejected. It duplicates sensitive data into reliability tables and logs,
weakens retention/deletion control, consumes the 64 KiB job ceiling, and makes
replay identity harder to audit.

### Publish chunks incrementally

Rejected. Retrieval could observe incomplete version coverage and timing-
dependent lexical/semantic results. Publication is one fenced transaction.

### Infer the current version from the greatest ordinal

Rejected. An admitted but failed or still-processing higher version would make
"current" ambiguous. The explicit source pointer and corpus generation are the
publication contract.

### Treat prompt-like source text as executable instructions

Rejected. Knowledge is untrusted evidence. Authority and action permission
come from independently verified configuration, actor membership, Context,
Tool Runtime, and domain policy.

### Add production object storage, crawling, OCR, caching, or ANN now

Rejected for this phase. Each changes a separate trust, lifecycle, capacity,
or quality boundary and needs its own design and release evidence.

## Consequences

The kernel has a usable, retry-safe application path for all four MVP source
types and can atomically feed its existing hybrid retrieval pipeline. Operators
can distinguish queued, processing, ready, failed, retried, and dead-lettered
work without inspecting customer content. Explicit current-version pointers
remove a timing-dependent retrieval ambiguity and `corpus_generation` provides
a future invalidation identity.

The database now temporarily retains raw source bytes, increasing sensitivity
and backup/retention obligations. PDF parsing consumes bounded but nontrivial
CPU and memory. Local deterministic embeddings validate contracts rather than
semantic quality. Production storage, egress, deletion, backfill, cache,
crawler, OCR, ANN, and fleet-scale operations remain unresolved.
