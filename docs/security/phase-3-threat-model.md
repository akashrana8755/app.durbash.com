# Phase 3 state-intelligence threat model

## Scope and security goals

Phase 3 adds deterministic post-turn CRM extraction, durable Memory decisions,
incremental summaries, and state-decision traces to the local kernel. This
model extends the [Phase 1 threat model](phase-1-threat-model.md); all Phase 0–2
identity, tenant, transaction, job-fence, context, tool, and trace controls
remain mandatory.

The Phase 3 security goals are:

- only an immutable `state_policy_version=1` AgentRun snapshot may use the new
  promotion policy;
- only the exact admitted inbound customer message may authorize a candidate;
- extraction is a proposal, while CRM and Memory application services remain
  authoritative for decisions;
- a stale, duplicated, conflicting, restricted, cross-contact, or cross-tenant
  candidate cannot silently become active truth;
- state work cannot change the already-durable AgentRun response or perform an
  external action; and
- traces remain attributable and useful without returning raw customer text,
  proposed Memory content, sensitive values, prompts, provider payloads, or
  hidden reasoning.

## Assets

- Immutable AgentRun policy snapshots and state-processing lifecycle.
- CRM field candidates, live CRM values, changes, evidence, and versions.
- Memory candidates, active records, semantic identity hashes, evidence,
  reinforcement counts, supersession lineage, and conflict state.
- Conversation summaries, versions, and through-sequence bounds.
- State-processing decision traces, audit records, outbox events, jobs, and
  lease fences.
- Customer messages and restricted identifiers that must not leak into state
  traces or unsupported durable state.

## Trust boundaries

1. Published agent configuration to the immutable AgentRun policy snapshot.
2. A completed AgentRun and persisted input message to the `post-turn` job.
3. Untrusted message text to the closed deterministic extractor.
4. Extracted proposals to CRM and Memory application commands.
5. Candidate identity/evidence to joined tenant, run, conversation, contact,
   and message lineage checks.
6. Current CRM/Memory state to concurrency, staleness, reinforcement,
   supersession, and conflict decisions.
7. Accepted decisions to the optimistic conversation-summary merge.
8. Tenant trace tables to the permission-projected internal trace response.
9. Transactional state/audit/outbox writes to local capture dispatch.

Everything crossing these boundaries is untrusted until the receiving layer
validates workspace, contact, run, message, policy, permission, schema,
evidence, freshness, version, and fence as applicable.

## Priority threats and implemented controls

| Threat                                                                     | Phase 3 control and evidence                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A mutable flag enables state promotion after admission                     | Admission stores the non-negative state-policy value on the AgentRun. The worker compares it with the immutable published configuration and accepts only policy 0 or 1. Active-pointer changes do not rewrite admitted work.                                                                                                                                                                                          |
| An unknown policy silently falls back to legacy behavior                   | Unsupported values fail worker re-attestation. Policy 0 alone takes the legacy candidate-only post-turn branch.                                                                                                                                                                                                                                                                                                       |
| A prompt, document, assistant response, or future message becomes evidence | `deterministic-state-extractor-v1` receives only the completed run's exact persisted inbound customer message. Knowledge, retrieved context, assistant output, and later messages do not enter its extraction input.                                                                                                                                                                                                  |
| A caller attaches another contact's or conversation's evidence             | CRM and Memory repositories join the completed source run, conversation contact, input message, customer direction, and persisted status under tenant scope before inserting a candidate. Mismatches fail closed.                                                                                                                                                                                                     |
| A client or worker crosses workspaces                                      | Forced RLS, transaction-local tenant context, workspace-leading keys, workspace-qualified foreign keys, least-privilege app/worker grants, and two-workspace canaries remain the isolation boundary.                                                                                                                                                                                                                  |
| Extractor output bypasses domain policy                                    | The worker passes typed proposals to CRM and Memory application services. It does not write accepted domain state directly. Live CRM definitions and Memory candidate rules are revalidated at application time.                                                                                                                                                                                                      |
| Vague language gains false precision                                       | The closed grammar records flexible/negotiable budget wording as `FALSE_PRECISION_DENIED` and emits no numeric CRM candidate. Unsupported text is a no-op.                                                                                                                                                                                                                                                            |
| Restricted identifiers become durable Memory or trace content              | The extractor emits only `RESTRICTED_SENSITIVITY_DENIED` metadata for the supported identifier shape. Memory policy rejects `RESTRICTED` candidates, and trace projections omit raw message/proposed content.                                                                                                                                                                                                         |
| An older CRM observation overwrites newer customer evidence                | CRM application compares persisted message occurrence time with the current field evidence and uses the message ID as a deterministic tie-break. Older evidence produces `CRM_STALE_EVIDENCE`; optimistic contact versions receive at most one bounded retry.                                                                                                                                                         |
| Validation failure partially increments CRM state                          | Live field definitions, values, and evidence freshness are validated before the contact version mutation. The candidate receives a terminal rejection/conflict, while dependency/internal failures abort the transaction.                                                                                                                                                                                             |
| Exact replay or changed replay duplicates a CRM write                      | A unique run/field candidate identity plus the CRM change correlation key returns the prior decision for exact replay. A changed candidate under that identity produces `CRM_CANDIDATE_REPLAY_MISMATCH`.                                                                                                                                                                                                              |
| Concurrent Memory candidates create two active values                      | The repository takes a tenant/contact/semantic-key advisory transaction lock, and migration 0030 adds a unique partial index for one active semantic key. Candidate insertion, decision, evidence, and lifecycle changes share the transaction.                                                                                                                                                                       |
| Repeated evidence is mistaken for independent reinforcement                | Memory evidence has a unique identity. Already-linked evidence from another run persists and returns `DUPLICATE` without changing evidence or reinforcement counts; a new evidence reference for the same semantic value increments reinforcement once. Exact candidate replay preserves its original terminal status/reason, and a completed state-run retry returns its stored result before candidate application. |
| A correction silently overwrites history                                   | Only high-confidence newer direct message evidence may produce `SUPERSEDED`. The old record becomes non-active, the new record links to it, and both candidate/evidence histories remain auditable.                                                                                                                                                                                                                   |
| A conflicting value remains exposed as unambiguous truth                   | A candidate without sufficient newer direct evidence becomes `CONFLICT`. Active retrieval filters a semantic key whose latest accepted/conflict candidate is unresolved, while retaining the prior record for history.                                                                                                                                                                                                |
| A stale worker commits after lease loss                                    | The post-turn handler starts and ends under the exact job owner/version/expiry fence. State, CRM, Memory, summary, audit, and outbox writes occur in the tenant transaction, so a thrown fence or policy error rolls them back.                                                                                                                                                                                       |
| A failed response is reported as awaiting state work forever               | A database trigger marks policy-enabled terminal AgentRuns without a response as `SKIPPED`. A dead-letter trigger marks exhausted policy-1 post-turn work `FAILED` with a sanitized code and attempt count.                                                                                                                                                                                                           |
| Summary text becomes a new authority                                       | Summary additions come from a closed deterministic mapping of accepted state decisions and known successful tool outcomes. The prior summary is only an optimistic merge base and does not authorize candidates or actions.                                                                                                                                                                                           |
| State trace leaks another domain's facts                                   | Trace access requires `agent:trace`; CRM candidates/changes require `crm:read`, Memory candidates require `memory:read`, and the state decision projection redacts domain-specific counts, arrays, and rejected observations when those permissions are absent. Semantic keys and evidence references are hashed in the bounded decision trace.                                                                       |
| State processing causes an external action                                 | The post-turn registry contains state persistence, audit, summary, and local outbox capture only. It does not expose scheduling, messaging, payment, or other external-action capabilities.                                                                                                                                                                                                                           |

## Security invariants

- Policy 0 never promotes a Phase 3 candidate; policy 1 never broadens the tool
  allowlist or context policy.
- Every Phase 3 candidate belongs to the same workspace, completed AgentRun,
  conversation, contact, and admitted customer message.
- No CRM field mutation occurs before live policy, value, lineage, freshness,
  idempotency, and optimistic-version checks pass.
- No active durable Memory is created from low-confidence, session-only, or
  restricted candidates.
- At most one active Memory record exists per tenant/contact/semantic key, and
  an unresolved key is not returned as active context.
- No post-turn state mutation survives a transaction failure or lost job fence.
- No state decision changes the completed response or claims an external action.
- No trace endpoint bypasses RLS or its CRM/Memory read permission gates.

## Validation evidence

- Unit tests cover the extractor's closed positive, correction,
  false-precision, restricted, and entity-bound cases; CRM validation/replay;
  and Memory decision, summary, and selection rules.
- The HTTP integration suite exercises preferred-channel CRM extraction and
  Memory creation, reinforcement, supersession, trace projection, and tenant
  isolation through the real worker/database path.
- Database security and catalog-audit gates cover migration 0030 tables, RLS,
  grants, tenant keys, foreign keys, and definer-function allowlisting.
- The pure `kernel.state.phase3.v1` evaluation scenarios cover direct CRM
  extraction, vague-budget denial, Memory creation/reinforcement,
  repeated-evidence deduplication, correction/supersession, weak/restricted
  rejection, and equal-strength conflict without external or database side
  effects.

These controls are release gates, not a claim of formal verification. Any
cross-tenant/contact state, stale-evidence overwrite, unsupported CRM mutation,
restricted-data retention, duplicate active Memory, unresolved conflict exposed
as truth, stale-worker mutation, or raw sensitive trace content is
release-blocking.

## Explicit MVP limitations and residual risk

- The extractor is an intentionally tiny English grammar. Paraphrases and
  unsupported languages usually produce no state; they do not fall back to an
  LLM.
- Hashes reduce trace disclosure but do not make a low-entropy domain value
  anonymous. Trace access and domain permission checks remain required.
- Collision resistance, PostgreSQL advisory locking, and database timestamp
  ordering are trusted; distributed multi-region ordering is not implemented.
- There is no customer-facing correction, Memory review, approval, retention,
  export, or deletion workflow.
- The provider, channel, tools, outbox publisher, and harness are local
  deterministic implementations. Live-provider retries, webhooks,
  reconciliation, delivery, and abuse controls are unproven.
- There is no production IdP, managed key/secret rotation, backup/restore proof,
  public ingress, rate limiting, or production observability backend.
- Embeddings, vector retrieval, LLM extraction/summarization/judging,
  generalized entity linking, and every external action remain deferred.

Production boot remains intentionally disabled. Setting
`state_policy_version=1` cannot enable any deferred capability.
