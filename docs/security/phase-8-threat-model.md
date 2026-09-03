# Phase 8 model gateway and attempt-policy threat model

- Status: Accepted for the local deterministic MVP
- Date: 2026-09-02
- Scope: provider-neutral model contract, request/response validation,
  deadlines, retry and repair policy, durable attempt evidence, semantic tool
  identity, and migration 0033
- Extends: [Phase 7 threat model](phase-7-threat-model.md) and
  [ADR 0014](../adrs/0014-model-gateway-and-durable-attempt-policy.md)

## Security objective

Phase 8 must ensure that no model adapter can select tenant authority, expand
the offered tool surface, bypass AgentRun limits, hide physical retries, or
turn malformed output into a durable success. Every physical adapter attempt
must be bounded, validated, deadline-constrained, normalized, and recorded
under the current job and AgentRun lease before another attempt starts.

Model-attempt evidence must explain availability and repair behavior without
becoming a second store of customer prompts, retrieved context, tool results,
provider payloads, exceptions, hidden reasoning, or raw provider identifiers.
Repeated equivalent tool calls must not gain a new side-effect identity merely
by changing a model-supplied call ID.

This objective applies to the local scripted fake provider. It does not approve
a live adapter, customer-data egress, provider credentials, public exposure, or
production boot.

## Assets

- Customer message text and the immutable AgentRun/configuration snapshot.
- System instructions, context items, source/trust labels, tool definitions,
  tool results, and the normalized model request.
- Provider/model identity and configuration version.
- Model output text, refusal/escalation reason, tool-call IDs/names/arguments,
  usage, duration, and provider invocation ID.
- AgentRun duration, model/tool/step budgets, provider-retry and
  invalid-output-repair budgets, and their durable counters.
- Job and AgentRun lease owner, lease version, and lease deadlines.
- Physical/logical invocation identity, request hash, provider invocation ID
  hash, normalized error metadata, and attempt events.
- Tool authorization, schema, idempotency, canonical argument hash, side
  effect, result, and reconciliation evidence.
- Availability under oversized, malformed, hanging, rate-limited, unavailable,
  or adversarial adapter behavior.

Requests and responses can contain tenant/customer information even though
their raw values are not stored in `model_invocations`. Request hashes and
provider-ID hashes can correlate repeated activity and remain operationally
sensitive. A future provider credential or outbound request would be a secret
and data-egress boundary; neither exists in the default Phase 8 composition.

## Trust boundaries and data flow

1. Product admission captures a tenant-scoped AgentRun with immutable
   provider/model/configuration and execution limits.
2. A fenced worker re-attests the active run to the published configuration,
   exact `fake`/`scripted-phase1` model, current permissions, and closed tool
   registry before building model work.
3. User text, retrieved data, and prior tool results enter the normalized
   `LlmRequest`. Context keeps its trust classification structurally separate
   from instructions; those values remain untrusted even when retrieved under
   tenant authorization.
4. `ValidatedLlmGateway` verifies the exact provider/model and the complete
   bounded request, clones it, and dispatches exactly one physical attempt with
   an abort signal and deadline. An invalid request is classified
   `INVALID_REQUEST` before adapter dispatch; it is not eligible for output
   repair.
5. The in-process scripted adapter returns a deterministic response and makes
   no network call. Its output crosses back through exact response, usage,
   offered-tool, count, text, argument, ID, and byte validation. A returned
   tool-call ID may not reuse an ID represented in request tool results, and an
   escalation reason must be a bounded uppercase identifier. Unknown errors
   cross only as a closed safe failure classification.
6. Agent Runtime decides whether a transient failure or invalid output may
   consume the AgentRun-wide retry/repair budget. It persists the attempt,
   normalized event, and any counter increment in a tenant transaction under
   both job and AgentRun fences before another attempt. A process-clock retry
   check is provisional. In the failure-evidence transaction, PostgreSQL time
   rechecks that backoff, the safety margin, and a 100 millisecond invocation
   window fit before the persisted AgentRun lease/run deadline, and rechecks
   the durable counter before coupling its increment to the scheduling event.
   Retry backoff is abortable. A valid response is recorded but not acted on if
   the post-call duration check reaches the run limit.
7. A valid tool call crosses the Tool Runtime authorization, schema,
   idempotency, timeout, execution, result-validation, and reconciliation
   boundary. Its registered timeout is capped by remaining run duration and job
   lease after the safety margin; duration is checked before dispatch, after
   tool completion, and after optional context refresh. Normal AgentRun
   execution cannot reach an exact-ID replay because the gateway rejected it in
   step 5. The executor's same-ID/same-semantics result replay remains a
   defensive idempotency path for other trusted callers. An application check
   and database unique index reject the same tool name/canonical arguments
   under a different call ID within one run.
8. Authorized internal trace readers can see normalized attempt metadata and
   hashes. The product API exposes AgentRun status but no raw trace endpoint.

The gateway, adapter composition, AgentRun worker, Tool Runtime, tenant unit of
work, migrations, forced-RLS policies, and catalog audit are trusted reviewed
code. User text, retrieved content, model requests and responses, adapter
exceptions, model-supplied IDs/arguments, configuration input, database rows,
and process timing are untrusted.

## Priority threats and controls

| Threat                                                                        | Mitigation and required evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Residual risk                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User or retrieved text changes the provider, model, tenant, or tool authority | Provider/model come from the immutable AgentRun snapshot and are re-attested to exact `fake`/`scripted-phase1`. The gateway compares them with its composed allowlist. Tool definitions are filtered from the closed registry by admitted configuration and current actor permissions; tool schemas contain no tenant/actor selector. Tenant context and Tool Runtime authorization remain authoritative.                                                                                                                                                                                          | A defect in deterministic planning or trusted configuration can still offer an unintended registered tool. Future live-model prompt-injection resistance is not established by the fake adapter.                |
| An oversized or malformed request exhausts memory or reaches the adapter      | The gateway requires exact keys, ordinary records, canonical non-sparse arrays, JSON-only finite values, bounded nesting, unique tool definitions/results, positive numeric limits, and a serialized request byte ceiling before dispatch. It returns non-retryable `INVALID_REQUEST`; the adapter is not called, no repair is offered, and the worker records safe failure evidence before terminalizing with `AGENT_INVALID_MODEL_REQUEST`. Tests cover extra properties, sparse/decorated arrays, duplicates, and byte limits.                                                                  | `structuredClone` and serialization still consume process resources up to configured bounds. Process-level concurrency controls are local, not fleet-wide quotas.                                               |
| A malformed response exploits permissive parsing or smuggles fields           | Response objects and every output variant use exact closed keys. Provider IDs, response bytes, final/refusal/escalation text, token counts, tool-call count, offered tool names, unique call IDs, and JSON argument bytes are bounded. Unknown output types and properties become `INVALID_RESPONSE`; rejected raw data is not persisted.                                                                                                                                                                                                                                                          | Validation code and JavaScript/runtime dependencies can contain defects. Semantic truth and safety of otherwise valid text are not proven by structural validation.                                             |
| A hanging adapter outlives the AgentRun or job lease                          | The worker derives each deadline from configured timeout, remaining run duration minus the safety margin, and remaining job lease minus the same margin. It rechecks duration after the call and propagates worker drain cancellation through the gateway. The gateway reports normalized `TIMEOUT` and uses local monotonic duration. Tests include an adapter that never settles.                                                                                                                                                                                                                | An adapter that ignores abort can continue background computation or transport work after the outer promise rejects. A future network adapter must prove transport cancellation and connection cleanup.         |
| A tool outlives the AgentRun or job lease                                     | Before Tool Runtime dispatch, the worker lowers the registered execution-policy timeout to the remaining run/job windows after the safety margin. A run window below 100 ms takes precedence and terminalizes as `MAX_RUN_DURATION_REACHED` without tool dispatch. If the run window is safe but the job-lease window is below 100 ms, the worker fails as `AGENT_TOOL_INVOCATION_DEADLINE`. Duration is checked again after tool completion and after optional context refresh.                                                                                                                   | A tool handler that ignores abort may continue background work after Tool Runtime returns a timeout. The closed local tools still depend on transaction and reconciliation controls for authoritative outcomes. |
| A drain signal permits another model attempt or leaves the run resumable      | Phase 0 stops claiming work and passes cancellation into the active gateway call and retry backoff. An aborted invocation records normalized `TIMEOUT`; the handler then fails the run with `AGENT_WORKER_DRAINED`, and no subsequent adapter attempt starts. If drain arrives during backoff, already committed retry-scheduled evidence and its counter remain truthful historical evidence even though the next attempt never starts.                                                                                                                                                           | A non-cooperative adapter may continue background work after cancellation. Drain is terminal for the claimed run rather than a pause/resume mechanism.                                                          |
| Adapter exceptions leak credentials, payloads, or transport detail            | Only closed failure codes are recognized. Safe messages and maximum retryability come from kernel-owned mappings; an adapter may veto but cannot elevate retryability. Unknown or malformed exceptions become non-retryable `INTERNAL`. Durable errors contain only `{code, retryable}`; logs/responses must not include the original exception.                                                                                                                                                                                                                                                   | Memory dumps, debugger access, or a newly added adapter's own logging can expose data. This phase supplies no centralized log-retention or access-control evidence.                                             |
| Hidden retries obscure cost or duplicate work                                 | The validating gateway invokes its adapter once and contains no retry loop. Agent Runtime owns retries, persists each failed attempt and scheduling event before the next attempt, and keeps logical and physical invocation identities separate. Integration evidence proves one `UNAVAILABLE` failure followed by one success creates two rows for one logical call.                                                                                                                                                                                                                             | A future adapter could violate its contract internally. Adapter conformance and billed-provider reconciliation remain future requirements.                                                                      |
| Transient failures create a retry storm                                       | Only adapter-permitted, normalized `RATE_LIMITED`, `TIMEOUT`, and `UNAVAILABLE` outcomes may retry. The process-clock check is provisional. In the failure-evidence transaction, while the job fence is held, one conditional statement uses PostgreSQL `clock_timestamp()` to require that backoff, the safety margin, and a 100 ms window fit before the persisted AgentRun lease and `started_at + maxRunDurationMs`; it also rechecks the run fence and persisted counter. Counter increment and scheduling event are coupled. Time or budget loss yields `MODEL_ATTEMPT_FAILED`, not a retry. | There is no provider-specific exponential backoff, jitter, circuit breaker, distributed concurrency budget, cost quota, or fleet-wide rate limiter. Those are required before live-provider use.                |
| Invalid output loops indefinitely or turns into success                       | Gateway contract failures and valid `INVALID` outputs are recorded as failed attempts. Only the immutable repair budget permits another attempt, using one fixed kernel-authored system instruction. Every repair re-enters the same validation, deadline, and evidence path. Exhaustion fails the AgentRun with a sanitized code.                                                                                                                                                                                                                                                                 | The repair instruction does not make a live model safe or correct. Original request content is resent, and a structurally valid but semantically wrong answer can still pass this boundary.                     |
| Adapter-provided timing or usage forges operational truth                     | Attempt duration is measured locally and replaces the adapter value. Usage must be finite, nonnegative safe integers and output tokens cannot exceed the request maximum; database JSON size is bounded.                                                                                                                                                                                                                                                                                                                                                                                           | Input/output token counts remain adapter assertions, not independently metered billing evidence. Wall-clock scheduling and event-loop delay affect local duration.                                              |
| Raw prompts, outputs, provider IDs, or errors leak through durable evidence   | `model_invocations` stores only request hash, normalized output class/count/usage/duration, optional SHA-256 provider-ID hash, and normalized failure metadata. Database checks bound usage/error objects and restrict the provider hash format. Internal trace projects only those normalized fields; product routes omit trace.                                                                                                                                                                                                                                                                  | Hashes may permit equality correlation or dictionary attacks on low-entropy inputs and are not anonymization. Retention/privacy policy for trace metadata remains deferred.                                     |
| A response arrives after the run-duration budget                              | After an otherwise valid non-`INVALID` response, the worker rechecks elapsed run duration before acting on the output. It records the physical invocation as successful, terminalizes the run as `LIMIT_REACHED` with `MAX_RUN_DURATION_REACHED`, and emits limit event/audit/outbox evidence. It executes no tool, sends no final/refusal message, and performs no escalation handoff from that late response.                                                                                                                                                                                    | The adapter has already consumed local time and may have reported usage. Timing remains process-local and can be affected by event-loop delay.                                                                  |
| An admitted execution limit becomes an unaudited generic failure              | Model-call, tool-call, total-step, and run-duration decision branches use a fenced `LIMIT_REACHED` transition with closed reason codes, `RUN_LIMIT_REACHED`, audit, and outbox evidence. The transaction locks the current run, checks the current job and AgentRun lease/version, releases the run lease, and fails closed if the fence is lost. The post-response duration branch atomically includes the successful invocation. Independent short-window model/job-lease errors remain explicit invocation-deadline failures rather than false count-limit evidence.                            | Process timing determines when a branch observes the duration boundary. A lost fence prevents limit evidence and requires dependency/fencing incident handling rather than local recovery.                      |
| A model repeats a tool side effect or result                                  | Returned calls must name an offered tool and have unique IDs. A call ID already represented in request tool results becomes `INVALID_RESPONSE` in the validated gateway, so normal AgentRun execution never reaches exact-ID replay. The Tool Runtime executor still returns same-ID/same-semantics evidence as an idempotency defense if another trusted path invokes it. Before execution, the worker rejects the same run/tool/arguments hash under a different ID with `REPEATED_EQUIVALENT_TOOL_CALL`; a unique database index closes races.                                                  | SHA-256/canonicalization defects or an intentionally changed argument can produce a different identity. External side effects and reconciliation remain outside the current closed local tools.                 |
| Escalation is recorded but automation continues                               | Escalation reason codes match `[A-Z][A-Z0-9_]{0,127}`. In the same tenant transaction as the successful attempt and terminal run event, the worker conditionally changes the admitted conversation from AI/HYBRID plus AUTOPILOT to HUMAN, OFF, and WAITING_INTERNAL, increments its version, and writes audit/outbox evidence. A version/ownership/automation conflict rolls back the handoff and fails closed. It emits no model message or post-turn job.                                                                                                                                       | Phase 8 supplies no external case-management connector, staffing SLA, or notification delivery evidence; the local outbox handler only captures the event.                                                      |
| Cross-tenant attempt or tool evidence becomes visible or mutable              | Every attempt and tool row has workspace-leading composite identity and foreign keys, forced RLS, and narrow app/worker grants. Writes occur inside the claimed row's tenant transaction with job and AgentRun lease assertions. Foreign-workspace trace lookup remains not found. Migration 0033 changes no owner, grant, RLS policy, foreign key, or definer capability.                                                                                                                                                                                                                         | An owner/superuser or defect in trusted tenant-context code can bypass the runtime boundary. Database administration remains a privileged security domain.                                                      |
| A stale worker writes ambiguous evidence during the schema upgrade            | Phase 8 binaries require schema 33 exactly. Logical and attempt fields are non-null with no write defaults; deployment procedure drains all older workers before migration. The catalog audit verifies columns, checks, uniqueness, hash shape, size bounds, and the semantic unique index.                                                                                                                                                                                                                                                                                                        | The migration is not mixed-version/zero-downtime. Operational failure to drain can reject old writes, and the unique index build may hold a write lock.                                                         |
| A configuration change silently enables production or a live provider         | Phase 8 accepts only `fake`; Phase 11's OpenAI path requires separate explicit egress, process, credential, pinned-model, and Agent-configuration controls under ADR 0017. Production boot remains rejected and the listener stays loopback-only. Environment-to-tool mapping is exhaustive and maps `production` to `PRODUCTION`, never to development.                                                                                                                                                                                                                                           | A reviewed code change can remove these guards. Any additional adapter or production use requires another threat model, architecture decision, operating controls, and release evidence.                        |

## Security invariants

- One gateway invocation causes at most one adapter invocation.
- An adapter is not called until the complete request and exact provider/model
  pass validation.
- Malformed, oversized, and disallowed requests are non-retryable, never reach
  the adapter or repair path, and terminalize with safe
  `AGENT_INVALID_MODEL_REQUEST` evidence.
- Every accepted response satisfies the closed output contract and only calls
  tools offered in that request.
- Adapter text, exception detail, and duration are not trusted. Kernel policy
  caps retryability; an adapter can only veto a retry.
- Every physical failure is durably recorded before a subsequent attempt is
  scheduled.
- A retry/repair counter and scheduling event commit only after PostgreSQL time,
  persisted budget, job lease, and AgentRun lease pass again in the same
  failure-evidence transaction.
- Worker drain cancels the active invocation or backoff and prevents a
  subsequent adapter attempt; it terminalizes the run with
  `AGENT_WORKER_DRAINED` rather than pausing it.
- Provider retries and invalid-output repairs cannot exceed the immutable
  AgentRun-wide budgets.
- Logical model-step counts do not hide or absorb physical attempt identity.
- Raw prompts, context, tool results, responses, provider payloads, exceptions,
  and provider invocation IDs do not enter model-attempt rows or trace output.
- A repeated semantic tool call under a new call ID cannot create a second
  durable execution in the same AgentRun.
- A call ID already represented in tool results is rejected by the gateway,
  while the executor's exact-ID/same-semantics replay remains a defensive
  idempotency path outside normal AgentRun execution.
- A valid response observed after the run duration expires is recorded but
  cannot cause a tool, message, or escalation action.
- Model-call, tool-call, total-step, and run-duration decisions terminalize as
  fenced `LIMIT_REACHED` evidence with a closed reason code.
- A tool timeout cannot exceed its registered policy or the remaining
  run/job-lease window after the safety margin; duration is checked after the
  tool and after context refresh before another model attempt.
- Attempt and tool evidence remains tenant-scoped under forced RLS and current
  job/AgentRun fences.
- Escalation terminalizes the run and atomically disables conversation
  automation under human ownership.
- Phase 8 code runs only with schema 33; pre-Phase-8 workers are drained before
  the migration.
- Production boot and non-`fake` provider configuration remain disabled.

## Required release evidence

Every Phase 8 release must retain or expose:

- gateway tests for provider/model allowlisting, exact request/response shape,
  byte/count/text/argument/usage bounds, offered-tool enforcement, defensive
  copies, prior-result tool-call-ID rejection, invalid-request classification,
  local timing, abort propagation, deadline enforcement, safe failure
  normalization, and one adapter call per invocation;
- scripted-adapter tests for deterministic consumption, mismatch/exhaustion,
  modeled failure, defensive request capture, and abort without script
  consumption;
- worker composition tests proving unsupported snapshots are rejected before
  adapter dispatch;
- database-backed AgentRun evidence for a transient failure followed by
  success, including two physical rows, one logical invocation, ordered attempt
  numbers, normalized error, hashed provider ID, retry event, and durable
  counter;
- database-backed evidence that retry admission can expire inside the
  failure-evidence transaction without incrementing a counter or emitting a
  retry-scheduled event;
- database-backed evidence for fenced model/tool/step/duration
  `LIMIT_REACHED` transitions and for tool timeout capping at the run/job
  deadline;
- catalog-audit evidence for schema-33 columns, nullability/defaults,
  nonnegative/positive checks, hash shape, JSON size limits, physical/logical
  uniqueness, and semantic tool-call uniqueness;
- existing Tool Runtime authorization, idempotency, concurrency,
  reconciliation, append-only trace, and tenant-isolation gates;
- configuration tests for all numeric bounds and cross-field deadline/size
  relationships; and
- a passing deterministic evaluation artifact identified as
  `kernel-mvp-phase8+...`, without claiming live-provider coverage.

Any cross-tenant attempt exposure, unauthorized or duplicated side effect,
unrecorded retry, retry beyond the admitted budget, accepted unoffered tool,
raw model/provider data in durable evidence, stale-worker write during upgrade,
or production/non-fake boot is release-blocking.

## Incident posture

For unexpected provider retry, invalid request, invalid-output repair, script
mismatch, authentication failure, timeout, drain cancellation, or post-call
duration limit in the default fake composition, stop and drain the affected
worker. Preserve the AgentRun, model invocation rows, run events, tool
executions/events, audit records, outbox records, and job lease history.
Compare the physical/logical sequence and normalized failure code; do not add
the original request, response, exception, or provider ID to an incident
ticket.

For a duplicate semantic-tool rejection, preserve the earlier authoritative
tool execution and the later model attempt. Do not delete evidence or bypass
the unique index to continue the run. If any side effect may be ambiguous,
follow the existing Tool Runtime reconciliation posture and never report
success without authoritative evidence.

For a migration incident, keep old workers stopped. Do not edit an applied
migration or weaken constraints. Fix forward with a schema-33-compatible
artifact, or perform a reviewed full restore that explicitly accounts for
later writes.

## Explicit MVP limitations

- Phase 8 itself composed only deterministic `fake`/`scripted-phase1`. Phase 11
  adds the first guarded OpenAI path under
  [ADR 0017](../adrs/0017-controlled-openai-live-provider.md) without changing
  the fake default or enabling production.
- Phase 11's small live suite does not establish production model behavior,
  cost, latency distribution, data-processing compliance, regional enforcement,
  or lifecycle readiness.
- Structural response validation does not establish semantic correctness,
  groundedness, prompt-injection resistance, or general model safety.
- The outer timeout cannot force an adapter that ignores abort to stop its
  underlying work.
- Retry/backoff/concurrency controls are local and do not provide a distributed
  circuit breaker, provider quota, or fleet cost limit.
- Usage is normalized adapter metadata, not independently reconciled billing.
- Request and provider-ID hashes remain correlatable operational metadata; no
  production retention/deletion program is implemented.
- Existing evaluation remains deterministic and cannot establish stochastic
  live-model quality, drift, safety, or reliability.
- Production boot, public ingress, external delivery, external actions,
  centralized telemetry, incident operations, and backup/restore evidence
  remain deferred.

Phase 8 is the contract and evidence foundation required before a live-provider
decision. It is not that decision and must not be presented as production
readiness.
