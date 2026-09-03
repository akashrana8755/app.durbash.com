# Phase 9 hybrid Knowledge retrieval runbook

## Purpose and boundary

Phase 9 adds an offline, deterministic hybrid Knowledge path to the kernel. It
indexes governed chunks with a 96-dimensional local provider, searches lexical
and semantic channels under the same tenant and source-governance predicates,
fuses and reranks candidates, and persists the decision trace.

This runbook does not authorize a hosted embedding provider, production
content egress, approximate-nearest-neighbor tuning, public ingress, or
production boot. The only composed embedding provider is
`durbash-local-hash-embedding-v1` and it performs no network I/O.

The version contract is:

| Component        | Version                           |
| ---------------- | --------------------------------- |
| Retrieval policy | `2`                               |
| Pipeline         | `phase9-hybrid-retrieval-v2`      |
| Embedding model  | `durbash-local-hash-embedding-v1` |
| Dimensions       | `96`                              |
| Fusion           | `rrf-k60-v1`                      |
| Reranker         | `phase9-evidence-reranker-v1`     |
| Required schema  | `34`                              |

Retrieval policy 1 remains the lexical rollback implementation.

## Apply and seed locally

Start PostgreSQL, apply every immutable migration, then load the deterministic
fixtures:

```bash
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
```

`db:seed` applies the fixed-key SQL fixtures and indexes their chunks in one
owner transaction. Configuration version 7, which selects Knowledge retrieval
policy 2, does not become visible without the matching seeded embeddings.

For an already seeded development database, or after inserting new governed
chunks through an owner-maintenance flow, build any missing embeddings with:

```bash
pnpm db:knowledge:index
```

The indexer is idempotent. It stores exactly the provider-reported content
hash, model version, dimension count, and normalized vector. It does not update
or delete older model spaces.

## Verify index coverage

Use the migration connection and assume the owner role only for this
maintenance check:

```sql
BEGIN;
SET LOCAL ROLE durbash_owner;

SELECT chunk.workspace_id,
       pg_catalog.count(*) AS chunk_count,
       pg_catalog.count(embedding.chunk_id) AS indexed_count
FROM knowledge.chunks AS chunk
LEFT JOIN knowledge.chunk_embeddings AS embedding
  ON embedding.workspace_id = chunk.workspace_id
 AND embedding.chunk_id = chunk.chunk_id
 AND embedding.embedding_model_version =
     'durbash-local-hash-embedding-v1'
 AND embedding.embedding_dimensions = 96
GROUP BY chunk.workspace_id
ORDER BY chunk.workspace_id;

ROLLBACK;
```

Any `indexed_count` below `chunk_count` means policy-2 queries can take the
recorded lexical-fallback path until indexing completes. Do not copy an older
model's vectors or change their version label to close the gap.

Confirm the active fixture snapshot:

```sql
BEGIN;
SET LOCAL ROLE durbash_owner;

SELECT agent.workspace_id,
       config.version,
       config.config ->> 'knowledge_retrieval_policy_version' AS policy
FROM agent.agents AS agent
JOIN agent.agent_config_versions AS config
  ON config.workspace_id = agent.workspace_id
 AND config.agent_config_version_id = agent.active_config_version_id
ORDER BY agent.workspace_id;

ROLLBACK;
```

The deterministic fixture should report configuration version 7 and policy 2.

## Understand runtime behavior

An admitted AgentRun copies `knowledge_retrieval_policy_version` from its
published Agent configuration. At execution, the worker rechecks that snapshot
and then selects one of three recorded strategies:

- `LEXICAL`: immutable policy 1; no embedding call is attempted.
- `HYBRID`: policy 2 produced a valid query embedding and a compatible chunk
  index, so lexical and semantic candidates were fused and reranked.
- `LEXICAL_FALLBACK`: policy 2 could not use the embedding provider or exact
  index and completed a lexical search with an explicit failure code.

Both hybrid lanes are bounded before fusion. Every lane joins the requested
workspace, assigned Knowledge base, active source/base, and the explicit
current `READY` version before ordering. Schema 35 replaces Phase 9's original
latest-ready inference with `sources.current_document_version_id`. The semantic
lane additionally joins the exact model version and 96 dimensions. No
caller-provided workspace ID or vector-space identifier enters the
model-facing search contract.

For policy 2, the eligible set, compatible-index coverage check, lexical lane,
and semantic lane execute in one PostgreSQL statement from one MVCC snapshot.
This prevents a concurrent assignment, lifecycle, or current-version change
from mixing evidence across retrieval reads.

The selected evidence still passes minimum-score, result-limit, claim-conflict,
Context authority, and Tool Runtime evidence gates. Similarity cannot authorize
a state mutation or action.

## Inspect retrieval evidence

Use the internal AgentRun trace with a principal that has `agent:trace` and
`knowledge:read`. Each retrieval run exposes its strategy and exact component
versions, embedding hash/failure, channel counts, and final result. A healthy
policy-2 seeded run should show:

```json
{
  "retrieval_policy_version": 2,
  "retrieval_strategy": "HYBRID",
  "pipeline_version": "phase9-hybrid-retrieval-v2",
  "embedding_model_version": "durbash-local-hash-embedding-v1",
  "embedding_dimensions": 96,
  "embedding_failure_code": null,
  "minimum_score": 0.5,
  "fusion_version": "rrf-k60-v1",
  "reranker_version": "phase9-evidence-reranker-v1"
}
```

Candidate rows retain nullable lexical and semantic ranks/scores, the fusion
score, final rank/score, selection flag, and exclusion reason. Inspect them
only through an authorized tenant transaction. Do not paste query text,
excerpts, vectors, or customer identifiers into tickets.

## Triage fallback or missing evidence

For `EMBEDDING_DISABLED`, confirm the AgentRun admitted policy 2, then stop the
worker and check composition drift. Policy 1 does not request the semantic lane
and therefore records no embedding failure.

For `EMBEDDING_FAILED`, preserve the AgentRun and retrieval row, reproduce the
query with the deterministic provider in tests, and inspect only the safe
failure classification. Do not replace the failed vector with zeros.

For `EMBEDDING_INDEX_UNAVAILABLE`, compare index coverage for the exact model
version and dimensions, then run `pnpm db:knowledge:index`. Also confirm the
candidate source is active, assigned, and on its explicit current `READY`
version; a correctly excluded stale or unauthorized chunk is not an indexing
failure.

For unexpected ranking, compare lexical rank/score, semantic rank/score,
fusion score, final score, and stable chunk-ID tie break. Confirm all component
version fields before comparing two runs. Never edit an applied migration or a
completed trace to make two results agree.

For cross-tenant or unauthorized evidence, stop and drain API and worker
processes, preserve the database and audit evidence, and treat the release as
blocked. Do not continue by disabling RLS or broadening runtime grants.

## Rollback and recovery

Drain Phase 9 workers before changing the active Agent configuration. Activate
the published version-6 snapshot to return newly admitted runs to retrieval
policy 1. Already-admitted policy-2 runs retain their immutable snapshot and
must be completed by compatible code or terminalized through the established
operational path.

Do not roll back by deleting `knowledge.chunk_embeddings`, retrieval metadata,
or migration 0034. Those rows are durable evidence and coexist safely with the
lexical policy. A schema rollback requires a reviewed restore that accounts
for every later write.

## Required release checks

Run the complete local gates:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test
pnpm test:integration
pnpm test:security
pnpm db:audit
pnpm eval:smoke
pnpm build
```

Release evidence must include deterministic embedding/provider tests, fusion
and tie-order tests, lexical-fallback tests, real PostgreSQL semantic retrieval,
tenant/assignment/current-version exclusion, schema/grant/RLS audit, AgentRun
snapshot and trace assertions, and the versioned Phase 9 evaluation scenarios.
The Phase 9 evaluator must derive both retrieval lanes rather than accept
fixture-authored scores, require complete exact-model/dimension/content-hash
coverage before semantic search, and keep candidate identities, matched terms,
and exclusion diagnostics out of the retrieval trace.

## Production blockers

The local feature-hash embedding is an architectural test double, not a
production-quality semantic model. Phase 10 separately supplies bounded local
asynchronous ingestion; its database artifact adapter is not production
storage. Hosted-provider governance, credential and egress controls,
corpus-scale performance, ANN recall, model migration/backfill,
retention/deletion, drift monitoring, and stochastic quality gates remain
unresolved. Production boot remains intentionally refused.
