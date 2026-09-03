# Outbox and job operations

## Normal behavior

Outbox events and jobs are tenant-owned durable records. Workers claim eligible
rows with a lease, execute bounded work, and record a terminal state or a retry
with a later `available_at`. Re-delivery is expected; handlers and external
actions must use stable idempotency keys.

The kernel registers these application queues:

| Queue                 | Job                           | Partition       | Behavior                                                                                     |
| --------------------- | ----------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `agent-turns`         | `conversation.turn.execute@1` | Conversation ID | Executes one admitted, bounded AgentRun.                                                     |
| `post-turn`           | `memory.post_turn@1`          | Contact ID      | Advances the conversation summary and proposes evidence-backed memory after a completed run. |
| `knowledge-ingestion` | `knowledge.source.ingest@1`   | Source ID       | Processes one immutable artifact and atomically publishes one complete Knowledge version.    |

Claims select at most one eligible job per tenant/queue/partition. A database
unique index also prevents two sibling jobs in the same partition from being
`RUNNING`, including through a future claim path. The worker claims and handles
jobs one at a time within the configured per-queue batch so a large preclaimed
batch does not spend its lease waiting behind earlier work.

Dispatch selects a registered handler by the exact event type/version pair.
The durable event envelope requires `occurred_at`, a UUID `trace_id`, a
nonblank `correlation_id`, aggregate version, and object payload; invalid or
unsupported work is failed through the same fenced retry/dead-letter path.

Useful local controls live in `.env.example`:

- `KERNEL_PROCESS_MODE`, `PHASE1_ENABLED`
- `KERNEL_WORKER_ENABLED`
- `JOB_POLL_INTERVAL_MS`, `JOB_LEASE_MS`, `JOB_MAX_ATTEMPTS`,
  `JOB_BATCH_SIZE`
- `JOB_BACKOFF_BASE_MS`, `JOB_BACKOFF_CAP_MS`,
  `WORKER_DRAIN_TIMEOUT_MS`
- `OUTBOX_DISPATCHER_ENABLED`
- `OUTBOX_POLL_INTERVAL_MS`, `OUTBOX_LEASE_MS`, `OUTBOX_MAX_ATTEMPTS`
- `OUTBOX_BACKOFF_BASE_MS`, `OUTBOX_BACKOFF_CAP_MS`

Keep lease duration longer than the expected handler time and shorter than the
time an operator is willing to wait for crash recovery. A handler must stop or
avoid committing after losing its lease.

Phase 1 handlers assert the current job owner/version/expiry inside their
tenant transaction at the start and end of work. Agent-turn writes also require
the independent AgentRun owner/version/expiry fence. An expired partially
executed AgentRun is marked `FAILED` with `AGENT_RUN_INTERRUPTED`; it is not
resumed because a prior side effect may already have committed. Investigate its
tool execution and CRM change records before any manual replacement.

The Phase 10 Knowledge handler performs `begin`, local content processing, and
`publish` in three distinct stages. `begin`, `publish`, and failure recording
each use a separate tenant transaction and assert the current job lease;
extraction, normalization, chunking, and embedding run between transactions.
The payload contains exactly ingestion/source/document-version identifiers and
the partition key must equal the source ID. A generic job transition to
`DEAD_LETTER` triggers terminal reconciliation so its ingestion cannot remain
stuck in `QUEUED` or `PROCESSING`. See the
[Phase 10 runbook](phase10-governed-knowledge-ingestion.md) before operating
that queue.

Phase 1 outbox handlers are local capture only. A successful dispatch records a
`local-capture:<event-id>` publication reference; it does not prove delivery to
a broker, customer channel, model provider, or external business system.

## Triage a backlog

1. Check readiness, `KERNEL_PROCESS_MODE`, Phase 1/worker/dispatcher flags, and
   process logs.
2. Determine whether rows are `PENDING`/`QUEUED`, retryable `FAILED`, actively `PROCESSING`/`RUNNING`, or terminal `DEAD_LETTER`.
3. Check `available_at`, `lease_owner`, `lease_version`, `lease_until`, attempt
   count, partition, queue/event type, and sanitized last error.
4. Fix the dependency or handler before replaying work.
5. Confirm duplicate delivery cannot repeat an external side effect.

For an `agent-turns` backlog, also inspect the AgentRun status/failure code and
whether another job in the same conversation partition is legitimately
running. For a `post-turn` backlog, confirm the source AgentRun is `COMPLETED`
and its exact output message still exists. A queue lock miss or an active
partition sibling can temporarily produce an empty claim without indicating
data loss.

For a `knowledge-ingestion` backlog, inspect the safe ingestion-run projection,
job attempt and lease state, and exact component versions. Lifecycle-event
table inspection is an owner-only diagnostic path; the application and worker
have no direct event-table access. Do not copy the raw artifact or
extracted/chunk content into logs or tickets. A `READY` ingestion is an
idempotent terminal replay; never create a replacement version merely because
job completion was ambiguous.

Do not update rows with the migrator or owner role as an operational shortcut.
Use a tenant-aware application/worker operation so RLS, audit, state
transitions, and idempotency remain intact.

## Dead work

`DEAD_LETTER` means automatic retries are exhausted, not that the work is safe
to discard. Before retrying or replacing a record:

- reconcile whether the external side effect already happened;
- preserve the original stable idempotency/dedupe key;
- record the operator and reason in the audit path; and
- verify the handler/version that will receive the replay.

If impact is unknown, leave the item terminal and escalate rather than generating a new key.
