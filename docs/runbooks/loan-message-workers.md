# Ordered loan messaging workers

The loan API commits signature-verified Whap and WhatsApp messages to the same
PostgreSQL inbox. Admission, the CRM transcript and the active campaign identity
are saved in that transaction; acknowledgment never waits for the model, document
download or a customer reply. Duplicate provider events reuse their admission.
An unresolved sender is retained once as a dead letter for contact mapping;
transient admission/storage failures roll back and remain eligible for provider retry.

Migration 0066 adds database receipt ordering, customer partition leases, bounded
recovery, shared provider budgets and an explicit send-start boundary. Back up
the database and private file/configuration directories before migration. Stop
old runtime processes, apply migrations with the migrator role, then start the
new image. Runtime processes require schema 66 and never run migrations.

## Processes and configuration

`LOAN_PROCESS_ROLE` selects `api`, `messaging-worker`, `document-worker` or
`combined`. Combined mode remains available for small test deployments. The
deployment Compose file separates the API, messaging and document workers; the
existing knowledge-publication worker remains independent. Only the API is
reachable through the web ingress. Worker health listeners are private.

| Setting                       | Default | Meaning                                                       |
| ----------------------------- | ------- | ------------------------------------------------------------- |
| `LOAN_RESPONSE_CONCURRENCY`   | 1       | Simultaneous customer turns per messaging process, range 1–32 |
| `LOAN_WORKER_POLL_MS`         | 1000    | Recovery polling when notifications are absent                |
| `LOAN_LAUNCH_BATCH_SIZE`      | 10      | Original campaign recipients attempted in each launch cycle   |
| `LOAN_AI_REQUESTS_PER_MINUTE` | 60      | Shared workspace allowance for physical model/OCR requests    |
| `LOAN_AI_TOKENS_PER_MINUTE`   | 600000  | Shared conservative input/output token reservation budget     |
| `LOAN_SENDS_PER_SECOND`       | 5       | Shared sent-message allowance per receiving account           |

These settings are application caps, not an assertion of provider entitlement.
Configure them within the actual provider project/account allowance. The AI
reservation deliberately estimates text conservatively from UTF-8 bytes and
reserves bounded OCR binary input separately; it is not a model tokenizer or a
billing counter. Every format repair and continuation consumes another request
reservation. HTTP 429 applies shared provider backoff. No request waits for quota
while holding a database transaction.

The local LaunchAgent launcher starts the messaging worker on 3320 with four
turn slots and the document worker on 3321; the API remains on 3319. All use Whap
and explicitly disable live Meta sending. Production concurrency remains one by
default until representative latency and provider quota measurements justify an
increase. Multiple worker replicas multiply turn slots; provider reservations
and customer partition leases remain shared in PostgreSQL.

## Ordering and guards

Customer partitions use a canonical phone number across receiving accounts.
PostgreSQL assigns receipt order. Only the oldest unfinished message in a
partition can be claimed, even when a later message is already due. Different
customers run concurrently. Database notifications accelerate wake-up; polling
recovers missed notifications. Each worker refills its slot immediately after a
turn. Heartbeats extend queue leases and lease tokens fence completion.

Context, tool execution, optional second model rounds and dispatch validate a
fingerprint of the relevant contact, lead, binding/control, summary, campaign
configuration/membership, agent, funnel, documents and permissions. Another
customer's delivery statistics or CRM edits do not invalidate this reply.
Workspace revision remains the optimistic UI-save version. Legacy persisted
contexts retain their original conservative revision checks until rebuilt.
Short metadata transactions still follow the workspace-before-contact writer
lock order to preserve compatibility with complete workspace saves.

Before sending, the system prepares a durable intent, obtains capacity outside
the transaction, rechecks eligibility and atomically commits the send-start
marker. Provider I/O happens outside the transaction, followed by a fenced
completion write. Takeover, opt-out or relevant configuration changes committed
before send-start prevent that send. Once send-start is committed, an on-wire
request cannot be retracted; those changes prevent subsequent sends.

Network timeouts, process interruption after send-start and ambiguous delivery
remain `UNKNOWN`; workers do not blindly repeat them. Existing owner delivery
reconciliation establishes sent/cancelled outcomes. Old `SENDING` rows are
backfilled as already started during migration to preserve that protection.
Capacity refusal before send-start safely resumes cached model/tool results and
the original campaign command. Follow-ups recheck their binding, stage, reply
watermark and configuration before dispatch.

## Operations

Owners can open **Settings → Messaging** for queue counts, oldest pending age,
configured limits and paginated failure metadata. No message body, document text
or credential is returned in this view. The API exposes:

- `GET /api/v1/loan-messaging/health`
- `GET /api/v1/loan-messaging/failures?limit=25&after=<receipt-sequence>`
- `POST /api/v1/loan-messaging/retry` with account ID, provider message ID and a reason

Processing failures use bounded exponential backoff with jitter, then enter
`DEAD_LETTER`. Capacity throttling defers without exhausting the message's retry
budget and respects the remaining capacity window or shared provider backoff.
A one-second send allowance therefore does not impose a one-minute AI delay.
A failed or uncertain head blocks later messages for that customer, not
other customers. After correcting a processing failure, an Owner may requeue it
with an audited reason. An `UNKNOWN` head can only be released after its existing
response has been reconciled; release marks queue work complete and sends
nothing. Do not delete the original event to bypass a delivery barrier.

The messaging worker logs aggregate queue health every 30 seconds and warnings
for failures, uncertain delivery or queue age over a minute. Logs contain no
message text. Graceful shutdown stops new claims and drains current turns before
closing database connections. A forced interruption leaves recoverable leases
and the send-start evidence intact.

## Validation and capacity interpretation

### Dashboard message activity

The Dashboard's WhatsApp activity report uses the existing campaign selector and
a **Message period** selector for Today, Last 7 days or Last 30 days. Periods
follow India calendar days in `Asia/Kolkata`; loan pipeline totals remain current
snapshots. WhatsApp and Whap test activity are separate report scopes. All Whap
activity is labelled simulated.

`GET /api/v1/loan-messaging/metrics` returns aggregate counts and daily buckets,
never message bodies or customer identities. It accepts `period`, `campaignId`
and `channel`. Reports require loan-read permission, enforce current staff access,
and restrict advisors to messages attributed to their assigned leads. Historical
campaign attribution comes from the original admission or send command, rather
than the customer's current campaign binding.

- Sent means a recorded send accepted by the provider, including document sends.
  Retries, internal notes and uncorrelated imported messages do not inflate it.
- Delivered includes read confirmations. Delivery and failure counts use
  correlated provider receipts; missing confirmations remain unavailable.
- Leads who replied counts distinct reached leads with a customer message after
  their first send during the selected period. Reply rate divides this by distinct
  leads messaged in that period. Incoming message volume appears separately in
  the daily trend.
- The opening, follow-up, AI reply and advisor reply breakdown counts the same
  sent-message cohort. Daily buckets include dates with no activity.
- Waiting, processing, processing failures and uncertain deliveries show current
  status for the selected campaign/channel/access scope, independent of period.
  Uncertain deliveries remain separate from confirmed failures. Recovery still
  requires the Owner's Settings → Messaging workflow.

This report performs read-only PostgreSQL aggregation and makes no model calls.
Polling stops while the Dashboard is hidden, and filter changes cancel old reads.

Use a disposable database for concurrency and burst tests; never point a volume
test at production or the user's local workspace. Scripted models/transports
exercise queue and application concurrency without sending real WhatsApp
messages or issuing thousands of paid model requests. Real-provider sampling
must be paced within configured limits. Measure provider latency, backlog age,
end-to-end reply latency, database waits and token/request use before selecting a
production concurrency setting. Queue throughput with a millisecond fake model
does not establish real AI reply throughput.

### Local validation on 3 October 2026

- Kernel unit suite: 1,200 passed; harness unit suite: 324 passed.
- Loan integration suite: 386 passed, with three external-provider cases skipped.
  Subsequent targeted tests also passed for unresolved-sender admission and precise
  quota retry delays. The production operations suite passed 24 tests.
- The isolated queue drained 10,000 receipts across 250 customers using four
  workers and a two-millisecond scripted handler. Standalone duration was 31.49
  seconds; the broader suite run took 50.79 seconds. Both completed every event
  with ordered customer processing, at most four active handlers and no residual
  pending, dead-letter or uncertain events. A separate 10,000-customer claim
  plan used indexed reads without scanning every customer partition.
- A real message through local Whap and the configured OpenAI provider appeared
  in the transcript on the first observation at 1.2 seconds and completed in
  11.3 seconds. Its receipt, admission, response turn and outbox completed;
  duplicate replay retained exactly one admission, turn and reply. The owner
  session, existing records and Whap process were preserved. Settings → Messaging
  showed four configured turn slots and a healthy empty queue after processing.
- Typechecks, builds, architecture checks, changed-file lint/formatting, Compose
  parsing and the PostgreSQL security catalog audit passed.

These are local observations. Production was not deployed or load-tested, and
the volume test did not call OpenAI or deliver real WhatsApp messages.

### Dashboard validation on 4 October 2026

- Kernel unit tests: 1,230 passed; harness tests: 363 passed. The metrics service
  passed 12 database tests, including channel, campaign and workspace isolation,
  current advisor permissions, receipt folding and current queue counts. Staff
  HTTP and access tests also passed.
- A disposable history contained 2,500 campaign sends, 2,500 AI replies, 5,000
  incoming messages and 500 read receipts. Under stale statistics, the final SQL
  plan used single-pass joins and executed in 39 ms for the Owner and 14 ms for
  an advisor. The transaction's planner preference was restored afterward.
  This measures report aggregation, not production messaging throughput.
- The signed-in local Dashboard showed three sent and three received Whap
  messages, one reached lead and one replied lead. Campaign, channel and all
  three date filters were checked, along with the mobile chart. Whap delivery
  and failure confirmations were correctly shown as unavailable.
