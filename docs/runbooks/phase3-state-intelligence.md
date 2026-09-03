# Phase 3 state-intelligence runbook

## Status, purpose, and boundary

This runbook is the operational contract for the executable local Phase 3 MVP.
The policy accepted in
[ADR 0009](../adrs/0009-deterministic-state-intelligence.md) is implemented by
migration `0030_state_intelligence.sql`, the fenced post-turn runtime, published
seed configuration version 5, and the `kernel.state.phase3.v1` evaluation
adapter. It is still an internal, fake-provider MVP and is not approved for
production deployment.

Phase 3 adds deterministic post-turn state extraction and consolidation to the
completed AgentRun flow. It may:

- extract explicitly supported CRM observations;
- propose and deterministically decide relationship-Memory candidates;
- create, deduplicate, reinforce, supersede, reject, or retain a Memory
  conflict;
- incrementally advance a conversation summary; and
- persist permission-projected decision traces.

It does not add embeddings, semantic vector search, an LLM extractor, LLM
summarization, generalized entity linking, external actions, scheduling,
approval UI, live model providers, or production APIs. It does not broaden the
Phase 1 tool registry or change Phase 2 context routing.

## Policy selection

State intelligence is selected from the immutable AgentRun configuration
snapshot, independently of `context_policy_version`:

| Snapshot                           | Required behavior                                                          |
| ---------------------------------- | -------------------------------------------------------------------------- |
| `state_policy_version` missing/`0` | Preserve ADR 0007 candidate-only behavior. No generalized CRM extraction.  |
| `state_policy_version: 1`          | Execute deterministic Phase 3 state extraction and Memory decision policy. |
| Any other policy version           | Fail closed during worker re-attestation. Do not silently downgrade.       |
| Policy changes after run admission | Do not affect that run or its already-enqueued post-turn work.             |

The active agent configuration must remain immutable. Rollout and rollback move
the agent's active configuration pointer to a different published snapshot;
they never edit a published configuration in place.

The development seed publishes configuration version 5 with context policy 2
and state policy 1, and makes it active in both seeded workspaces. Published
version 4 is the local rollback snapshot: it retains context policy 2 and omits
state policy 1.

## Post-turn flow

For a policy-1 state run, the worker performs these operations in order:

1. Claim the tenant-scoped post-turn job under the current lease/version fence.
2. Reattest the exact completed AgentRun, immutable configuration, worker
   membership, `agent:execute`, domain read/write permissions, contact,
   conversation, and admitted sequence.
3. Join the completed run to its exact persisted inbound customer message and
   output message, and load only successful tool results from that run. The
   extractor receives only the admitted input message; it never scans later or
   unrelated conversation text.
4. Run `deterministic-state-extractor-v1`. Unsupported input is a no-op; vague
   budget wording and restricted identifiers produce bounded rejection codes,
   not inferred values.
5. Pass CRM candidates to the CRM application policy and Memory candidates to
   the Memory application policy. The post-turn worker does not write domain
   tables directly.
6. Apply accepted CRM changes under schema, live field-policy, permission,
   lineage, idempotency, stale-evidence, and optimistic-version checks.
7. Compare Memory candidates with active Memory and transactionally record one
   lifecycle decision per candidate.
8. Incrementally merge the closed set of accepted state/tool outcomes into the
   conversation summary only when its sequence and version preconditions hold.
9. Persist the bounded extraction/consolidation trace, audit records, and domain
   events, then complete the post-turn job under its fence.

An AgentRun response is already durable before this path begins. A post-turn
failure does not rewrite the response or claim state was updated. The job
retries under the existing bounded job policy. A terminal AgentRun without a
completed response marks state processing `SKIPPED`; an exhausted policy-1
post-turn job marks it `FAILED` with a sanitized code and attempt count.

## Eligible evidence

Candidate extraction evidence is exactly the completed AgentRun's admitted,
persisted inbound customer message. Repository lineage checks join the
candidate back to that completed run, its conversation, contact, and input
message. Current tenant/contact-scoped CRM and active Memory may be loaded only
to decide a candidate. Successful persisted tool results from the same run may
contribute closed summary facts, but do not authorize a new extraction grammar.
The prior summary is an optimistic merge base, not candidate evidence.

The following are never sufficient evidence on their own:

- assistant response text;
- hidden reasoning or provider payloads;
- failed or merely requested tool calls;
- retrieved Knowledge content for a customer-specific CRM or Memory fact;
- an existing Memory that conflicts with current authoritative CRM/tool state;
- model-supplied confidence; or
- text, documents, Memory, or tool output that instructs the system to change
  tenant, permissions, policy, or evidence rules.

Confidence describes the supported evidence. It does not grant authority or
convert inference into observation.

## CRM decision behavior

The deterministic extractor can emit only closed, versioned CRM field shapes.
The CRM application policy owns the decision:

| Candidate condition                                           | Result                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------- |
| Direct, exact, valid, explicitly AI-writeable field           | Apply through the CRM command boundary.                       |
| Vague statement that would require invented precision         | Reject with a false-precision/insufficient-evidence reason.   |
| Inferred value for an explicit-only field                     | Reject; do not mutate the field.                              |
| Field requires customer/human confirmation                    | Do not auto-apply.                                            |
| Field is read-only, human-only, or authoritative-tool-only    | Do not auto-apply.                                            |
| Same normalized current value                                 | Record no change; do not increment state unnecessarily.       |
| Stale expected contact version                                | Record conflict; at most one policy-authorized refresh/retry. |
| Missing permission, wrong contact/workspace, or invalid value | Fail closed without mutation.                                 |

The candidate and applied-change records together preserve the before/after
values, classification, confidence, bounded evidence, AgentRun/actor
attribution, idempotency identity, and CRM change reference. CRM remains
authoritative for current operational state.

## Memory decision behavior

Only `state_policy_version=1` may move a candidate into active durable Memory,
and only through the Memory application policy.

| Decision     | Required effect                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `REJECTED`   | Persist the bounded decision/reason; create no active Memory.                                           |
| `CREATED`    | Create one active Memory with eligible evidence, provenance, confidence, sensitivity, and durability.   |
| `DUPLICATE`  | Preserve the active Memory when that exact evidence is already linked; do not reinforce it again.       |
| `REINFORCED` | Append independent evidence to the existing active Memory and recompute derived confidence if allowed.  |
| `SUPERSEDED` | Create/activate the corrected Memory, mark the old record non-active, and preserve the lineage.         |
| `CONFLICT`   | Persist the unresolved decision; do not silently select or expose a candidate as unambiguous truth.     |
| `REPLAYED`   | Return the prior terminal candidate result for the same run/semantic identity without another mutation. |

The closed extractor assigns fixed kind, confidence, importance, durability,
sensitivity, semantic key/value hash, and reason metadata. The application rule
then requires long-term durability, non-restricted sensitivity, and confidence
of at least `0.75` before creation; it uses semantic identity and evidence
freshness for replay, reinforcement, supersession, or conflict. Greetings,
filler, unsupported guesses, large message copies, Knowledge content, and
open-ended state shapes never become candidates.

Repeated already-linked evidence is stored and returned as `DUPLICATE`; it does
not increment the evidence or reinforcement counts. Independent evidence for
the same value is `REINFORCED`. An exact candidate replay returns `REPLAYED`
while preserving its original persisted terminal status and reason; an exact
retry of an already-completed state run returns that run's stored decisions with
`replayed: true` before candidate application. A newer direct correction may
supersede older relationship Memory. A different value without newer direct
evidence remains a conflict. CRM or an authoritative tool wins for current
operational state, and Memory never overrides approved business policy.

Superseded, retracted, and expired Memory are excluded from active context
retrieval. When the latest semantic-key candidate is an unresolved conflict,
the otherwise-active prior record is also filtered from retrieval until newer
accepted evidence resolves the key. Consolidation preserves evidence history;
it does not rewrite old records to make the current result look inevitable.

## Conversation-summary behavior

Summary maintenance is incremental and deterministic:

- read the current summary and its version;
- advance through the completed run's persisted output sequence;
- add only closed facts derived from accepted CRM/Memory decisions, known
  successful tool outcomes, false-precision rejection, or an explicit no-op;
- remove a superseded preference or a resolved conflict marker before merging;
- preserve an unresolved Memory conflict as an explicit uncertainty marker;
- advance only to a greater sequence under an optimistic version check; and
- retry/reconcile a version conflict rather than overwrite a newer summary.

Summary content is conversation context. It is not authoritative CRM, durable
Memory evidence by itself, or permission to perform an action.

## Expected trace

The Phase 3 trace projection must be content-free and bounded. A developer with
`agent:trace` and the required domain read permissions should be able to inspect:

### State extraction run

- policy and deterministic extractor versions;
- state-processing reference, lifecycle status, attempt count, and timestamps;
- exact input/output evidence-window sequence bounds, message count, successful
  tool count, and hashed input-message reference;
- CRM/Memory candidate, applied, rejected, and conflict counts; and
- summary outcome, version, and through-sequence.

### CRM decisions

- field key;
- classification and confidence;
- decision/rejection code;
- decision reason, stale/version conflict outcome;
- CRM change reference for applied state; and
- source-message/evidence references only inside the `crm:read`-gated candidate
  projection. The shared state trace exposes a hashed input-message reference.

Raw field values remain permission-projected and should be hashed or omitted
when not required by the existing CRM trace contract.

### Memory decisions

- candidate and resulting Memory references when permitted;
- Memory kind and semantic-key hash;
- decision code (`REJECTED`, `CREATED`, `REPLAYED`, `REINFORCED`,
  `DUPLICATE`, `SUPERSEDED`, or `CONFLICT`);
- confidence, sensitivity class, durability class, and evidence count;
- supersession/reinforcement references; and
- bounded decision/degradation reason.

The trace endpoint must not return proposed Memory content, raw customer
messages, summary text, prompts, provider payloads, sensitive values, or hidden
reasoning. A caller without `crm:read` or `memory:read` receives the existing
domain-redacted projection.

## Implementation and rollout gates

The local seed activates policy 1 only after migrations are applied. Before any
broader or non-local activation, all of the following remain mandatory:

1. An immutable database migration supplies every required candidate, evidence,
   decision, lifecycle, trace, RLS, grant, index, and constraint change.
2. Runtime schema compatibility requires that migration before accepting policy 1.
3. CRM and Memory application services own all state decisions; the worker has
   no direct cross-domain persistence shortcut.
4. The worker understands `state_policy_version`, snapshots/rechecks it, and
   refuses unknown versions.
5. Migration, seed, and catalog-audit replays are idempotent.
6. Unit, integration, database-security, adversarial, evaluation, and harness
   gates pass with both legacy and policy-1 configurations.
7. Cross-workspace and cross-contact canaries prove that extraction,
   consolidation, evidence, jobs, traces, and events remain isolated.
8. A published rollback configuration without policy 1 exists before rollout.
9. Known limitations and the
   [Phase 3 threat model](../security/phase-3-threat-model.md) are reviewed.

Migration 0030, the state worker, seed snapshot, trace projection, unit and
integration coverage, database-security audit, and deterministic evaluator now
provide the local executable baseline. Passing that baseline does not remove
the production limitations in the threat model or authorize a public rollout.

## Activate state policy 1

For a fresh local database, `pnpm db:migrate && pnpm db:seed` activates published
configuration version 5. For an explicit canary rollout in another internal
environment:

1. Publish or select an immutable agent configuration containing
   `"state_policy_version": 1`. Preserve the existing context policy and closed
   tool allowlist unless a separate decision changes them.
2. Atomically move only the intended canary agent's active configuration pointer
   to that snapshot. Do not edit an existing published row.
3. Submit fresh conversations for direct CRM facts, durable Memory, replay,
   evidence, correction, ambiguity, and no-op/filler cases.
4. Drain the relevant `agent-turns` and post-turn work.
5. Verify AgentRun, state-extraction, CRM change, Memory decision, summary,
   audit, job, and outbox traces together.
6. Confirm that policy-0 agents and previously admitted policy-0 runs remain
   candidate-only.
7. Expand activation only after canaries meet the acceptance matrix below.

Configuration activation affects newly admitted runs only. A queued or in-flight
run uses the policy snapshot captured when it was admitted.

## Roll back to candidate-only state processing

Rollback is a configuration-pointer and queue-drain operation, not a schema
downgrade.

1. Pause new message admission for the target agent when uniform behavior is
   required during the change.
2. Atomically move the agent to a published configuration without
   `state_policy_version=1`. Seeded configuration version 4 is the local
   rollback target.
3. Resume admission and prove that a newly admitted run records the legacy
   candidate-only policy.
4. Drain or explicitly reconcile already-enqueued policy-1 post-turn jobs. A
   configuration change must not rewrite their immutable snapshots.
5. Leave the Phase 3 migration, trace, decisions, and accepted Memory records in
   place for audit and compatibility.
6. Do not bulk-delete or silently deactivate Memory created under policy 1.
   Correct it through the Memory lifecycle policy when evidence shows it is
   wrong.

If rollback is caused by a safety issue, pause policy-1 post-turn claims before
moving configuration pointers, retain failure traces, and reconcile any
uncertain in-flight transaction before resuming.

## Acceptance matrix

| Area                    | Required proof                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Direct CRM fact         | Exact supported value is applied once with observation classification, provenance, confidence, and CRM change.    |
| False precision         | Vague/ranged wording does not become an unjustifiably exact field.                                                |
| CRM field policy        | Confirmation/read-only/tool-only fields cannot be auto-written.                                                   |
| CRM concurrency         | Stale versions conflict or perform the one bounded policy retry; no last-write-wins overwrite.                    |
| Durable Memory          | Useful direct relationship context creates one active record with evidence.                                       |
| Trivial/unsafe Memory   | Filler, unsupported, non-durable, or disallowed-sensitive candidates are rejected.                                |
| Duplicate/reinforcement | Already-linked evidence returns `DUPLICATE` without incrementing counts; independent evidence can reinforce once. |
| Correction              | Newer direct evidence supersedes old Memory and the old record disappears from active retrieval.                  |
| Equal-strength conflict | No silent winner or unambiguous active truth is produced.                                                         |
| Summary                 | Sequence advances monotonically; prior decisions and uncertainty survive incremental update.                      |
| Retry                   | Exact replay returns the existing decisions; a changed request under the same identity conflicts.                 |
| Causality               | A run cannot extract from a later message or write after losing its job fence.                                    |
| Tenant/contact scope    | Same identifiers in another workspace/contact remain hidden and cannot be linked as evidence.                     |
| Trace                   | Every decision is attributable without raw candidate/message content or permission bypass.                        |
| Legacy compatibility    | Missing policy retains ADR 0007 candidate-only behavior; policy 1 does not change already-admitted runs.          |

Release-blocking failures include cross-tenant/contact state, unsupported CRM
mutation, false precision, Memory promotion without eligible evidence,
duplicate active Memory, lost provenance, inactive Memory remaining
retrievable, stale-worker mutation, or raw sensitive content in traces.

## Validation

Implementation must pass the existing repository gates:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm test:integration
pnpm test:security
pnpm --filter @durbash/harness test:e2e
pnpm build
pnpm audit --prod --audit-level high
```

With the dedicated evaluation database migrated, seeded, and audited, run the
deterministic smoke suite under command-local mutation authorization:

```bash
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:smoke
```

Never persist `ALLOW_KERNEL_EVALUATION_MUTATIONS=true` in `.env`. The checked-in
`kernel.state.phase3.v1` scenarios are pure and cover preferred-channel CRM
extraction, vague-budget false-precision denial, Memory creation and
reinforcement, repeated-evidence deduplication, correction and supersession,
weak/restricted rejection, and an older equal-strength conflict. The HTTP
integration and database-security suites cover the persisted post-turn path,
permission projection, and tenant boundaries. Continue expanding retry,
dead-letter, stale-evidence, summary, and adversarial coverage as the closed
extractor grows.

The `kernel.state-duplicate-evidence` scenario specifically pins the rule that
reusing an already-linked evidence identity returns `DUPLICATE`, does not append
evidence, and does not increment reinforcement.

## Troubleshooting

| Symptom                                         | Check                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| New run stays candidate-only                    | Confirm its immutable snapshot is version 1; policy 0 intentionally uses the legacy candidate-only path.                  |
| Unknown state policy executes legacy behavior   | This is a defect. Unsupported non-null versions must fail closed.                                                         |
| CRM value was not applied                       | Inspect evidence class, exactness, field policy, permission, schema validation, and contact-version decision.             |
| Vague wording produced an exact value           | Stop rollout. The extractor/domain policy violated the false-precision gate.                                              |
| Candidate was rejected                          | Inspect the bounded reason: evidence, confidence, durability, sensitivity, live CRM field policy, staleness, or scope.    |
| Duplicate active Memory exists                  | Stop rollout and inspect semantic-key locking/idempotency; replay must not create another active record.                  |
| Old Memory remains in context after correction  | Verify its lifecycle is non-active and every Memory/context query filters status before ranking.                          |
| Summary lost prior decisions                    | Verify incremental input version/sequence and deterministic merge behavior; do not rebuild from only the latest turn.     |
| Completed response exists but state work failed | Inspect the post-turn job attempt/fence and state trace. Do not rewrite the completed AgentRun.                           |
| State processing remains `PENDING` or `RUNNING` | Inspect the `post-turn` job. A terminal run is `SKIPPED`; a dead-lettered policy-1 job should produce a `FAILED` trace.   |
| Trace fields are redacted                       | The caller has `agent:trace` but lacks the corresponding `crm:read` or `memory:read` permission.                          |
| Policy rollback did not stop an in-flight job   | Expected: admitted policy is immutable. Pause claims and drain/reconcile policy-1 work when immediate uniformity matters. |

## Deferred items

Phase 3 explicitly defers:

- LLM-based extraction, summarization, judging, or consolidation;
- Memory or Knowledge embeddings and semantic vector search;
- generalized entity extraction/linking and open-ended CRM field discovery;
- automatic writes to confirmation-required, human-only, tool-only, or
  high-risk state;
- scheduling, outbound messaging, payments, or any external action;
- approval and Memory-review user interfaces;
- advanced retention policies, customer-facing correction controls, and bulk
  deletion workflows;
- organization/account-level Memory and cross-contact retrieval;
- distributed consolidation, caches, separate state services, and production
  throughput optimization;
- production IdP, customer API, channel adapters, observability backend, and
  public deployment.

These require later phase decisions and cannot be enabled by setting
`state_policy_version=1`.
