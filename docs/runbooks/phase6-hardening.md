# Phase 6 product-dependency hardening runbook

## Purpose and boundary

Phase 6 gives a future product layer a stable, tenant-scoped `/api/v1`
dependency and adds local operational controls around the kernel. This runbook
covers route exposure, health/readiness, overload, metrics, job/outbox backlog,
graceful shutdown, and migration `0032`.

This remains a local MVP. `AUTH_MODE=dev_jwt` and `LLM_PROVIDER=fake` are the
only implementations, both the development JWT and internal harness are
restricted to loopback, and `NODE_ENV=production` is rejected. Do not expose
this process through a public tunnel, reverse proxy, load balancer, container
port, or shared development host. A real IdP, workload identity, TLS ingress,
distributed quotas, centralized telemetry, non-fake provider, and external
delivery/reconciliation are prerequisites for a later production phase.

## HTTP surfaces

Unauthenticated local routes are limited to:

| Route           | Meaning                                                                 |
| --------------- | ----------------------------------------------------------------------- |
| `/health/live`  | Process is alive; it can remain live while starting or draining.        |
| `/health/ready` | Lifecycle, database, migration, and runtime-role checks permit traffic. |

The versioned product dependency is:

| Method | Route                                            | Permission                            |
| ------ | ------------------------------------------------ | ------------------------------------- |
| `GET`  | `/api/v1/contacts`                               | `crm:read`                            |
| `GET`  | `/api/v1/contacts/:contactId`                    | `crm:read`                            |
| `GET`  | `/api/v1/conversations`                          | `conversation:read`                   |
| `GET`  | `/api/v1/conversations/:conversationId`          | `conversation:read`                   |
| `POST` | `/api/v1/conversations`                          | `conversation:write`, `agent:execute` |
| `GET`  | `/api/v1/conversations/:conversationId/messages` | `conversation:read`                   |
| `POST` | `/api/v1/conversations/:conversationId/messages` | `conversation:write`, `agent:execute` |
| `GET`  | `/api/v1/agent-runs/:agentRunId`                 | `conversation:read`                   |
| `GET`  | `/api/v1/operations/status`                      | `foundation:read`                     |

The business routes require `PHASE1_ENABLED=true`; they do not require the
internal harness. Every request takes tenant identity only from the verified
credential and current membership. Product and operational routes reject all
query parameters, including apparent tenant selectors. Creation and message
admission retain their existing idempotency-key contracts.

List responses are bounded snapshots: contacts and conversations return at
most 100 records, and a conversation returns at most its 500 most recent
messages. Each response includes `truncated`; when it is `true`, records were
omitted. Phase 6 deliberately does not claim a cursor-pagination contract, so a
product that requires complete enumeration must treat truncation as unsupported
until that contract is added.

`GET /metrics` is present only when `METRICS_ENABLED=true`; it requires the
same authentication, current membership, and `foundation:read` permission as
operational status. All successful `/api/v1/*` responses identify contract
version `1` in `X-Durbash-API-Version`.

`/internal/*` is a developer/operator harness surface. It is absent when
`INTERNAL_HARNESS_ENABLED=false`. The privileged raw trace exists only at
`/internal/agent-runs/:agentRunId/trace`; `/api/v1` deliberately has no raw
trace route. See the [internal-harness runbook](internal-harness.md) for that
surface.

## Configure a local instance

Copy `.env.example` to `.env`, keep `HOST=127.0.0.1`, and use distinct app,
worker, and migrator URLs. The relevant Phase 6 controls and defaults are:

| Setting                          | Default   | Purpose                                               |
| -------------------------------- | --------- | ----------------------------------------------------- |
| `HTTP_BODY_LIMIT_BYTES`          | `1048576` | Per-request body ceiling; schema maximum is 1 MiB.    |
| `HTTP_REQUEST_TIMEOUT_MS`        | `15000`   | Maximum time to receive an inbound request.           |
| `HTTP_CONNECTION_TIMEOUT_MS`     | `10000`   | Initial socket/connection timeout.                    |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS`     | `5000`    | Idle keep-alive timeout.                              |
| `HTTP_MAX_REQUESTS_PER_SOCKET`   | `1000`    | Recycles a connection after bounded reuse.            |
| `HTTP_MAX_CONCURRENT_REQUESTS`   | `100`     | Process-local concurrency bulkhead.                   |
| `HTTP_RATE_LIMIT_WINDOW_MS`      | `60000`   | Process-local authenticated-principal window.         |
| `HTTP_READ_REQUESTS_PER_WINDOW`  | `600`     | Read requests per workspace/principal/window.         |
| `HTTP_WRITE_REQUESTS_PER_WINDOW` | `120`     | Write requests per workspace/principal/window.        |
| `HTTP_RATE_LIMIT_MAX_PRINCIPALS` | `10000`   | Bounded principal bucket map.                         |
| `KERNEL_SHUTDOWN_TIMEOUT_MS`     | `35000`   | Process shutdown deadline.                            |
| `WORKER_DRAIN_TIMEOUT_MS`        | `30000`   | Worker completion wait after abort.                   |
| `METRICS_ENABLED`                | `true`    | Registers the authenticated process metrics endpoint. |

Configuration refuses a write rate above the read rate, a database pool
minimum above its maximum, invalid numeric bounds, a shutdown deadline shorter
than the HTTP request timeout, or—in worker/all mode—a shutdown deadline
shorter than the worker drain timeout. It also refuses a non-loopback host
while the development JWT or internal harness is active.

The concurrency bulkhead is process-wide. The principal limiter is a bounded,
fixed-window map keyed by resolved workspace and principal, with separate read
and write buckets. Adding replicas multiplies both limits, and restarting a
process clears its buckets. Set these values as local containment limits, not
customer entitlements or distributed abuse policy.

## Prepare and start

Bring up and validate the database before accepting requests:

```bash
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
```

Migration `0032_product_dependency_hardening.sql` validates all existing job
and outbox payloads against the 64 KiB database limit. On a database with
non-fixture data, preflight before migration with the migrator URL:

```bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SET LOCAL ROLE durbash_owner;
SELECT count(*) AS oversized_jobs
FROM infra.jobs
WHERE pg_catalog.octet_length(payload::text) > 65536;
SELECT count(*) AS oversized_outbox_events
FROM infra.outbox_events
WHERE pg_catalog.octet_length(payload::text) > 65536;
ROLLBACK;
SQL
```

Both counts must be zero. If either is nonzero, stop the deployment and
investigate the producer and retained record. Do not truncate payloads, edit an
applied migration, or delete reliability evidence merely to make migration
pass.

Start API and worker together for the canonical local flow:

```bash
KERNEL_PROCESS_MODE=all pnpm dev:kernel
```

For split processes, use `api` and `worker` modes with their role-specific
runtime environments. The worker process has no HTTP health endpoint. In
split mode, `workerConfigured` and `outboxDispatcherConfigured` on an API-only
process are `false`; those fields describe that process configuration, not
fleet-wide worker liveness.

The dedicated `api` and `worker` build entrypoints force their own process
mode and scrub credentials for the other role; they do not inherit an `all`
default. The combined entrypoint continues to dispatch from
`KERNEL_PROCESS_MODE`.

## Verify the dependency

Check liveness and readiness first:

```bash
curl --fail-with-body http://127.0.0.1:3000/health/live
curl --fail-with-body http://127.0.0.1:3000/health/ready
```

A ready response requires lifecycle `READY`, database `up`, migrations
`current`, `runtimeRoleSafe=true`, and `acceptingRequests=true`. A live but
`not_ready` response is not permission to send product traffic. Liveness is
reserved outside the business concurrency bulkhead so overload does not cause
restart loops; readiness remains admitted and may return `429` under saturation
because it performs database checks.

Generate a short-lived token for the seeded workspace and exercise the
authenticated boundary:

```bash
DURBASH_DEV_TOKEN="$(pnpm --silent auth:token)"
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://127.0.0.1:3000/api/v1/contacts
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://127.0.0.1:3000/api/v1/operations/status
```

Verify headers without printing a response body:

```bash
curl --silent --show-error --dump-header - --output /dev/null \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://127.0.0.1:3000/api/v1/contacts
```

Expect `Cache-Control: no-store`, the deny-by-default CSP, frame denial,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, request and
trace IDs, and `X-Durbash-API-Version: 1`. HSTS is intentionally absent on
local HTTP. Never add forwarded-header trust or HSTS locally as a substitute
for a reviewed TLS ingress design.

Confirm the raw trace is not on the product surface:

```bash
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://127.0.0.1:3000/api/v1/agent-runs/00000000-0000-7000-8000-000000000001/trace
```

The result must be `404`, regardless of the caller's trace permission.

## Observe traffic and durable work

Scrape the local process only with an authorized token:

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://127.0.0.1:3000/metrics
```

The scrape contains process-local `durbash_http_requests_total` and
`durbash_http_request_duration_seconds` series. Routes are normalized router
templates: object IDs, raw unmatched paths, query values, tenant IDs, and
principal IDs must never appear as labels. Unknown/excess combinations
collapse to bounded `unmatched` or `overflow` series. Process restart clears
the data.

Operational status is tenant-scoped. Interpret its durable-work fields as:

| Field                        | Meaning                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `queuedJobs`                 | All `QUEUED`/`FAILED` jobs, including backoff-delayed work, plus expired `RUNNING` jobs.         |
| `runningJobs`                | `RUNNING` jobs with a currently unexpired lease.                                                 |
| `deadLetterJobs`             | Jobs whose automatic attempts are exhausted.                                                     |
| `pendingOutboxEvents`        | All `PENDING`/`FAILED` events, including backoff-delayed work, plus expired `PROCESSING` events. |
| `processingOutboxEvents`     | `PROCESSING` events with a currently unexpired lease.                                            |
| `deadLetterOutboxEvents`     | Events whose automatic attempts are exhausted.                                                   |
| `oldestQueuedJobAt`          | Creation time of the oldest job counted by `queuedJobs`, or `null`.                              |
| `oldestPendingOutboxEventAt` | Creation time of the oldest event counted by `pendingOutboxEvents`, or `null`.                   |
| `migrationVersion`           | Highest migration observed in the same tenant transaction.                                       |

Use age and trend, not one nonzero count, to identify a backlog. The endpoint
does not expose payloads, lease owners, or sanitized failure codes. Correlate
with structured worker events such as `worker.tick_failed`,
`worker.effect_failure_recorded`, `worker.stale_lease_rejected`, and
`worker.failure_transition_lease_lost`, then follow the
[outbox/job runbook](outbox-and-jobs.md).

Workers claim exactly one eligible job/event immediately before execution,
repeating up to the configured batch for each registered job queue and once
for the outbox batch. Completion and failure remain valid only under the exact
unexpired owner/version lease fence. Do not increase the batch to compensate
for slow handlers without checking handler duration, lease duration, database
contention, and downstream capacity.

## Graceful drain and restart

Use `SIGTERM` for a normal restart. The process must:

1. change lifecycle from `READY` to `DRAINING`;
2. make readiness return `503` with `acceptingRequests=false`;
3. reject newly admitted non-health work with retryable
   `503 SERVICE_DRAINING`;
4. stop accepting connections, close idle sockets, and wait for active HTTP
   work;
5. abort worker polling and allow its current completion path up to
   `WORKER_DRAIN_TIMEOUT_MS` in worker/all mode;
6. close database pools and finish as `STOPPED`; and
7. fail the process if `KERNEL_SHUTDOWN_TIMEOUT_MS` expires.

Do not send new product traffic after readiness changes. A caller may retry a
read after another instance is ready. Retry a write only under its original
idempotency key and only after determining whether the first attempt was
admitted.

If drain exceeds its deadline, preserve logs and inspect active requests,
database statements/locks, worker handler duration, and dependency latency.
Do not lengthen every timeout before identifying which boundary is stuck.

## Incident response

### Suspected tenant or raw-trace exposure

1. Stop or isolate the API listener. Disabling the internal harness alone does
   not disable `/api/v1`.
2. Preserve request/failure logs, audit records, affected request/trace IDs,
   membership history, and database evidence.
3. Rotate `DEV_JWT_SECRET` to invalidate development tokens if a token may be
   exposed.
4. Verify the process ran as `durbash_app`, forced RLS remained enabled, and no
   owner/migrator credential entered the runtime environment.
5. Reproduce only in an isolated test database with reused cross-workspace
   object IDs. Treat any confirmed foreign row or product raw-trace result as
   release-blocking.

Do not add a workspace header/query workaround, widen a permission, or delete
the evidence during investigation.

### Sustained `429`

`REQUEST_CAPACITY_EXCEEDED` means the process-wide concurrency bulkhead is
full. `RATE_LIMIT_EXCEEDED` means one resolved workspace/principal exhausted
its local read or write window. Honor `Retry-After`, inspect normalized-route
latency and dependency health, and reduce the source load. Remember that
invalid credentials consume concurrency but never enter a principal bucket.

Do not treat higher local limits as a fleet-wide abuse fix. A later production
ingress must enforce distributed identity-aware limits and connection
protection before traffic reaches membership resolution.

### Readiness or `503` failure

- `SERVICE_DRAINING` is an intentional lifecycle rejection; route traffic to a
  ready instance or wait for restart.
- Database `down`, migration mismatch, or unsafe runtime role requires fixing
  that dependency. Never bypass the readiness check or run the API with a
  migrator/owner role.
- A worker-only process does not serve readiness. Use its structured tick and
  effect logs plus tenant backlog status from an authorized API process.

### Backlog, dead letter, or stale lease

1. Capture tenant status, oldest timestamps, current worker configuration, and
   structured worker logs.
2. Identify the exact queue/type/version or event type/version and the safe
   failure code through authorized operational tooling.
3. Fix the handler/dependency before replay.
4. Reconcile whether any external or domain side effect already committed.
5. Preserve the original idempotency/deduplication identity and use only fenced
   worker transitions.

Never update reliability tables directly or manufacture a new key to skip a
dead letter. A stale-lease rejection is evidence that the fence worked, not
permission to force completion.

### Payload-size failure

A job or outbox JSON payload whose database text representation exceeds 64 KiB
is rejected by PostgreSQL. Record the producer, job/event type and version,
and safe byte count; do not log the payload. Move large content to an approved
tenant-scoped storage design and enqueue a bounded reference only after that
design has its own authorization, lifecycle, and retention controls.

## Release and rollback checks

Run the complete gates after migration and configuration changes:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm test:integration
pnpm test:security
pnpm eval:smoke
pnpm build
pnpm db:audit
```

Migration 0032 is forward-only and checksum-verified. Roll back application
traffic by restoring a compatible artifact and configuration; do not edit or
delete an applied migration, drop the payload constraints/indexes during an
incident, or downgrade the database below the artifact's declared schema
compatibility. A release is not accepted if product routes expose a trace,
accept a tenant selector, omit authentication/permission checks, run without
forced RLS, emit unbounded labels, exceed the durable payload cap, or allow a
stale worker to commit.

## Residual risks

- Limits and metrics are in-memory and process-local; there is no distributed
  rate limit, quota, metrics store, alert policy, or SLO.
- The shared development signing secret has no key ID, rotation overlap,
  revocation list, federation, or workload identity.
- Loopback restriction reduces accidental exposure but does not defend a
  compromised developer machine.
- Operational status proves tenant-visible database state, not external worker
  liveness or delivery to a broker/channel.
- Local capture outbox handlers, the fake model, and deterministic evaluation
  do not establish provider availability, latency, cost, or delivery semantics.
- Backup/restore, privacy retention/deletion, centralized audit retention,
  multi-region fencing, and production incident automation remain deferred.
