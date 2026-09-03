# ADR 0009: Deterministic evidence-gated state intelligence

- Status: Accepted
- Date: 2026-09-01
- Supersedes in part: ADR 0007's candidate-only memory rule, and only for
  AgentRuns whose immutable snapshot has `state_policy_version=1`

## Context

Phase 1 proved a narrow post-turn path: after one completed canonical run, the
worker can advance a conversation summary and propose one deduplicated Memory
candidate from persisted message and tool evidence. Phase 2 made the read side
selective, ranked, conflict-aware, budgeted, and traceable. The kernel still
lacks a general write-side policy for turning completed-turn evidence into
structured CRM observations and curated relationship Memory.

User text, assistant text, model output, retrieved documents, existing Memory,
and tool arguments remain untrusted. A plausible extraction is not authority.
State intelligence must preserve the distinction between direct observation,
inference, and authoritative confirmation; reject false precision; keep CRM and
Memory responsibilities separate; and make every accepted or rejected decision
explainable without storing hidden reasoning.

ADR 0007 deliberately prohibited automatic Memory promotion until an explicit
contract and policy existed. This ADR defines that narrow contract. It does not
relax any other ADR 0007 boundary.

## Decision

Use a versioned, deterministic, post-turn state-intelligence pipeline. The
pipeline may propose state from a bounded completed-turn evidence window, but
only CRM and Memory application policies may decide and persist domain state.

### Versioned activation

- Agent configuration gains an immutable `state_policy_version` snapshot.
- Missing `state_policy_version` means the legacy candidate-only behavior from
  ADR 0007. It does not authorize durable Memory promotion or generalized CRM
  extraction.
- `state_policy_version=1` enables the policy in this ADR.
- An unsupported non-null version fails closed during admission or worker
  re-attestation; it never falls back to a more permissive policy.
- Admission snapshots the state-policy version with the AgentRun. A later agent
  configuration change cannot alter queued or in-flight post-turn behavior.
- State-policy activation is independent of `context_policy_version`. Phase 2
  context planning remains the read-side policy.

### Evidence boundary

The post-turn processor operates only after the AgentRun is durably terminal and
successful. Its bounded evidence window may contain:

- the admitted customer message and explicitly selected earlier customer
  messages no later than the run's admitted conversation sequence;
- the prior versioned conversation summary, treated as compressed context and
  never as stronger evidence than its cited messages;
- successful persisted CRM changes and authoritative tool results from the same
  AgentRun; and
- existing workspace/contact-scoped CRM and active Memory needed for
  comparison, deduplication, or conflict detection.

Assistant response text can help maintain conversational continuity but cannot
independently prove a CRM value, Memory fact, tool success, or external action.
Failed, cancelled, superseded, interrupted, or non-terminal runs cannot produce
durable state. Evidence from a later conversation sequence, another contact, or
another workspace is ineligible.

Every candidate carries bounded evidence references, an extraction-policy
version, a deterministic classification, and a deterministic confidence value.
Confidence is descriptive metadata; it cannot convert an inference into an
observation or bypass a write/confirmation policy.

### Deterministic extraction

Kernel Phase 3 uses a closed, versioned deterministic extractor. It recognizes
only explicitly supported grammars, fields, entity references, and Memory
shapes. Unknown, vague, contradictory, oversized, or unsupported input produces
a bounded rejection/degradation, not a guessed state update.

The extractor produces candidates; it does not write domain tables. Candidate
order, normalization, keys, confidence, and decisions must be stable for the
same policy version and source snapshot.

LLM extraction, LLM summarization, embeddings, semantic vector retrieval,
generalized entity linking, and model-generated consolidation remain outside
`state_policy_version=1`.

### CRM extraction and mutation

CRM remains the source of truth for current structured business state.

- A candidate may be auto-applied only when the customer directly states a
  value, the value is representable without false precision, the field's
  server-side policy allows an explicit AI write, and schema, permission,
  evidence, and optimistic-version checks all pass.
- Inferred, ambiguous, confirmation-required, authoritative-tool-only,
  human-only, or read-only values are not auto-applied. They are rejected or
  retained as non-authoritative proposals when the implementation has an
  explicit proposal contract.
- All accepted changes pass through the CRM application command boundary. The
  extractor and post-turn orchestrator never write CRM tables directly.
- A change records classification, confidence, evidence, source AgentRun,
  actor, before/after values, idempotency identity, and a `CRMChange` record.
- A stale version produces a conflict. The processor may perform one bounded
  refresh and re-evaluation when the policy allows it; last-write-wins is not a
  general fallback.
- Memory or assistant text cannot override current authoritative CRM/tool state.

### Memory candidate decisions

Memory remains curated relationship context, not a transcript or second CRM.
For `state_policy_version=1`, the Memory application layer may promote a
candidate to active durable Memory only when all of the following hold:

1. The candidate is useful beyond the current turn and belongs in Memory rather
   than CRM, Knowledge, Conversation, or tool state.
2. Its content is specific without inventing detail, supported by eligible
   direct or authoritative evidence, and assigned a bounded semantic key.
3. Its sensitivity and durability are allowed by the closed Phase 3 policy.
4. The actor has `memory:write`, the workspace/contact scope is valid, and all
   evidence references resolve within that scope.
5. Comparison with current active Memory yields an unambiguous deterministic
   decision.

The decision outcomes are:

- `REJECTED`: trivial, unsupported, non-durable, disallowed, ambiguous, or
  otherwise invalid; no active Memory is created.
- `CREATED`: a new active Memory is persisted with evidence and provenance.
- `DUPLICATE`: equivalent evidence is already represented; no second active
  Memory is created.
- `REINFORCED`: new independent evidence is appended to an equivalent active
  Memory and its derived confidence may be recomputed under the same versioned
  policy.
- `SUPERSEDED`: newer direct evidence changes an existing semantic fact; the old
  record becomes non-retrievable as active state and the new record preserves
  the supersession link.
- `CONFLICT`: similarly authoritative/current evidence cannot be resolved; the
  processor does not silently promote a winner or expose either candidate as
  unambiguous active truth.

Promotion is transactional with its candidate decision, evidence links, audit,
and domain event. Existing evidence is appended or linked, never rewritten to
hide history. Superseded, retracted, and expired Memory is excluded from active
retrieval.

This is the sole exception to ADR 0007's no-automatic-promotion rule. Runs
without an exact `state_policy_version=1` snapshot remain candidate-only.

### Conversation summaries

Summary maintenance is deterministic and incremental. It reads the prior
summary version plus eligible new evidence, advances only to a greater message
sequence, preserves unresolved actions and uncertainty, and applies an
optimistic version check. A summary is context, not an authoritative CRM or
Memory record, and cannot by itself authorize later state promotion.

### Jobs, fencing, and idempotency

State processing remains post-turn and async-capable. Finalization emits durable
work instead of embedding extraction and consolidation in the synchronous
response path.

- Jobs are tenant-scoped, bounded, contact-partitioned where state can conflict,
  and protected by the existing lease-version fence.
- Stable dedupe/idempotency identities prevent one AgentRun or candidate
  decision from applying twice.
- Retries re-read authoritative state and return the recorded decision for an
  exact replay. Changed input under the same key is a conflict.
- A post-turn failure does not rewrite a completed AgentRun or fabricate a
  successful state update. It remains visible and retryable/dead-lettered under
  bounded job policy.
- The Phase 3 pipeline performs no external action and cannot enqueue one by
  interpreting customer or model text.

### Trace and observability

The durable trace must permit deterministic evaluation and failure attribution
without exposing raw state content or chain-of-thought. It records:

- state-policy and extractor versions;
- bounded evidence-window references and sequence limits;
- candidate counts and normalized decision codes;
- CRM field keys, classifications, confidence, change references, and conflicts;
- Memory kinds/semantic-key hashes, lifecycle outcomes, evidence counts, and
  resulting Memory references;
- summary input/output versions and through-sequence;
- timings, retries, degradations, terminal status, and sanitized failure code.

Trace APIs remain tenant-scoped and permission-projected. CRM and Memory details
require their corresponding read permissions. Raw customer messages, proposed
Memory content, summary text, model prompts/provider payloads, and sensitive
values are omitted or represented by bounded hashes.

### Evaluation and release gate

Phase 3 is not accepted by one canonical happy path. Deterministic scenarios
must cover direct facts, vague statements, unsupported precision, duplicate
evidence, reinforcement, preference correction, supersession, equal-strength
conflict, stale/expired Memory, restricted sensitivity, optimistic-version
races, exact retry, cross-contact and cross-workspace attempts, and trace
redaction.

Cross-tenant/contact state, unsupported CRM writes, false precision, promotion
without eligible evidence, duplicate active Memory, lost provenance, and
inactive Memory remaining retrievable are release-blocking regardless of an
aggregate evaluation score.

## Relationship to ADR 0007

ADR 0007 remains authoritative for context provenance, tool capability
intersection, external-action claims, trace projection, and candidate-only
behavior for every run that does not snapshot `state_policy_version=1`.

This ADR supersedes only these ADR 0007 statements:

- that Memory candidates are never automatically promoted; and
- that automatic Memory promotion is wholly outside the executable policy.

For policy 1, promotion is allowed only through the deterministic Memory
application decision defined above. Model text still cannot become durable
Memory merely because it sounds plausible.

## Consequences

- Phase 3 can improve CRM and relationship state after a completed turn without
  making the LLM an authority.
- State decisions become reproducible, auditable, tenant-scoped, and safe to
  retry.
- CRM and Memory continue to store different representations from the same
  evidence.
- The implementation needs explicit candidate-decision and consolidation
  application contracts, durable trace, and a migration before policy 1 can be
  activated.
- Existing AgentRuns and legacy configurations retain their prior behavior.

## Rejected alternatives

- **Trust a model-provided confidence threshold:** confidence cannot establish
  evidence class, permission, or field policy.
- **Write extracted state directly from the worker:** this bypasses module
  validation, conflict handling, idempotency, and audit.
- **Promote every non-filler message:** most turns are not durable relationship
  state and this creates privacy, contradiction, and retrieval-quality failures.
- **Use last-write-wins for conflicts:** recency alone cannot override stronger
  authoritative state or similarly strong contradictory evidence.
- **Run extraction in the response path:** state maintenance is not required to
  answer the completed turn and must not increase synchronous failure coupling.
- **Add embeddings or an LLM extractor now:** those expand the probabilistic and
  operational surface without being required for the deterministic Phase 3 MVP.
