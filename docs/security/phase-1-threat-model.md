# Phase 1 MVP threat model

## Scope and security goals

Phase 1 adds tenant CRM/contact state, local conversations and messages,
AgentRuns, context projections, model/tool traces, knowledge retrieval,
post-turn summaries, and memory candidates to the Phase 0 kernel. It must
preserve tenant isolation, execute only current authorized capabilities, keep
responses causally tied to their admitted message, prevent stale-worker and
duplicate writes, and avoid promoting unsupported model claims to business
state.

This threat model extends the [Phase 0 threat model](phase-0-threat-model.md).
The Phase 0 identity, RLS, role separation, idempotency, audit, secret hygiene,
and internal-route controls remain mandatory.

Phase 3 changes the policy-1 post-turn state boundary and is covered separately
by the [Phase 3 threat model](phase-3-threat-model.md). This document remains
authoritative for AgentRun execution, model/tool use, the policy-0 legacy
candidate path, and all controls inherited by Phase 3.

## Assets

- Contact fields, field evidence, opportunities, and CRM change history.
- Conversation ownership, automation mode, messages, sequence, and status.
- Published agent configuration and execution snapshots.
- AgentRun state, limits, leases, events, model/tool metadata, and output.
- Context selections, memory, knowledge sources/chunks, retrieval evidence, and
  post-turn candidates.
- Tenant-scoped audit, jobs, outbox events, trace/correlation identifiers, and
  idempotency records.

## Trust boundaries

1. Browser or channel-shaped HTTP input to strict request contracts.
2. Verified identity/membership to tenant-scoped API transactions.
3. Application admission transaction to the durable PostgreSQL job queue.
4. Cross-tenant claim function to a tenant-scoped worker transaction.
5. Conversation, CRM, memory, and retrieval data to the context package.
6. Context and tool schemas to the fake model boundary, and model output back
   to the runtime.
7. Authorized tool proposal to a domain mutation or deterministic read
   adapter.
8. Completed run/tool evidence to the policy-0 candidate path or the separately
   governed Phase 3 state-processing path.
9. Tenant trace tables to the projected internal trace response.

Everything crossing these boundaries is untrusted until the receiving layer
validates identity, scope, schema, permission, version, status, and evidence as
applicable.

## Priority threats and controls

| Threat                                                                 | Phase 1 control and evidence                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A client, model, or document selects another workspace                 | Tenant scope comes only from verified auth plus active membership. Forced RLS and workspace-leading composite keys/FKs cover every Phase 1 table. The seed reuses UUIDs across two workspaces and integration/security tests prove hiding.                                                                     |
| Duplicate message or changed replay creates another run                | Normalize before hashing; reserve the operation idempotency key; independently lock and compare the channel-message key/body; return the original IDs for exact replay and `409` for changed content.                                                                                                          |
| Two workers execute turns for one conversation concurrently            | Partition jobs by conversation; claim at most one per tenant/queue/partition; enforce one `RUNNING` sibling with a partial unique index.                                                                                                                                                                       |
| A stale worker commits after its job is reclaimed                      | Worker-only job-fence assertion checks workspace, owner, version, status, and expiry inside handler transactions. Completion/failure functions and AgentRun/tool writes also check monotonically increasing lease fences.                                                                                      |
| A partial run repeats an uncertain side effect after a crash           | Do not resume an expired non-terminal AgentRun in Phase 1; terminalize it as `AGENT_RUN_INTERRUPTED`. Tool-call reservation and argument hashes make completed call replay explicit.                                                                                                                           |
| An older run reads a future message or replies over a newer turn       | Snapshot input sequence and conversation version at admission; bound conversation context to that sequence; recheck the version before execution and final output persistence; suppress superseded output.                                                                                                     |
| Permissions, ownership, config, or agent status change after admission | Reattest worker service permissions, AI/HYBRID ownership, AUTOPILOT, active agent, published config, provider/model, tool registry, context policy, allowed tools, and limits immediately before executing. Fail closed on drift.                                                                              |
| Prompt injection grants a tool or changes policy                       | Label system/config as instructions and all retrieved/user content as data; select context deterministically; expose only the intersection of the closed registry, config allowlist, environment, capability, and permission checks.                                                                           |
| Model arguments forge tenant/contact/run identity                      | Reject reserved server-derived keys recursively. Bind identity from the verified AgentRun scope and validate closed input/output schemas.                                                                                                                                                                      |
| Model performs an unapproved or high-risk action                       | Phase 1 risk policy executes only reads and low-risk internal writes. The runtime does not implement approval for medium/high-risk tools, so they cannot execute. The viewing tool is read-only and never schedules.                                                                                           |
| CRM state is overwritten from an inference or race                     | The only write accepts the explicit `budget_max` field with message evidence, classification, confidence, an expected contact version, and current permissions. Persist the tool record, CRM change, audit, and outbox evidence.                                                                               |
| The answer invents availability or claims scheduling                   | Offer slots only after reliable assigned knowledge evidence and a successful authoritative availability result for the validated property/day. The stored result and answer explicitly say `scheduled: false`.                                                                                                 |
| Model text becomes durable memory without support                      | Policy 0 proposes and traces a candidate without automatic promotion. Policy 1 is not model-directed: it uses the closed deterministic Phase 3 extractor plus Memory application rules, lineage, confidence, durability, sensitivity, consolidation, and conflict gates described in the Phase 3 threat model. |
| Trace access leaks prompts, hidden reasoning, or another domain's data | Require `agent:trace`, retain forced RLS, apply CRM/knowledge/memory read gates, cap each section, and use fixed projections. Exclude raw prompts/context, raw provider payloads, proposed memory text, and chain-of-thought; expose hashes, redacted arguments, and safe result summaries.                    |
| Unbounded input/context/output causes resource exhaustion              | HTTP body and message-byte limits, bounded list/trace reads, total/per-source context budgets, fixed model/tool/step limits, timeouts, queue lease/attempt limits, and worker drain timeout.                                                                                                                   |

## Security invariants

- No Phase 1 tenant read or write executes without transaction-local verified
  workspace/principal context.
- No AgentRun executes unless the admitted config and current authorization,
  ownership, automation, and conversation-version checks all pass.
- No worker mutation succeeds outside both its current job fence and the
  relevant AgentRun/tool version fence.
- No model-visible argument can supply an authoritative tenant or domain scope.
- No CRM mutation, availability claim, summary assertion, Memory candidate, or
  policy-1 Memory promotion is accepted without the corresponding persisted
  evidence and domain policy.
- No final response from a superseded run is inserted into the conversation.
- No trace endpoint exposes raw chain-of-thought or bypasses tenant/domain read
  authorization.

## Explicit MVP limitations and residual risk

- Authentication uses a shared local development JWT secret; the harness may
  store a custom token in browser local storage.
- The provider, local channel, viewing adapter, and outbox publisher are
  deterministic fakes. Real provider idempotency, webhook verification,
  external reconciliation, delivery receipts, and scheduler authorization are
  unproven.
- Interrupted runs fail conservatively; there is no checkpoint resume or
  operator reconciliation workflow.
- Medium/high-risk approval, Memory review/correction UI, data retention and
  deletion, rate/abuse control, and customer-facing authorization are deferred.
- PostgreSQL is the queue and throughput boundary. Distributed scheduling,
  multi-region ordering, and failover behavior are not established.
- There is no production IdP, edge TLS/ingress policy, managed secret rotation,
  backup/restore proof, or public-network hardening. Production boot is
  intentionally rejected.

## Release evidence

A Phase 1 MVP change is acceptable only when formatting/lint/architecture/type
checks, unit tests, migration/catalog audit, database security tests, the real
HTTP + worker integration flow, deterministic evaluation, harness E2E, build,
secret scan, and production dependency audit pass. Cross-tenant access,
authorization bypass, stale-lease mutation, duplicate write, unsupported
business-state promotion, or a false external-action claim is release-blocking
regardless of aggregate evaluation score. Changes to policy-1 extraction or
durable state must also satisfy the
[Phase 3 threat model](phase-3-threat-model.md).
