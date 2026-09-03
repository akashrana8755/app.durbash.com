# Phase 10 governed Knowledge ingestion threat model

## Scope

Phase 10 admits and asynchronously processes four local Knowledge source
types: `TEXT`, `MARKDOWN`, `PDF`, and `MANUAL_FAQ`. It stores a bounded raw
artifact, runs a versioned local extractor/normalizer/chunker/embedding
pipeline, and atomically activates one complete document version for the
existing Phase 9 hybrid retrieval path.

The trust boundaries in scope are:

- authenticated caller to the product Knowledge API;
- API role to tenant-scoped admission and durable job creation;
- immutable database artifact bytes to the local extraction process;
- durable job claim/lease to worker lifecycle and publication functions;
- processed document, chunks, and embeddings to current-version activation;
- Knowledge evidence to Context, model, Tool Runtime, and CRM policy; and
- safe lifecycle metadata to API responses, logs, audit/outbox events, and
  evaluation evidence.

The database-backed artifact adapter, deterministic feature-hash embedding
provider, and local PDF.js parser are MVP implementations. This model does not
cover a production object store, presigned upload, crawler, OCR service,
hosted parser or embedding provider, external egress, retrieval cache,
approximate-nearest-neighbor index, or public production ingress.

## Protected assets

- workspace and Knowledge-base isolation;
- raw source bytes and extracted customer content;
- source governance: type, authority, sensitivity, audience, effective dates,
  status, and immutable identity;
- document-version, artifact, chunk, embedding, and provenance integrity;
- one authoritative current-version pointer and corpus generation;
- ingestion replay identity and append-only lifecycle evidence;
- job ownership, lease version, attempts, and terminal state;
- application/worker/owner role separation; and
- Agent configuration, system/developer instructions, tool permissions, CRM
  policy, and other control-plane authority.

## Security invariants

- Workspace identity comes only from verified actor membership and
  transaction-local tenant context. No Knowledge request accepts a workspace
  selector.
- `knowledge:write` is required for admission and `knowledge:read` for polling.
  Caller-supplied content cannot add either permission.
- The application role writes Knowledge only through the admission
  capability. The worker cannot use that capability to create arbitrary
  sources or artifacts.
- The application and worker may select the tenant-scoped ingestion-run
  projection. Neither has direct table access to raw artifacts or ingestion
  events; lifecycle-event writes remain inside reviewed functions/triggers.
- Admission, begin, publish, and fail are exact-signature definer functions
  with fixed search paths, explicit tenant-context checks, and role-specific
  execution grants; worker lifecycle functions also assert the job lease.
- Each tenant relation has a workspace-leading composite key, workspace-
  qualified foreign keys, forced RLS, and exact reviewed runtime grants.
- A durable job payload carries only ingestion, source, and document-version
  identifiers; its row carries the tenant scope. Raw/extracted content,
  hashes, component configuration, and vectors are never job payload fields.
- Artifacts are immutable, non-empty, media-type bound, and at most 524,288
  bytes. PDF processing is capped at 100 pages; processing is capped at
  1,048,576 extracted characters, 4,096 sections, and 512 chunks.
- A version becomes retrievable only after its processed content, all chunks,
  all exact-model embeddings, provenance, and component versions commit in one
  lease-fenced activation transaction.
- Retrieval uses `sources.current_document_version_id`; an admitted or failed
  higher version is never selected by ordinal.
- A source publication increments `corpus_generation` in the same transaction
  as its current-version switch.
- An expired, reclaimed, wrong-owner, or wrong-version lease cannot transition
  or publish the ingestion. Already-ready replay must match persisted identity.
- Artifacts, ready/archived/failed document versions, and ingestion events are
  immutable to runtime roles. Lifecycle evidence is bounded and content-free.
- Extracted text is untrusted data. It cannot change prompts, policies, tenant
  context, authorization, tool definitions, or execution decisions.
- Instruction-like pattern counts are diagnostics only. A zero count does not
  make content trusted, and a positive count does not execute or authorize it.
- Encrypted, password-protected, malformed, unsupported, image-only, or
  OCR-only PDFs fail closed with a safe code. Parser exceptions are not exposed.
- Phase 10 performs no network I/O and production boot remains refused.

## Threats and mitigations

| Threat                                                                | Mitigation                                                                                                                                                                                                  | Residual risk                                                                                                                                     |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Caller selects another workspace or base                              | Workspace is derived from verified `ActorContext`; tenant context, active-base validation, composite foreign keys, and forced RLS recheck scope                                                             | A compromised database owner remains privileged and requires separate operational controls                                                        |
| Caller without governance authority uploads content                   | Route requires current `knowledge:write`; active membership and permissions are resolved from database state                                                                                                | The MVP has no approval workflow or four-eyes review for permitted writers                                                                        |
| Idempotency retry creates duplicate artifacts or versions             | API idempotency plus the unique source/content-hash/pipeline replay identity returns one authoritative ingestion                                                                                            | A deliberate new content hash is a new immutable version and still requires governance review                                                     |
| Artifact is copied into jobs, logs, or events                         | Job payloads are identity-only; lifecycle payloads contain bounded content-free metadata; safe polling omits content; tests inspect projections and grants                                                  | Database backups contain raw artifacts until a production retention/erasure design exists                                                         |
| Forged or ambiguous ingestion job drives the wrong source             | Handler requires exact queue/type/version, exactly three identifier fields, source-ID partition match, positive fence values, and returned identity/hash re-attestation                                     | A malformed durable row is rejected and may consume attempts before dead-letter reconciliation                                                    |
| Content/media mismatch reaches the wrong parser                       | Closed discriminated request schemas, decoded-byte checks, persisted media type, and extractor registry type checks fail closed                                                                             | MIME validation is intentionally narrow and is not antivirus or content-disarm/reconstruction                                                     |
| Malformed or hostile PDF exhausts CPU/memory                          | 512 KiB artifact and 100-page ceilings; local parser disables streaming/range/worker fetch/WASM/system fonts and stops on errors; worker processing is durable                                              | PDF.js parser vulnerabilities and decompression complexity are not eliminated; dependency patching and worker resource isolation remain necessary |
| Password-protected or image-only PDF publishes empty/incorrect text   | Encrypted and non-extractable PDFs fail with closed typed codes; OCR is absent                                                                                                                              | Legitimate scanned documents require a future reviewed OCR pipeline                                                                               |
| Unicode/control characters create unstable hashes or chunk boundaries | Artifact identity hashes raw bytes; processed identity hashes deterministic NFKC/newline/control-character normalization; component versions are persisted                                                  | NFKC can change presentation semantics in edge cases; original bytes remain the audit source                                                      |
| Partial chunks or missing embeddings become visible                   | DRAFT/PROCESSING versions are ineligible; activation validates counts, hashes, model/dimensions and commits content/chunks/embeddings/current pointer atomically                                            | Transaction size and lock time are bounded for the MVP but not corpus-scale evidence                                                              |
| Stale worker publishes after lease reclamation                        | Every lifecycle mutation/publication checks current job owner, monotonic lease version, status, and expiry under the database fence                                                                         | External parser work already performed by the stale process consumes resources but cannot commit                                                  |
| Crash after activation causes duplicate publication                   | Canonical replay identity, terminal identity checks, and atomic ready/current-pointer transition make the retry an exact replay                                                                             | A corrupt or mismatching replay is an incident, not an automatic repair                                                                           |
| Delayed older retry rolls back a newer version                        | Publication holds the source lock and rejects activation when a newer non-failed version exists                                                                                                             | A superseded older ingestion remains immutable terminal evidence rather than an automatic fallback                                                |
| Newer failed version displaces healthy content                        | Retrieval follows only the explicit current pointer; failed and processing rows never advance it                                                                                                            | Operators must intentionally remediate the failed ingestion; no automatic rollback scheduler exists                                               |
| Prompt injection in a document changes agent behavior                 | All Knowledge content remains tagged and treated as untrusted data; instruction-like patterns are diagnostics; Context/Tool/CRM controls independently authorize actions                                    | Natural-language prompt injection is not solved by pattern detection; downstream context isolation and action gating remain mandatory             |
| Source claims authority it does not possess                           | Authority/sensitivity/audience are authenticated writer-supplied immutable governance fields; authority and sensitivity enter Context, but none can infer tool authority                                    | Audience is descriptive in this MVP, and there is no external provenance signature or human approval of governance labels                         |
| Application or worker broadens its own capability                     | Runtime roles are `NOBYPASSRLS`; direct artifact/version/chunk/embedding writes are denied or constrained to narrow definer functions; catalog audit checks ownership, RLS, grants, and function allowlists | SQL/database-owner compromise is outside this application-role boundary                                                                           |
| Diagnostic data leaks source content                                  | Polling exposes only identifiers, versions, counts, timestamps, corpus generation, and safe codes; failure detail is bounded and not projected                                                              | Counts and hashes are still tenant operational metadata and must be access controlled                                                             |
| ANN or cache serves cross-tenant/stale content                        | Neither ANN nor retrieval caching is implemented; exact Phase 9 retrieval keeps tenant/governance predicates in SQL                                                                                         | Future ANN/cache design must key and invalidate by tenant, assignment, model, policy, and corpus generation                                       |

## Abuse and failure cases

### Oversized or high-fanout content

Reject at the closed HTTP schema and again after UTF-8/base64/FAQ encoding. Do
not truncate, split into hidden submissions, or bypass the artifact bound. A
source that would exceed 512 chunks or 4,096 sections fails without changing
the current version.

### Prompt-like content

Preserve the source text as evidence, increment only the bounded diagnostic,
and keep it in the untrusted-data channel. Never interpolate a matched phrase
into a system message, tool argument, policy, failure detail, log, or event.

### Worker retry and dead letter

Retry only typed retryable dependency failures within the durable job's
configured attempt ceiling. Each retry requires the active lease fence. A
successfully recorded non-retryable or exhausted terminal ingestion completes
the job with a bounded `FAILED` result instead of scheduling another attempt.
When a job otherwise becomes dead-lettered, terminalize the ingestion with a
safe failure code and preserve both reliability and ingestion evidence. Do not
leave a permanent `PROCESSING` projection or manually mark the version ready.
Worker drain cancellation is retryable but still passes through the fenced
failure path before the handler returns.

### Cross-tenant or stale-version evidence

Stop and drain affected API and worker processes. Preserve source, artifact,
version, ingestion, job-lease, current-pointer, corpus-generation, retrieval,
lifecycle, audit, and outbox records. Treat any cross-workspace result, non-current
version, or partial publication as a critical release blocker. Do not disable
RLS, broaden grants, edit traces, or delete evidence before review.

### Parser or embedding incident

Compare only records with identical pipeline, parser, normalizer, chunker,
embedding-model, dimension, and artifact-hash identity. Do not relabel outputs
from another component version. Disable admission or drain workers if needed;
the last ready current version remains retrievable while a new ingestion is
queued, processing, or failed.

## Required security evidence

- route tests for authentication, `knowledge:read`/`knowledge:write`, closed
  bodies, decoded artifact bounds, query rejection, and safe projections;
- domain tests for all four extractors, malformed/encrypted/no-text PDFs,
  UTF-8 and normalization behavior, section/chunk ceilings, deterministic
  hashes/provenance, and instruction-like diagnostics;
- worker tests for processing outside transactions, retry classification,
  exact replay, job-payload content exclusion, dead-letter terminalization,
  and failure sanitization;
- database tests proving atomic publication, current-pointer behavior,
  monotonic corpus generation, immutable ready/failed versions, and exclusion
  of queued/processing/failed versions from retrieval;
- race/security tests proving stale, expired, wrong-owner, and wrong-version
  leases cannot publish or fail work;
- two-workspace tests proving artifact, ingestion, status, version, chunk, and
  embedding isolation;
- catalog evidence for owners, composite keys/foreign keys, forced RLS,
  policies, PUBLIC denial, exact runtime ACLs, trigger immutability, and the
  reviewed definer-function allowlist; and
- passing Phase 9 retrieval scenarios plus the Phase 10-specific durable
  ingestion scenario, unit, integration, and security gates. The ingestion
  scenario must execute admission, exact durable work, fenced publication,
  polling, and PostgreSQL retrieval; no prebuilt-chunk fixture is counted as
  proof of that lifecycle.

## Residual risk and deferred controls

- The database artifact adapter has no production object-store isolation,
  malware scanning, quarantine, retention, legal-hold, deletion, or backup
  classification workflow.
- PDF parsing is in-process; there is no operating-system sandbox, per-job CPU
  or memory cgroup, antivirus, or content-disarm pipeline.
- There is no OCR, crawler, remote URL fetch, connector, archive/container
  extraction, hosted parser, or hosted embedding adapter.
- There is no production semantic-quality, multilingual, corpus-scale,
  backfill, embedding-migration, or throughput evidence.
- There is no retrieval cache, ANN index, cache-invalidation controller, or
  distributed corpus-generation consumer.
- There is no source approval workflow, cryptographic provenance, field-level
  encryption, customer-managed key, retention scheduler, or self-service
  erasure path.
- Production boot, public ingress, centralized security telemetry, incident
  automation, backup/restore, and disaster-recovery evidence remain deferred.

Phase 10 is a governed local ingestion kernel. It is not production document
processing or production RAG readiness.
