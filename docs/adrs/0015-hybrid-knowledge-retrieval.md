# ADR 0015: Tenant-safe hybrid Knowledge retrieval

- Status: Accepted
- Date: 2026-09-02
- Owners: Knowledge, Context, Security, Evaluation
- Extends: ADR 0002, ADR 0007, ADR 0011, ADR 0014

## Context

The kernel's first Knowledge path retrieves only PostgreSQL full-text matches.
It is deterministic, permission-aware, and evidence-gated, but it cannot recall
a relevant chunk when the user's wording and the governed source use different
terms. PostgreSQL already loads pgvector, while the Knowledge architecture calls
for lexical and semantic candidate generation, union and deduplication,
deterministic reranking, source/version governance, and a durable retrieval
trace.

Adding semantic retrieval creates new correctness and security boundaries. A
vector match must never bypass workspace isolation, Agent-to-Knowledge-base
assignment, active-source checks, or current `READY` document-version checks.
Embeddings produced by different model versions or dimensions cannot be
compared. Similarity is relevance evidence, not authority to mutate CRM state,
call a tool, or make an external promise. Finally, a local MVP must be testable
without transmitting customer content to an embedding vendor.

## Decision

### Snapshot the retrieval policy on every AgentRun

Each admitted AgentRun stores `knowledge_retrieval_policy_version` alongside
its other immutable execution policy versions. Version 1 retains the original
lexical path. Version 2 selects the Phase 9 hybrid pipeline. The worker
re-attests this value against the admitted immutable Agent configuration before
retrieval and rejects unsupported or changed snapshots.

The Phase 9 seed publishes configuration version 7 with retrieval policy 2.
Configuration version 6 remains the rollback snapshot. A rollback changes the
active configuration; it does not rewrite already-admitted AgentRuns or erase
retrieval evidence.

### Use one deterministic local embedding space

The MVP composes `durbash-local-hash-embedding-v1`, a deterministic,
dependency-free 96-dimensional feature-hash embedding provider. It accepts an
explicit `QUERY` or `CHUNK` purpose, normalizes its output to unit length, and
returns the exact model version, dimensions, content hash, and values used.

Chunk vectors are stored in `knowledge.chunk_embeddings`, keyed by workspace,
chunk, and embedding-model version. The stored dimensions and content hash
must match the row's vector and original chunk input. Retrieval joins only the
exact admitted model version and dimension count. A model change creates a new
embedding space and requires a new index build; it never overwrites or mixes an
older space.

The seed and the explicit indexing command run the same provider through an
idempotent owner-maintenance path. Runtime workers receive read-only access to
embedding rows and cannot manufacture or alter the governed index.

### Generate both candidate channels behind the same authorization filters

For retrieval policy 2, the repository derives two bounded search channels:

- lexical candidates use the existing English full-text index and deterministic
  lexical score;
- semantic candidates use exact pgvector cosine distance against the query
  embedding.

Both SQL lanes apply the workspace, requested Knowledge base, current Agent
assignment, active base, active source, latest `READY` source version, and exact
embedding-space constraints before ordering and limiting candidates. Tenant or
governance filtering is never deferred until after a global nearest-neighbor
search.

The eligible chunk set, exact embedding-coverage check, lexical channel, and
semantic channel are evaluated by one PostgreSQL statement from one MVCC
snapshot. A concurrent assignment revocation, archive, or newer `READY`
publication therefore cannot combine an earlier lexical decision with later
semantic or governance state.

Phase 9 deliberately uses an exact vector scan. The local corpus does not need
an approximate index, and exact search provides stable ordering and avoids
approximate-index filtering surprises at the security boundary. A future ANN
decision requires workload evidence, recall evaluation, and a separate ADR.

### Fuse and rerank deterministically

The two channels are unioned by workspace-qualified chunk identity and fused
with reciprocal-rank fusion `rrf-k60-v1`. Stable chunk ordering breaks all
remaining ties. The `phase9-evidence-reranker-v1` final score keeps the
historical bounded lexical relevance scale, adds semantic/fusion evidence, and
retains the approved-authority signal. The same pure function is used by unit
tests and evaluation scenarios.

The final evidence selector still applies the request's minimum score, result
limit, and structured-claim conflict detector. Semantic similarity cannot turn
an unapproved claim into an action-authorizing fact. Downstream Context and
Tool Runtime continue to require current structured approved evidence for any
state change or action.

### Degrade explicitly and fail closed

Policy 2 records `HYBRID` only when a valid query embedding and compatible
semantic index are both available. A disabled or failed provider, or an
unavailable compatible index, executes the bounded lexical lane and records
`LEXICAL_FALLBACK` plus a closed failure code. It never substitutes zero
vectors, compares a mixed space, or treats an embedding failure as no relevant
knowledge.

Policy 1 records `LEXICAL` with no embedding failure because the semantic lane
was not requested. `EMBEDDING_DISABLED` is reserved for a policy-2 composition
that lacks its required provider. A completely unavailable Knowledge store
remains an explicit Context degradation under the existing policy; it is not
converted into fabricated evidence.

### Persist the full retrieval decision without prompt content

`knowledge.retrieval_runs` records the retrieval policy and strategy, pipeline,
embedding-model and dimension metadata, query-embedding hash, embedding failure
code, the caller's minimum-score threshold, per-channel and merged candidate
counts, fusion version, reranker version, and terminal result.
`knowledge.retrieval_candidates` records the final rank and score plus nullable
lexical/semantic ranks and scores and the fusion score.

The trace stores the already-bounded normalized query text required by the
existing retrieval record and a hash of the embedding, not the vector itself.
The internal trace API exposes the run-level decision metadata only to callers
with the existing Knowledge trace permission. Chunk embeddings remain an
internal database projection and are not returned by product APIs.

The deterministic evaluation adapter constructs its lexical and semantic
lanes from these same versioned primitives, including complete eligible-index
coverage and the production result-limit-derived candidate bound. Evaluation
retrieval traces mirror the persisted run projection; matched terms,
candidate references, foreign/unassigned identities, and governance or index
exclusion diagnostics remain outside that trace.

### Coordinate schema and worker rollout

Migration 0034 creates the embedding table, extends retrieval evidence, adds
the AgentRun policy snapshot, and advances exact kernel schema compatibility to 34. Pre-Phase-9 workers must be drained before applying it. Migration, seed,
and indexing use the migrator/owner path; normal app and worker connections
remain subject to their exact grants and forced RLS.

## Alternatives considered

### Keep lexical retrieval only

This preserves the previous implementation but leaves a central MVP
architecture path unimplemented and cannot measure semantic-only recall.

### Call a hosted embedding API

This may improve semantic quality, but it adds customer-data egress,
credentials, provider retention and regional terms, network failure, billing,
rate limits, and model lifecycle decisions. Phase 9 establishes the local
contract and evidence boundary without selecting a production provider.

### Add lexical and vector scores directly

Raw scores have unrelated distributions and drift independently. Rank fusion
provides a small, deterministic, explainable channel-combination contract.

### Search globally and apply tenant filters afterward

This can leak relevance signals and can remove all globally top-ranked rows
before authorized rows are considered. Every candidate lane instead filters
inside its tenant transaction before its limit.

### Add HNSW immediately

The seeded and evaluation corpora do not justify approximate retrieval. It
would add tuning and recall variability before there is production corpus
evidence.

## Consequences

The kernel can now recall, fuse, select, and trace governed evidence through a
real pgvector path while remaining deterministic and offline. Historical runs
remain replayable because policy 1 and all retrieval component versions remain
explicit. Operators must build embeddings whenever chunks or the configured
embedding model change, and must monitor fallback counts as incomplete-index or
provider signals.

The local feature-hash provider proves architecture, tenant safety, replay,
failure behavior, and evaluation wiring; it does not establish production
semantic quality. A live provider, ANN indexing, asynchronous ingestion,
production relevance tuning, data-retention policy, and stochastic quality
gates remain later decisions.
