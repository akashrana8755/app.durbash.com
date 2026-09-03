# ADR 0006: Causal and fenced AgentRun execution

- Status: Accepted
- Date: 2026-08-31

## Context

Message admission and agent execution are separated by a durable queue. Jobs
are delivered at least once, workers can crash, leases can expire, and another
message can arrive while an older run is executing. A plausible response is
still incorrect if it used future conversation state, committed after losing
ownership, repeated a side effect after recovery, or replied after a newer turn
superseded it.

## Decision

Treat each Phase 1 AgentRun as a bounded, causally pinned execution aggregate.

### Atomic admission and snapshots

Accepting an inbound message locks its conversation and atomically persists the
normalized message, a `CREATED` AgentRun, its first transition event, audit and
outbox records, and one `agent-turns` job. Admission records:

- the input message and its conversation sequence;
- the conversation version after accepting that message;
- the agent and immutable published configuration version;
- provider/model, tool-registry version, and context-policy version;
- fixed run limits; and
- trace and correlation identifiers.

The client idempotency key and local channel-message key are independent
dedupe boundaries. Matching reuse returns the existing run; different content
under either key is a conflict.

### Serialized causal work

`agent-turns` jobs use the conversation ID as their partition key. Claiming
selects at most one eligible job per `(workspace, queue, partition)`, and a
partial unique index prevents two siblings from being `RUNNING` concurrently.
Context reads conversation messages only through the admitted input sequence.

Before execution, the worker reattests active membership permissions,
AI/HYBRID ownership, AUTOPILOT mode, active agent status, the published config,
provider/model, registry/policy versions, allowed tools, and run limits. A
conversation-version mismatch fails the run rather than executing stale work.
Finalization locks the conversation and checks the same admitted version before
inserting an outbound message. A newer turn therefore suppresses an older
response.

### Two nested fences

The reliability job carries `lease_owner`, monotonically increasing
`lease_version`, and `lease_until`. A worker-only database assertion verifies
that fence inside the tenant transaction before a handler starts and before it
finishes. AgentRun transitions and tool commits independently require the
current AgentRun owner/version and an unexpired run lease. State transitions
also use expected status/version checks and append normalized events.

The worker never holds a database transaction across a model call or external
tool I/O. Phase 4's bounded database-only internal actions are the deliberate
exception: the handler runs inside one short tenant transaction so its domain
mutation and terminal tool evidence commit atomically. A stale worker is
consequently unable to complete the job, mutate the AgentRun, commit a tool
result, or finalize a response after its lease is reclaimed.

### Bounded failure and recovery

The lifecycle is explicit and terminal states are immutable. Model calls, tool
calls, total steps, output/context tokens, and wall-clock duration are bounded.
Queue retries use backoff and dead-letter after their attempt limit.

Phase 1 does not resume a non-terminal AgentRun whose execution lease expired.
It terminalizes it as `FAILED` with `AGENT_RUN_INTERRUPTED`. This conservative
choice avoids replaying an internal or future external side effect whose
outcome may already have committed. Reconciliation and resumable checkpoints
are deferred.

## Consequences

Agent output is tied to one admitted turn and one current worker. The design
favors safety and auditable failure over automatic recovery of partially
executed runs. Conversation partitions limit same-conversation throughput, and
the PostgreSQL queue remains an intentional MVP scalability boundary.
