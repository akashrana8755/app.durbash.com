# Phase 6 product-dependency hardening threat model

- Status: Accepted for the local MVP
- Date: 2026-09-02
- Scope: `/api/v1`, internal-surface separation, HTTP admission and timeout
  controls, lifecycle/readiness, request telemetry, operational status,
  metrics, worker claim discipline, and migration 0032
- Extends: [Phase 1 threat model](phase-1-threat-model.md),
  [Phase 4 threat model](phase-4-threat-model.md), and
  [ADR 0012](../adrs/0012-product-dependency-hardening.md)

## Security objective

Phase 6 must let a future product depend on stable kernel business contracts
without weakening the verified actor, tenant transaction, forced-RLS,
permission, idempotency, or fenced-work boundaries. The product surface must
not expose developer diagnostics, accept caller-selected tenant authority, or
turn overload/telemetry into an unbounded resource. Shutdown must remove an
instance from readiness before closing active work, and durable work must not
commit after its lease is stale.

This is a local-MVP security objective. It does not make the shared-secret
development JWT, fake model, loopback server, local outbox capture, or
process-local controls suitable for production.

## Assets

- Workspace/principal claims, current membership, roles, permissions, and
  transaction-local tenant context.
- Tenant CRM, conversations, messages, AgentRuns, tasks, Memory, Knowledge,
  state, tool, audit, job, and outbox records.
- Product request/response contracts and idempotency identities.
- Raw AgentRun execution, context, state, tool, and evidence traces that are
  intentionally more privileged than product state.
- Database runtime-role integrity, forced RLS policies, workspace-qualified
  keys, migration integrity, and the `durbash_owner` trust boundary.
- Job/outbox payloads, states, leases, attempts, safe failure codes, and
  dead-letter evidence.
- Request/trace identifiers, structured logs, process metrics, operational
  counts, and backlog age.
- API availability during overload, dependency failure, and graceful shutdown.

Customer messages, CRM values, prompts, model/provider payloads, JWTs,
authorization headers, raw URLs/queries, and job/outbox bodies are sensitive
data. Workspace/principal IDs and timing/count metadata are operationally
sensitive even though they are not customer content.

## Trust boundaries and data flow

1. An HTTP connection enters one loopback Fastify process. The process does not
   trust forwarding headers and applies body/socket/time/concurrency bounds
   before business work.
2. A bearer JWT crosses the development authenticator. Fixed algorithm,
   issuer, audience, expiry, subject, principal, and workspace claims produce
   only a candidate identity.
3. Current `iam.workspace_memberships` resolution converts that identity into
   an actor and permissions. The process-local principal limiter runs only
   after this resolution.
4. Route schemas and permission checks admit a versioned operation. Caller
   input never supplies workspace/principal authority; product routes reject
   all query parameters.
5. The application crosses the database boundary as `durbash_app`, sets
   transaction-local workspace/principal context on the same connection, and
   relies on workspace-leading keys and forced RLS.
6. `/api/v1/operations/status` crosses the same actor/tenant boundary. It
   projects bounded tenant counts/timestamps, not reliability payloads or
   lease ownership.
7. `/metrics` crosses a distinct operator-observability boundary. It uses
   normal actor resolution and `foundation:read`, but its counters and latency
   are process-wide and therefore not tenant-specific.
8. A worker crosses a privileged claim-function boundary as `durbash_worker`,
   then processes one claimed record under that record's tenant context.
   Completion/failure crosses an exact owner/version/expiry fence.
9. A signal crosses the lifecycle boundary. Readiness changes to draining
   before listener, worker, and pool shutdown.

The development authenticator, route/contract code, membership resolver,
tenant unit of work, runtime roles, reviewed migrations, metric normalizer, and
fenced worker functions are trusted code. Credentials, request data, route
parameters, product content, stored payloads, and external traffic are
untrusted.

## Priority threats and controls

| Threat                                                                                | Mitigation and required evidence                                                                                                                                                                                                                                                                                                                                                                                                         | Residual risk                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A caller chooses another workspace through a query, header, body, or reused object ID | Product business/operational routes reject every query parameter; contracts are closed; actor identity comes only from the verified token and current membership; tenant context is transaction-local; workspace-leading composite keys/FKs plus forced RLS protect reused IDs. Product-route and database security tests must attempt foreign workspace selectors and reused cross-tenant IDs.                                          | The JWT workspace claim is trusted only after membership resolution. A bug in actor resolution or a runtime owner/BYPASSRLS credential remains high impact.                                                                                                                                                                    |
| A runtime process bypasses RLS with an administrative credential                      | Runtime environment loading removes migrator/admin/root variables, API and worker URLs are role-specific, startup asserts the exact safe runtime role, readiness reports runtime-role safety, and the catalog audit checks ownership, grants, policies, and role attributes.                                                                                                                                                             | A host-level compromise can replace environment/code or steal database credentials. There is no production workload identity or secret rotation.                                                                                                                                                                               |
| Product callers retrieve raw execution traces                                         | `/api/v1` registers only the business projection and safe AgentRun status. The raw trace route exists only under `/internal`, requires `agent:trace`, and disappears with the harness. Tests assert that the product trace template is unregistered and requests return `404`.                                                                                                                                                           | Safe product projections can still reveal metadata, and an authorized local harness user can access a bounded raw trace. Trace retention/privacy policy remains incomplete.                                                                                                                                                    |
| The development JWT is exposed beyond a workstation                                   | Configuration rejects `dev_jwt` or the harness on a non-loopback host, validates only HS256 with fixed issuer/audience and required expiry/subject claims, sets `trustProxy=false`, and limits CORS to loopback harness origins. Production boot is rejected.                                                                                                                                                                            | A shared signing secret has no revocation, federation, key ID, hardware protection, or rotation overlap. Loopback does not protect a compromised host, malicious local process, browser extension, or accidental tunnel.                                                                                                       |
| Cross-origin or browser content exfiltrates API data                                  | API responses are `no-store`, deny framing, use a deny-by-default CSP, `nosniff`, no-referrer, restrictive browser permissions, and same-origin opener/resource policies. Harness CORS is loopback-only and absent when the harness is disabled.                                                                                                                                                                                         | Security headers do not create TLS or authenticate a caller. HSTS is absent on local HTTP and must be supplied by one future trusted TLS layer. Non-browser clients are unaffected by browser headers.                                                                                                                         |
| Invalid or abusive traffic exhausts the process                                       | Body, request, connection, keep-alive, requests-per-socket, and process-wide concurrency limits are schema-bounded. Excess concurrency receives retryable `429`; timeout/abort paths release admission leases exactly once. The in-memory liveness check bypasses this bulkhead, while database-backed readiness does not.                                                                                                               | Invalid tokens still consume a connection/concurrency slot and membership lookup begins before principal limiting. Readiness can reject under saturation. There is no IP/network limiter, queueing fairness, circuit breaker, or distributed ingress protection.                                                               |
| One authenticated principal monopolizes business work                                 | A bounded process-local fixed-window limiter uses resolved workspace+principal and separate read/write limits, emits `429` plus `Retry-After`, and caps stored principal entries with least-recently-used eviction.                                                                                                                                                                                                                      | Replicas multiply limits, restart clears them, LRU churn can reset an evicted principal, and a principal can use multiple valid identities. This is containment, not a customer quota or fleet-wide abuse control.                                                                                                             |
| Rate limiting is charged to a forged or stale identity                                | Limiting happens only after JWT verification and current membership resolution. The bucket key is server-derived, not a request field; route permission checks follow in the same request.                                                                                                                                                                                                                                               | Membership lookup itself is upstream of the limiter. Permission/membership revocation propagation depends on the source-of-truth transaction and each new request.                                                                                                                                                             |
| Metrics labels or logs become attacker-controlled high-cardinality storage            | Metrics accept only registered normalized route templates, bounded methods/statuses, fixed route/series ceilings, and `unmatched`/`overflow` collapse. Logs use the normalized router template and fixed fields; neither path records raw URL, query, body, authorization, message, prompt, provider payload, or reliability payload. Tests cover parameter-name removal, unknown routes, overflow, status bounds, and secret redaction. | Workspace/principal IDs are present in structured request logs and require access/retention controls. Route registration is trusted code, and a reviewed explosion of static routes can consume the bounded map. Logs still depend on backend ingestion limits.                                                                |
| Metrics disclose another tenant's activity                                            | `/metrics` requires a verified current actor with `foundation:read`; labels contain no tenant, principal, object ID, query, or raw path. Access is local and production boot is disabled.                                                                                                                                                                                                                                                | Metrics are process-wide. An authorized reader can infer aggregate route volume/status/latency influenced by other tenants. Production must use a separate operator identity/listener or telemetry exporter, not tenant product authorization.                                                                                 |
| Operational status discloses reliability payloads or foreign queues                   | Status executes inside the caller's tenant unit of work under forced RLS and returns only bounded counts, oldest timestamps, process configuration booleans, lifecycle, and migration version. It requires `foundation:read` and rejects query selectors.                                                                                                                                                                                | Counts and ages are sensitive operational metadata. The configured-worker booleans describe only the current process and can be mistaken for fleet health. A production authorization taxonomy may need a separate operator role.                                                                                              |
| A draining instance admits work that is lost during shutdown                          | The lifecycle leaves `READY` before listener/pool closure; readiness returns `503`; new non-health requests receive retryable `SERVICE_DRAINING`; Fastify closes idle connections and active work drains under configured deadlines. Configuration requires the process deadline to cover request and applicable worker drain time. Lifecycle tests prove transitions and post-drain rejection.                                          | A request already admitted before drain can still reach an uncertain dependency outcome. Client retries of writes remain safe only when the original idempotency identity is preserved and reconciled. End-to-end signal/deadline evidence remains a production prerequisite; process kill/power loss bypasses graceful drain. |
| A slow handler holds later records under aging leases                                 | Workers claim one job or outbox event immediately before each handler instead of preclaiming the full tick batch. The tick count remains bounded. Tests must show per-item claims interleave with execution.                                                                                                                                                                                                                             | One handler can still exceed its own lease, and multiple workers can contend. Throughput may be lower than safe parallel execution; scaling policy is deferred.                                                                                                                                                                |
| A stale/reclaimed worker commits or marks work complete                               | Worker-only database functions require exact workspace, lease owner, monotonically increasing lease version, correct state, and unexpired lease. Phase 1 domain handlers assert the job fence inside their tenant transaction; AgentRuns have an independent fence. Stale transitions log a bounded warning and cannot become success.                                                                                                   | PostgreSQL transaction, row-lock, and clock correctness are trusted. There is no cross-database or multi-region fence, and abrupt loss may leave ambiguous external effects requiring reconciliation.                                                                                                                          |
| Oversized durable payloads exhaust storage, WAL, logs, or handlers                    | Migration 0032 validates and enforces `octet_length(payload::text) <= 65536` for both jobs and outbox events. HTTP has an independent configured body limit. Payload-size tests must cover direct database attempts under authorized producer paths and migration/catalog presence.                                                                                                                                                      | JSON text length is not the same as HTTP wire size or PostgreSQL on-disk size. A high count of individually bounded records can still exhaust storage; tenant queue quotas and retention remain deferred.                                                                                                                      |
| Product/backlog reads degrade into denial of service                                  | Migration 0032 adds workspace-leading product timeline indexes and partial workspace/status/age indexes for active/failed/dead reliability states. Inbound-request receipt, database statement, and database lock waits have separate configured bounds.                                                                                                                                                                                 | Route-handler wall time is not independently cancelled after request receipt. Index effectiveness depends on data distribution and query plans; write amplification and table growth remain. There is no production load test, autovacuum sizing, capacity plan, or per-tenant pagination contract in this phase.              |
| A configuration change silently turns the local controls into production              | Production environment boot throws unconditionally; dev JWT/harness require loopback; runtime role and migration compatibility are asserted. Phase 11's optional OpenAI path has separate explicit egress/process/pinned-model controls and does not remove those guards.                                                                                                                                                                | A future code change can remove a guard. Review, configuration tests, threat-model update, production-provider evaluation, and deployment policy are required; local code cannot prevent an authorized maintainer from changing it.                                                                                            |

## Security invariants

- `/api/v1` never accepts workspace/principal authority from route, query,
  header, or body data.
- A verified claim without an active current workspace membership is not an
  actor and cannot enter a tenant operation.
- API traffic runs as `durbash_app`; worker traffic runs as `durbash_worker`;
  neither runtime role owns tables or bypasses forced RLS.
- The raw AgentRun trace has no product route. Enabling product business routes
  does not enable `/internal`, and disabling the harness removes every
  `/internal/*` route.
- Product business, operations, and metrics endpoints require authentication
  and their declared permission. Health is the only unauthenticated surface.
- Raw URL/query/body/authorization/customer/provider/reliability content never
  becomes a generic request log or metric label.
- Metric route and series cardinality remains bounded independently of request
  values.
- Over-capacity work is rejected before route execution; authenticated
  per-principal limits use only the server-resolved actor.
- Readiness is false before product traffic is accepted and from the beginning
  of drain. Non-health work cannot be newly admitted while draining.
- A worker claims immediately before execution and cannot complete/fail after
  losing its exact unexpired lease fence.
- No job or outbox payload can exceed 64 KiB at the database trust boundary.
- Production boot cannot succeed while development JWT and fake-provider
  implementations define the runtime.

## Validation evidence and remaining production gates

The local Phase 6 gates cover configuration relationships and loopback guards;
product registration without the harness; cross-tenant object-ID reuse; closed
queries, errors, and raw-trace absence; security headers; response-path
concurrency release; principal read/write limits and bounded eviction; metrics
normalization/cardinality; lifecycle transitions and post-drain rejection;
just-in-time worker claims and fencing; the migration constraints/indexes; and
the existing forced-RLS catalog/security suite.

Before production enablement, add exhaustive numeric-bound coverage, every
product route/permission/idempotency combination, real-socket slow-receipt and
abort coverage, admission timeout/abort integration, an HTTP-integrated
principal-limit test, end-to-end signal ordering, repeated-close and worker
drain/deadline process tests, production-volume query plans/load tests, and the
real IdP/provider/distributed-ingress evidence required by this threat model.

Any foreign-tenant row, caller-selected workspace, product raw trace,
administrative runtime role, missing authorization, unbounded telemetry label,
unlogged/unchecked overload, post-drain admission, stale-worker commit, or
oversized durable payload is release-blocking.

## Incident posture

For suspected tenant or trace exposure, isolate the API, preserve request and
audit evidence, rotate the development signing secret if necessary, and verify
the exact runtime role, membership, tenant GUCs, RLS policies, and route that
served the response. Do not add a workspace override, enable an owner role, or
delete the trace during diagnosis.

For sustained overload, distinguish global `REQUEST_CAPACITY_EXCEEDED` from
actor-scoped `RATE_LIMIT_EXCEEDED`, honor `Retry-After`, and correlate route
latency with database and worker health. Raising a process-local number is not
a distributed mitigation.

For a backlog or stale lease, preserve the record, attempts, lease lineage,
AgentRun/tool/domain evidence, and safe worker logs. Reconcile whether a side
effect committed before any replay and retain the original idempotency key.
Never edit queue/outbox rows directly or force a stale completion.

For a metrics or log leak, disable access to the affected endpoint/sink,
preserve access records, rotate any exposed credential, and treat workspace or
principal metadata according to its retention classification. Never solve
cardinality pressure by adding raw IDs or URLs to another label.

See the [Phase 6 runbook](../runbooks/phase6-hardening.md) for concrete triage
and shutdown steps.

## Explicit MVP limitations and residual risk

- There is no production IdP, workload identity, key rotation/revocation,
  trusted TLS ingress, network policy, WAF, or distributed rate limiting.
- Metrics and principal buckets are process-local and reset on restart. There
  is no centralized backend, retention policy, dashboard, alert, quota, or SLO.
- `/metrics` is protected by a tenant actor permission but contains aggregate
  process evidence; production requires a separate operator trust boundary.
- Product list operations remain bounded and explicitly signal truncation, but
  do not yet expose a complete cursor-pagination contract or production load
  evidence. Contact field projections rely on trusted schema/application
  policy rather than a per-response byte budget.
- Local outbox capture does not deliver to a broker/channel, and no external
  provider reconciliation or channel adapter is present.
- The fake model and deterministic evaluation do not measure live provider
  prompt attacks, stochastic quality, latency, tokens, cost, or outages.
- Queue payload size is bounded per record, but queue depth, database size,
  retention, backups/restore, autovacuum, and disaster recovery are not proven.
- Graceful shutdown cannot protect work from `SIGKILL`, host failure, database
  failure, or an ambiguous external side effect.
- Multi-process, multi-host, multi-region, and multi-database fencing are
  deferred.

Production boot remains intentionally disabled. Enabling a non-loopback or
production deployment requires a new ADR/threat model, real identity/provider
adapters, distributed ingress and observability controls, operational evidence,
and live-provider release gates; it must not be achieved by relaxing the Phase
6 configuration guards.
