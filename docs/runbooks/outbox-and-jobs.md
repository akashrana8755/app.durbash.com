# Outbox and job operations

## Normal behavior

Outbox events and jobs are tenant-owned durable records. Workers claim eligible
rows with a lease, execute bounded work, and record a terminal state or a retry
with a later `available_at`. Re-delivery is expected; handlers and external
actions must use stable idempotency keys.

The kernel registers these application queues:

| Queue                                                 | Job                           | Job partition   | Behavior                                                                                     |
| ----------------------------------------------------- | ----------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `agent-turns`                                         | `conversation.turn.execute@1` | Conversation ID | Executes one admitted, bounded AgentRun.                                                     |
| `post-turn`                                           | `memory.post_turn@1`          | Contact ID      | Advances the conversation summary and proposes evidence-backed memory after a completed run. |
| `knowledge-ingestion`                                 | `knowledge.source.ingest@1`   | Source ID       | Processes one immutable artifact and atomically publishes one complete Knowledge version.    |
| `channel-delivery.twilio-sms.<partition-hash>` family | `conversation.sms.deliver@1`  | Conversation ID | Sends one already-persisted outbound SMS Message through the guarded Twilio adapter.         |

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
- `CHANNEL_PROVIDER`, `TWILIO_INVOCATION_TIMEOUT_MS`,
  `TWILIO_MAX_RESPONSE_BYTES`, `TWILIO_MAX_OUTBOUND_ATTEMPTS`,
  `TWILIO_SERVICE_PRINCIPAL_ID`

Keep lease duration longer than the expected handler time and shorter than the
time an operator is willing to wait for crash recovery. A handler must stop or
avoid committing after losing its lease.

For the SMS delivery queue family, startup additionally requires
`TWILIO_INVOCATION_TIMEOUT_MS + 1000 <= min(JOB_LEASE_MS, 30000)`. The fixed
30-second job timeout and claim lease must each leave that second for the
post-provider tenant transaction to reassert its fence and record the result.
A lost fence after possible dispatch is ambiguity, never a retry signal.
Startup also requires
`TWILIO_MAX_OUTBOUND_ATTEMPTS <= JOB_MAX_ATTEMPTS`.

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

The Phase 12 `channel-delivery.twilio-sms.<partition-hash>` queue family is a
separate transport path. Its version-1 job payload contains exactly
`{ "messageId": "<uuid>" }`; it does not carry a phone number, message body,
credential, webhook form, or provider response. Its stable dedupe key is
derived as `sms-delivery:<messageId>`, while the conversation ID is the job
partition key. The queue hash is SHA-256 over the binding Account SID, API key
SID reference, and normalized service principal ID. Finalization derives that
queue from the binding, and each worker claims only the exact queue derived
from its `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, and worker-only
`TWILIO_SERVICE_PRINCIPAL_ID`. The worker then reloads the Message, binding,
contact address, conversation ownership/automation state, and consent under
tenant context.

Inbound admission creates an `agent-turns` job only after API-only database
fences have locked and revalidated the resolved binding authority and active
contact/address through the tenant transaction. Permissions, active
configuration, address state, and consent are re-read under those locks. A
known inbound Message can be retained without an autonomous job when current
`job:execute` or `OPTED_IN` is absent; a historical delivery callback remains
allowed to locate a disabled binding and does not use the ACTIVE admission
fence.

Immediately before send, the handler reasserts the current job lease and uses a
worker-only database fence that locks and revalidates the workspace, service
principal, workspace membership, Agent and published active configuration,
binding, and contact address. The workspace must be active/nondeleted; the
principal and `SERVICE` membership must be active; the membership must retain
`job:execute`; and the Agent, configuration, binding, address, and `OPTED_IN`
consent must remain eligible. The handler separately requires the
`SERVICE`/`API_KEY` actor and configured Account/API-key SIDs to match the
binding, plus sendable ownership, automation, and conversation state.

A failed authority or policy fence suppresses the Message and attempt; it is
not a provider call. If the queue-specific principal, membership, or
`job:execute` permission was revoked after claim, the Phase 0 worker's SMS-only
terminalization fallback may enter the handler solely so this database fence
can fail closed and durably record `CHANNEL_AUTHORITY_SUPPRESSED`. The fallback
itself grants no send authority and prevents this already-claimed work from
retrying to `DEAD_LETTER` merely because normal actor resolution now fails.

The fenced transaction persists Message/attempt `SENDING`, appends
`SEND_STARTED`, rechecks the lease, and commits before network I/O. That commit
is the irreversible dispatch point: a revocation serialized before it prevents
the send, while a change committed afterward cannot recall an in-flight
request. A reclaimed `SENDING` attempt is reconciliation work, never permission
to resend.

Only an authoritative bounded HTTP 429 may enter the job retry path, and even
then the configured outbound-attempt ceiling applies. Another explicit 4xx
fails permanently. HTTP 408, every 5xx, timeout, connection failure, process
crash after `SENDING`, oversized response, or malformed success is ambiguous:
delivery becomes `RECONCILIATION_REQUIRED`, job completion is fenced, and no
blind resend occurs. A synchronous 2xx is accepted only when it contains a
valid provider Message SID and status `accepted`, `scheduled`, `queued`,
`sending`, or `sent`; it is always capped at `SENT`. `DELIVERED`, `READ`, and
terminal provider states require a signed attempt-specific callback. A terminal
state returned synchronously is unexpected and becomes
`RECONCILIATION_REQUIRED`. See the
[Phase 12 SMS runbook](phase12-twilio-sms-delivery.md) before operating this
queue.

A signed callback and the in-flight response may commit in either order. A
matching SID preserves the authoritative monotonic state. If they contradict,
the first SID remains canonical and the later signed-callback or accepted
response SID is stored separately with bounded request/fingerprint evidence.
Both race orders hold the Message/attempt in `RECONCILIATION_REQUIRED`; later
callbacks cannot clear that identity conflict. Callback-originated conflicts
also emit linked normalized evidence without raw payloads. An ignored callback
against `PENDING` is causally invalid because Twilio receives the callback URL
only in the post-`SENDING` provider request; it records ignored evidence without
changing state or attaching its SID. The same no-attachment rule applies to an
already terminal, never-sent attempt.

Do not equate the job row's `attempt_count` with the delivery attempt's
`attempt_number`. The first is the number of infrastructure claims/handler
executions and may increase while the same `PENDING` physical attempt is
reclaimed. The second increases only when an authoritative retryable provider
result permits a new physical request. A high job attempt count must not skip or
manufacture delivery attempt numbers.

Phase 1 outbox handlers are local capture only. A successful dispatch records a
`local-capture:<event-id>` publication reference; it does not prove delivery to
a broker, customer channel, model provider, or external business system.
Phase 12 delivery lifecycle events may also produce domain outbox evidence,
but the Twilio request itself is performed only by the dedicated delivery job;
an outbox `PUBLISHED` row is never proof that the customer received an SMS.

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

For an SMS delivery backlog, inspect the Message delivery projection, the
latest attempt status/number, consent and opt-out state, the binding and
contact-address status, workspace/principal/membership/Agent/configuration
authority, safe error code, and the job lease/attempt count. Never put message
content, phone numbers, raw provider responses, or credentials into logs or
tickets. A `SENDING` attempt recovered after lease loss, or any
`RECONCILIATION_REQUIRED` attempt, must not be made retryable by hand. Signed
provider callbacks may supply monotonic resolution evidence unless the record
is held for a provider-SID conflict. Their attempt ID is only a locator, not
authorization. Otherwise leave the record quarantined because Phase 12
deliberately has no manual-resolution UI or endpoint.

There is no single literal SMS delivery queue. Locate the complete authority
queue family with the prefix predicate
`queue_name LIKE 'channel-delivery.twilio-sms.%'`, then group by the full
`queue_name` before investigating a partition. An exact equality check against
the legacy unpartitioned name or the illustrative `<partition-hash>` placeholder
will miss the jobs. Use only an authorized, tenant-aware read path and do not
copy queue inputs, content, addresses, or credentials into diagnostics.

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
