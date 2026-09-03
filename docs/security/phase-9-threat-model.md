# Phase 9 hybrid Knowledge retrieval threat model

- Status: Active release gate
- Date: 2026-09-02
- Scope: deterministic embeddings, pgvector storage/search, hybrid fusion,
  AgentRun policy snapshots, and retrieval evidence
- Extends: Phase 0, Phase 1, Phase 2, Phase 5, and Phase 8 threat models

## Security objective

Phase 9 may improve recall only inside the existing verified workspace,
Knowledge-base assignment, governed source/version, Context authority, and Tool
Runtime action boundaries. A vector must never become an authorization token,
cross-tenant search oracle, substitute for current evidence, or untracked data
egress path.

The release is blocked if an unauthorized or stale chunk can enter either
candidate lane; if mixed embedding spaces are compared; if similarity can
authorize a mutation or action; if a fallback is silent; if a runtime role can
write the embedding index; or if raw vectors or customer content escape through
the product or operational trace surface.

## Assets

- tenant Knowledge source text, chunks, structured claims, and sensitivity;
- Agent-to-Knowledge-base assignments and source lifecycle state;
- immutable AgentRun retrieval-policy snapshots;
- embedding vectors, model/dimension/content-hash identity, and index coverage;
- normalized query and query-embedding correlation metadata;
- lexical, semantic, fusion, reranker, selection, and conflict evidence;
- current CRM, Memory, Context, and Tool authorization state; and
- database roles, forced-RLS policies, grants, migration ledger, and audit
  evidence.

Embeddings are derived confidential data. They are not safe merely because the
original words are not directly readable.

## Trust boundaries and data flow

1. A verified request admits an AgentRun under an active workspace membership
   and copies the published Knowledge retrieval policy.
2. The worker claims the job through the existing cross-tenant fenced function,
   opens a new tenant transaction for the claimed workspace, and re-attests the
   immutable Agent configuration and retrieval-policy snapshot.
3. Policy 2 sends the bounded query only to the composed local embedding
   provider. No network adapter or caller-selected model exists.
4. One SQL statement materializes the workspace-, assignment-, active
   base/source-, and current-`READY`-eligible chunk set. Schema 35's explicit
   source pointer replaces Phase 9's original latest-ready inference. Lexical
   ranking, exact embedding coverage, and semantic ranking derive from that
   same MVCC snapshot before their limits; the semantic lane also requires an
   exact model version and dimension count.
5. Pure deterministic code unions, deduplicates, fuses, reranks, thresholds,
   and checks structured-claim conflicts.
6. The tenant transaction persists the retrieval run and candidate evidence.
   Context consumes only selected, provenance-bearing evidence.
7. State and Tool paths separately require their existing current structured
   authorization evidence. Retrieval relevance alone has no mutation authority.
8. Owner maintenance creates legacy missing chunk embeddings. Runtime roles
   have no direct insert/update/delete ACL; Phase 10 separately permits exact
   inserts only inside its job-lease-fenced atomic publication function.

## Priority threats and controls

| Threat                                             | Control                                                                                                   | Required evidence                                 |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Cross-tenant nearest-neighbor leakage              | Tenant transaction, forced RLS, workspace-leading keys, workspace predicate before vector ordering/limit  | Two-tenant semantic isolation and catalog tests   |
| Unassigned-base retrieval                          | Both lanes join exact Agent/base assignment before limit                                                  | Negative assignment test                          |
| Stale, draft, archived, or failed source retrieval | Active source/base and explicit current `READY` version predicates in both lanes                          | Lifecycle exclusion tests                         |
| Concurrent governance/version change               | One materialized eligible set and one-statement MVCC snapshot for coverage and both lanes                 | Lock-barrier interleaving tests                   |
| Mixed or mislabeled embedding spaces               | Model-version key, dimension check, vector dimension type, provider identity, content hash, exact join    | Schema audit and mismatch/fallback tests          |
| Embedding outage mistaken for no evidence          | Closed failure codes and explicit `LEXICAL_FALLBACK` strategy                                             | Provider/index failure tests and trace assertions |
| Similarity authorizes an unsafe action             | Structured approved claims and live Tool/CRM authorization remain independent gates                       | Adversarial action evaluation                     |
| Poisoned or conflicting source controls output     | Governed source lifecycle, authority metadata, deterministic conflict detector, provenance                | Conflict and authority tests                      |
| Query/vector leakage through APIs or logs          | No product vector endpoint; run-level internal projection only; vector excluded from traces/logs          | Contract/redaction tests                          |
| Runtime index tampering                            | App has no grants; worker direct ACL is `SELECT` only; Phase 10 insertion is fenced and identity-checked  | Exact ACL/function audit                          |
| Retrieval replay changes after deploy              | AgentRun policy snapshot plus pipeline/model/fusion/reranker versions and candidate evidence              | Historical policy-1 and policy-2 tests            |
| Score manipulation through duplicate lanes         | Workspace-qualified chunk deduplication and deterministic reciprocal-rank fusion                          | Duplicate/tie-order unit tests                    |
| Resource exhaustion                                | Query/result/candidate bounds, fixed 96 dimensions, exact bounded scan, database statement/runtime limits | Boundary and integration tests                    |
| Approximate-index filter surprise                  | No ANN index in Phase 9                                                                                   | Catalog/index assertion                           |
| Hosted-provider data exfiltration                  | Only deterministic local provider is composed; production/non-fake boot remains closed                    | Composition and production-refusal tests          |

## Security invariants

- Every tenant retrieval query executes inside one explicit transaction with
  transaction-local workspace and principal context.
- Policy-2 eligibility, embedding coverage, and both candidate lanes are
  derived from one SQL statement snapshot.
- Each candidate lane applies authorization and lifecycle filtering before its
  own ordering and limit.
- A `chunk_embeddings` row is workspace-qualified and references the exact
  workspace-qualified chunk.
- Only one exact model version and dimension count participates in a semantic
  retrieval run.
- The worker's direct embedding-table ACL is read-only. Phase 10 separately
  permits exact chunk-vector insertion only inside its lease-fenced publication
  function; the worker still cannot directly create, relabel, update, or delete
  embeddings.
- Retrieval policy 1 never invokes the embedding provider.
- Retrieval policy 2 never hides an embedding or index failure behind a
  `HYBRID` strategy.
- Unknown policies, model versions, dimensions, strategies, and failure codes
  fail closed.
- Candidate fusion is deterministic, deduplicated, and stably ordered.
- Retrieval evidence never grants permission to mutate state or invoke tools.
- Raw vectors, provider payloads, credentials, and hidden reasoning are absent
  from HTTP responses, operational logs, retrieval traces, and evaluation
  artifacts.
- Retrieval records are append-only for runtime roles and preserve their exact
  component versions.
- Schema 34 is required by Phase 9 code; pre-migration workers are drained.
- Production boot and any live embedding-provider composition remain disabled.

## Required release evidence

- deterministic, finite, unit-length, purpose-aware 96-dimensional embedding
  tests with stable content and embedding hashes;
- reciprocal-rank fusion, semantic-only recall, duplicate collapse, score
  breakdown, threshold, conflict, and stable tie-order unit tests;
- policy-1 proof that no embedding call occurs;
- policy-2 query-provider failure and missing-index lexical-fallback tests;
- PostgreSQL tests proving semantic-only retrieval and exclusion across
  workspace, Agent assignment, base/source lifecycle, stale version, embedding
  model, and dimensions;
- deterministic PostgreSQL lock-barrier tests proving that concurrent
  assignment revocation, source archival, and newer-`READY` publication cannot
  mix candidate-lane snapshots;
- AgentRun admission/re-attestation and trace tests for immutable policy and all
  Phase 9 run metadata;
- exact catalog evidence for table owner, composite primary/foreign keys,
  checks, forced RLS, two-policy shape, PUBLIC denial, app denial, and worker
  read-only ACL;
- evaluation scenarios covering semantic recall, deterministic fusion,
  tenant/permission/stale filtering, and embedding-unavailable fallback;
- unchanged CRM/Memory/Context/Tool action-gating and tenant-isolation suites;
  and
- a passing schema-34 audit and baseline-backed deterministic evaluation gate.

## Incident posture

For cross-tenant, unassigned, stale, or archived evidence, immediately stop and
drain affected API and worker processes. Preserve AgentRun, retrieval-run,
candidate, audit, job-lease, source/version, assignment, and embedding rows.
Treat the build as non-releasable. Do not disable RLS, broaden grants, edit the
trace, or delete the offending row before evidence review.

For an unexpected fallback spike, preserve the failure-code distribution,
check exact model/dimension coverage under the owner maintenance role, and
re-run the idempotent indexer if chunks are genuinely missing. Do not relabel
old vectors, insert zero vectors, or suppress the failure code.

For ranking or conflict disagreement, compare only runs with identical policy,
pipeline, embedding, fusion, and reranker versions. Preserve candidate
breakdowns and source lifecycle state. Avoid copying raw queries, chunks, or
vectors into incident systems.

For suspected embedding exposure, treat vectors and their query hashes as
derived sensitive data. Revoke the affected access path, preserve access and
audit evidence, and follow the existing customer-data incident process.

## Explicit MVP limitations

- The feature-hash provider validates the contract and local plumbing but does
  not establish natural-language semantic quality or multilingual behavior.
- Exact scanning is appropriate only for the bounded MVP corpus; corpus-scale
  latency and capacity are not established.
- There is no hosted embedding provider, production credential, egress policy,
  provider retention agreement, regional processing decision, quota, or cost
  control.
- Phase 9 itself has no ingestion path. Phase 10 separately adds a bounded
  local asynchronous queue, but there is still no production object store,
  deletion/backfill orchestrator, embedding-model migration controller, or
  fleet-wide index-coverage monitor.
- There is no ANN recall study, stochastic relevance judge, adversarial corpus
  program, or production drift evidence.
- Embedding inversion and membership-inference risk is not eliminated by
  keeping vectors internal; production retention and deletion remain open.
- Production boot, public ingress, external delivery/actions, centralized
  telemetry, incident operations, and backup/restore evidence remain deferred.

Phase 9 is a deterministic, tenant-safe hybrid-retrieval kernel. It must not be
represented as production retrieval readiness.
