# ADR 0007: Evidence-gated context, tools, and memory

- Status: Accepted (candidate-only Memory rule partially superseded by ADR 0009)
- Date: 2026-08-31

ADR 0009 supersedes only the prohibition on automatic Memory promotion, and
only for AgentRuns whose immutable snapshot has `state_policy_version=1`. All
other runs remain candidate-only, and all context, tool, evidence, tenant, and
trace decisions in this ADR remain in force.

## Context

User messages, retrieved documents, memory, and model output are untrusted
inputs. They must not select a tenant, grant a capability, mutate CRM state,
claim an external action, or become durable relationship memory merely because
they sound plausible. At the same time, the Phase 1 slice needs enough context
and tooling to prove an end-to-end useful turn.

## Decision

Use explicit authority, provenance, permission, schema, and persisted evidence
at every boundary.

### Context is data with provenance

The deterministic context builder loads only enabled, tenant-scoped sources:
system policy, published agent configuration, conversation history through the
admitted sequence, CRM state, active memory, assigned active knowledge, and
persisted tool results. Candidates carry source type, reference, authority,
sensitivity, provenance, permission decision, priority, and estimated token
cost. Required items fail the build if they cannot fit; optional items are
selected deterministically within total and per-source budgets.

System policy and agent configuration are the only model instructions. CRM,
tool results, conversation, memory, and retrieved knowledge are business data,
never policy; their individual authority and trust labels remain explicit.
Context builds persist normalized selection and exclusion trace rather than
raw hidden reasoning. A successful CRM tool invalidates only the CRM source and
causes a bounded selective rebuild.

### Tools are a closed capability surface

The model sees only the intersection of the closed server registry, the
published config allowlist, runtime environment, workspace capabilities, and
current actor permissions. Tool names are namespaced and versioned; input and
output use closed JSON schemas. Model arguments cannot contain server-derived
workspace, principal, agent, run, conversation, contact, message, or execution
identity. Those values come from the verified execution scope.

Phase 1 executes only `READ` and `LOW_RISK_WRITE` tools. Medium/high-risk writes
require a future approval path and are not executed. Calls are reserved using a
stable tool-call identity and argument hash, so an exact replay returns the
stored outcome while changed arguments conflict. Mutating tools additionally
use domain version preconditions and record redacted arguments, result
summaries, audit, and append-only change evidence.

The concrete Phase 1 surface is deliberately narrow:

- `crm.update_contact_fields@1` can update only the explicit `budget_max` field
  with message evidence and an expected contact version.
- `viewing.check_availability@1` is read-only. It accepts only a validated
  property reference plus Sunday, and returns deterministic availability only
  when the property is supported by active memory and an assigned active
  knowledge source produced reliable retrieval evidence. Its result explicitly
  records that no scheduling occurred.

### Durable memory requires completed evidence

The post-turn worker reads the exact completed run, input message, output
message/sequence, and successful persisted tool executions. It proposes a
deduplicated memory candidate for the canonical budget preference only when the
message explicitly states it and the CRM write succeeded. Conversation
summaries advance monotonically and may mention authoritative viewing slots
only when the successful availability tool and output both support that claim.
Under the legacy/missing state policy, candidates are not automatically promoted
into active Memory. ADR 0009 defines the sole exception for an exact
`state_policy_version=1` snapshot.

### Traces are projected, not raw table dumps

The trace route requires `agent:trace`; CRM, knowledge, and memory sections
also require their respective read permissions. Fixed projections and bounded
result sets expose normalized lifecycle, hashes, counts, redacted tool
arguments, and safe result summaries. Raw prompts, context content, provider
payloads, proposed memory content, and chain-of-thought are not returned.

## Consequences

The slice can demonstrate a useful, inspectable answer without treating model
text as authority. Adding a field, tool, context source, external adapter, or
Memory promotion outside ADR 0009's exact policy-1 contract requires another
explicit contract and policy change. The narrow deterministic behavior is an
MVP constraint, not a general-purpose agent or approval system.
