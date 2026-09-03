# ADR 0012: Product-dependency hardening without production enablement

- Status: Accepted
- Date: 2026-09-02
- Owners: Kernel, Security, Operations
- Extends: ADR 0002, ADR 0003, ADR 0005, ADR 0011

## Context

Phases 0-5 established the tenant, transaction, reliability, agent-behavior,
and release-evidence contracts. The next product layer needs a stable kernel
dependency: it must be able to call tenant-scoped business operations without
depending on developer-only routes, and operators need bounded health and
backlog signals before product traffic is introduced.

Exposing the existing internal harness as the product API would also expose
diagnostic concerns, especially the raw AgentRun trace, and would couple a
future product to an intentionally disposable development surface. Merely
adding an API prefix would not address overload, slow requests, unbounded
telemetry labels, graceful shutdown, oversized durable work, or stale worker
leases.

Phase 6 therefore prepares a product-dependency boundary while preserving the
current local-MVP trust model. It does not authorize an internet-facing or
production deployment. The only authenticator remains a shared-secret
development JWT authenticator, and the only model provider remains the fake
provider.

## Decision

### Separate product and diagnostic surfaces

The versioned product dependency is `/api/v1`. When `PHASE1_ENABLED=true`, it
exposes the existing tenant-scoped application services through these routes:

| Method | Route                                            | Required permission                   |
| ------ | ------------------------------------------------ | ------------------------------------- |
| `GET`  | `/api/v1/contacts`                               | `crm:read`                            |
| `GET`  | `/api/v1/contacts/:contactId`                    | `crm:read`                            |
| `GET`  | `/api/v1/conversations`                          | `conversation:read`                   |
| `GET`  | `/api/v1/conversations/:conversationId`          | `conversation:read`                   |
| `POST` | `/api/v1/conversations`                          | `conversation:write`, `agent:execute` |
| `GET`  | `/api/v1/conversations/:conversationId/messages` | `conversation:read`                   |
| `POST` | `/api/v1/conversations/:conversationId/messages` | `conversation:write`, `agent:execute` |
| `GET`  | `/api/v1/agent-runs/:agentRunId`                 | `conversation:read`                   |

`GET /api/v1/operations/status` is registered independently of
`PHASE1_ENABLED` and requires `foundation:read`. `GET /metrics` is likewise
independent of the business slice when metrics are enabled.

The API reuses the same closed TypeBox contracts, application services, actor
resolution, tenant unit of work, and permission checks as the kernel. It is
registered independently of `INTERNAL_HARNESS_ENABLED`, so a product caller
does not require the developer harness. Product responses carry
`X-Durbash-API-Version: 1`.

The raw AgentRun trace remains available only at
`GET /internal/agent-runs/:agentRunId/trace`, under `agent:trace`, when the
internal harness is explicitly enabled. There is no corresponding `/api/v1`
trace route. All `/internal/*` routes remain a local diagnostic surface and
are absent when `INTERNAL_HARNESS_ENABLED=false`.

Product business and operational routes reject every query parameter before
service invocation. In particular, a caller-supplied `workspaceId` can never
look like an accepted tenant selector. The authenticated identity proposes
the workspace and principal, current database membership resolves the actor,
and the tenant transaction plus forced RLS establishes the effective scope.

List projections are explicitly bounded and return a `truncated` signal when
the bound omits records. Phase 6 does not define cursor pagination; callers
must not interpret a truncated snapshot as complete.

### Keep the local authentication boundary closed

The supported credential is still a short-lived, HS256 development JWT with
fixed issuer and audience validation. Configuration fails closed if
`dev_jwt` or the internal harness is configured on a non-loopback host. The
HTTP server does not trust forwarded headers, and harness CORS accepts only
loopback HTTP origins.

This binding rule is a containment control, not a production identity design.
Production boot remains rejected in configuration while `dev_jwt` and the
fake model provider are the only implementations. A production identity
provider, workload identity, key rotation, revocation, trusted TLS ingress,
and distributed abuse controls require a later decision and evidence set.

### Bound HTTP work per process

The server applies the configured body, connection, request, keep-alive,
requests-per-socket, and graceful-shutdown limits. It admits at most
`HTTP_MAX_CONCURRENT_REQUESTS` into one process. Excess concurrency receives a
retryable `429` and `Retry-After` without entering route work.

After authentication and membership resolution, a bounded process-local map
enforces separate fixed-window read and write request limits per
`workspaceId + principalId`. The map has an explicit maximum number of
principals and evicts the least-recently-used entry when full. These controls
contain one process; they are not billing quotas or fleet-wide rate limits.

Every response receives conservative API security headers: `Cache-Control:
no-store`, a deny-by-default content security policy, same-origin opener and
resource policies, denied framing, `nosniff`, no referrer, and a restrictive
permissions policy. The application deliberately omits HSTS because the MVP
serves loopback HTTP; the future trusted TLS boundary must set HSTS exactly
once.

Requests receive server-generated request and trace identifiers. Structured
completion/failure logs contain the normalized router template, method,
status, duration, identifiers, and resolved actor identifiers when available.
They do not log the raw URL, query string, authorization header, body, customer
message, prompt, or provider payload.

### Make readiness a lifecycle gate

Each API process moves explicitly through `STARTING`, `READY`, `DRAINING`, and
`STOPPED`, or terminal `FAILED`. `/health/live` reports process liveness.
`/health/ready` returns `200` only while the lifecycle is `READY`, PostgreSQL is
reachable, the schema is compatible, and the runtime database role is safe.

Shutdown marks the API `DRAINING` before closing the listener and database
pool. Non-health requests admitted after that transition receive a retryable
`503 SERVICE_DRAINING`; readiness also returns `503` immediately so an ingress
can remove the instance. Idle connections are force-closed, active requests
may drain until the process-level shutdown deadline, and that deadline must not
be shorter than either the inbound request-receipt timeout or worker drain
timeout used by that process mode.

### Expose bounded operational evidence

`GET /api/v1/operations/status` requires authentication, current membership,
and `foundation:read`. Its queue/outbox counts and oldest-work timestamps are
computed inside the caller's tenant transaction under forced RLS. It reports
the process lifecycle, whether a worker/dispatcher is configured in that
process, and the observed migration version; it does not enumerate payloads,
errors, lease owners, or another tenant's work.

When `METRICS_ENABLED=true`, `GET /metrics` is also authenticated and requires
`foundation:read`. It returns process-local Prometheus request counts and
latency histograms. Labels use only normalized registered route templates,
bounded methods, and bounded status values. Query strings, object IDs,
workspace IDs, principal IDs, and raw unmatched paths never become labels;
route and series maps have fixed ceilings with overflow buckets.

Metrics are ephemeral process evidence. A production metrics backend,
retention policy, dashboards, alerts, and service-level objectives remain
outside this phase.

### Shorten and fence durable-work ownership

Workers claim jobs and outbox events one at a time immediately before invoking
their handler, up to the configured batch per registered job queue and for the
outbox. They do not preclaim a batch whose later leases would age behind a
slow earlier handler. Queue/outbox
completion and failure continue to require the exact workspace, lease owner,
monotonically increasing lease version, status, and unexpired lease. Phase 1
handler transactions retain their start/end lease assertions and AgentRun
fence.

Migration `0032_product_dependency_hardening.sql` adds database-enforced 64 KiB
limits to `infra.jobs.payload` and `infra.outbox_events.payload`. It validates
existing rows before completing. It also adds workspace-leading indexes for
contact/conversation product timelines and partial workspace/status/age
indexes for job and outbox operational reads. It changes no runtime role,
grant, tenant key, RLS policy, or ownership boundary.

## Consequences

The product layer can depend on a versioned, permission-checked business API
without enabling the internal harness or receiving raw execution traces.
Tenant enforcement remains below HTTP in current membership resolution,
transaction-local context, workspace-qualified keys, and forced RLS.

The process now fails earlier and more predictably under bounded overload,
drains out of readiness before shutdown, and exposes tenant-safe backlog and
bounded HTTP telemetry. Just-in-time claims reduce usable lease time lost to
local batching, while storage checks prevent a producer from turning the
durable queues into an unbounded JSON store.

The limits are deliberately local. Multiple replicas multiply the effective
concurrency and request rates; restart clears principal buckets and metrics;
the development token is not revocable; loopback binding does not protect a
compromised workstation; and the local outbox handler does not prove external
delivery. Before production, the product must supply a real IdP and workload
identity, non-fake provider adapters, TLS/trusted ingress, distributed rate
limits and quotas, centralized telemetry, retention and privacy controls,
external event/channel delivery and reconciliation, backups/restore evidence,
and live-provider evaluation. Until those controls are separately reviewed,
production boot remains intentionally disabled.
