# ADR 0014: Provider-neutral model gateway and durable attempt policy

- Status: Accepted
- Date: 2026-09-02
- Owners: Kernel, Agent Runtime, Security, Reliability
- Extends: ADR 0006, ADR 0007, ADR 0010, ADR 0011

## Context

The kernel already described model requests and responses through the
provider-neutral `@durbash/llm` contract, but the database-backed AgentRun
worker still instantiated its deterministic scripted provider inside the turn
loop. That path did not put every physical attempt behind one validation and
deadline boundary, and it did not apply the admitted AgentRun's
`maxProviderRetries` or `maxInvalidOutputRepairs` limits.

The durable trace also treated an invocation as both a logical model call and
one physical adapter attempt. That representation cannot explain a timeout
followed by a successful retry without either overwriting evidence or counting
the retry as a new reasoning step. Recording only the eventual success would
hide dependency instability and make retry behavior unauditable.

Selecting a live model provider is intentionally outside this decision. A live
adapter would introduce customer-data egress, provider credentials, network
policy, regional processing, retention, cost, availability, model lifecycle,
and stochastic release-evidence decisions. Phase 8 establishes the local
contract and evidence boundary without making those choices.

## Decision

### Put every physical adapter call behind one validating gateway

`LlmGateway.invoke` represents exactly one physical attempt and accepts an
optional abort signal. `ValidatedLlmGateway` decorates an adapter and:

- requires the request's provider and model to equal the composed allowlist;
- validates exact request and response shapes, including canonical arrays and
  JSON-only values;
- bounds serialized request and response bytes, provider invocation ID bytes,
  final text, offered tool definitions, returned tool calls, and tool
  arguments;
- accepts tool calls only for exact tools offered in the request, with
  non-empty unique call IDs that do not reuse an ID already represented in the
  request's tool results;
- bounds normalized token usage and rejects output-token usage above the
  admitted request maximum;
- clones the validated request before adapter dispatch and validates a cloned
  response against the original request snapshot;
- enforces the per-attempt deadline even when an adapter does not settle;
- replaces adapter-reported duration with a local monotonic measurement; and
- maps declared and unknown adapter errors to a closed failure code and safe
  message. A closed kernel policy caps which codes may retry, while an adapter
  may veto retry by declaring `retryable: false`; it cannot make another code
  retryable.

The gateway never retries. Retry policy remains above the adapter boundary so
Agent Runtime can durably record one row for every attempt before starting the
next one. A future adapter must also honor the supplied abort signal and cancel
its transport; the outer deadline is not permission for background work to
continue.

A malformed request, disallowed provider/model, or invalid physical attempt
number is classified as non-retryable `INVALID_REQUEST`. It is rejected before
adapter dispatch, recorded as failed normalized evidence by the worker, and
terminalizes the run as `AGENT_INVALID_MODEL_REQUEST`; it is not an
invalid-output repair.

### Compose only the deterministic local adapter in Phase 8

The Phase 8 worker composes `ComposedPhase1ModelGateway` with provider `fake`
and model `scripted-phase1`. Its `LLM_PROVIDER` contract accepted only `fake`.
The default adapter is
`ScriptedLlmProvider`, runs in process, and performs no network I/O.

An adapter-factory seam exists for unit and integration tests. It is not a
runtime plugin registry, a provider protocol, or authorization to load a live
SDK. Adding a live adapter requires a separate reviewed decision for data
classification and egress, credentials, network controls, residency,
retention, timeouts, rate limits, billing, model/version pinning, monitoring,
and live-provider evaluation.

[ADR 0017](0017-controlled-openai-live-provider.md) later adds one explicitly
guarded OpenAI composition while preserving fake as the default and every
provider-neutral validation, deadline, attempt-evidence, retry, and repair
decision in this ADR.

AgentRun execution re-attests the immutable provider/model snapshot to
`fake`/`scripted-phase1` before work begins. Provider or model configuration
cannot be selected by user text, retrieved context, a model output, or a tool
argument.

### Make Agent Runtime own retries and repairs

The worker distinguishes:

- a logical invocation, which is one model step counted against
  `maxModelCalls`; and
- a physical invocation, which is each adapter attempt, including failures and
  repairs.

Attempt numbers start at one for each logical invocation. Physical invocation
numbers increase monotonically across the AgentRun. The AgentRun-wide
`maxProviderRetries` and `maxInvalidOutputRepairs` budgets come from the
immutable limits captured at admission; the current admitted defaults are one
of each.

Only normalized `RATE_LIMITED`, `TIMEOUT`, and `UNAVAILABLE` failures may use
the provider-retry budget. An `INVALID_RESPONSE` failure, or a structurally
valid `INVALID` output, may use the invalid-output-repair budget. Before a
repair attempt, the worker adds one fixed system message that asks for exactly
one valid final response, refusal, escalation, or non-empty tool-call list. No
provider text or exception detail is copied into that instruction.

Every retry uses the configured fixed, bounded backoff. Before an attempt, its
deadline is the minimum of:

- `LLM_INVOCATION_TIMEOUT_MS`;
- the remaining admitted AgentRun duration after the safety margin; and
- the remaining job lease after `LLM_LEASE_SAFETY_MARGIN_MS`.

The worker refuses to start another attempt when less than 100 milliseconds
remain. A process-clock check first decides whether a proposed retry or repair
is worth presenting to durable admission. That check is provisional. Inside
the same tenant transaction that inserts the failed attempt and holds the job
fence, one conditional statement uses PostgreSQL `clock_timestamp()` to
require that backoff, the lease safety margin, and a 100 millisecond minimum
invocation window still fit before both the persisted AgentRun `lease_until`
and `started_at + maxRunDurationMs`. It also rechecks the AgentRun
owner/version/status fence and the persisted retry/repair counter. The counter
update and its retry-scheduled event are coupled in that statement; otherwise
the transaction records `MODEL_ATTEMPT_FAILED` and the worker does not retry.

The worker drain signal is propagated to the gateway and the retry wait: an
in-flight call or backoff is canceled and no subsequent adapter attempt starts.
If drain wins during an already-scheduled backoff, its committed scheduling
event and counter remain as evidence of the decision made before drain, while
the run terminates as `AGENT_WORKER_DRAINED`. A failure row and, when
applicable, the AgentRun retry/repair counter and scheduling event commit under
the current job and AgentRun lease fences before the worker waits or starts
another attempt. Exhausted or non-retryable failures transition the run through
the normal sanitized failure path.

The worker rechecks total AgentRun duration after every otherwise valid adapter
response. If the response completed after the admitted duration, the response
is recorded as a successful physical attempt, but the run atomically becomes
`LIMIT_REACHED` with reason `MAX_RUN_DURATION_REACHED`. The late output is not
executed: it cannot invoke a tool, create a final/refusal message, or perform an
escalation handoff.

The explicit admitted model-call, tool-call, total-step, and run-duration limit
branches terminalize through fenced `LIMIT_REACHED` evidence rather than the
generic failure path. The reasons are `MAX_MODEL_CALLS_REACHED`,
`MAX_TOOL_CALLS_REACHED`, `MAX_TOTAL_STEPS_REACHED`, and
`MAX_RUN_DURATION_REACHED`. Under the current job and AgentRun lease, the limit
transaction releases the run lease and writes `RUN_LIMIT_REACHED`, audit, and
outbox evidence. The post-response duration case includes the successful model
attempt in that same transaction.

Before entering Tool Runtime, the worker caps the registered tool execution
timeout by both remaining AgentRun duration and remaining job lease after the
safety margin. If fewer than 100 milliseconds remain in the run window, it
records `MAX_RUN_DURATION_REACHED` without starting the tool. If the job-lease
window is that short while the run window is still safe, it fails closed as
`AGENT_TOOL_INVOCATION_DEADLINE`; lease exhaustion is not mislabeled as an
admitted run limit. After Tool Runtime returns and the run is fenced back to
model execution, duration is checked before any context refresh and again after
a refreshed context is persisted. The top-of-loop check similarly catches time
consumed by initial context building before the first model attempt.

### Persist normalized attempt evidence, not model content

Migration `0033_model_gateway_attempt_policy.sql` advances the required schema
version to 33. It adds:

- nonnegative `provider_retry_count` and
  `invalid_output_repair_count` fields to `agent_runtime.agent_runs`;
- positive `logical_invocation_number` and `attempt_number` fields to every
  `agent_runtime.model_invocations` row;
- an optional `provider_invocation_id_hash` that accepts only a lowercase
  SHA-256 digest;
- uniqueness for the physical invocation sequence and for each logical
  invocation/attempt tuple; and
- database size checks of 8 KiB for normalized usage and 32 KiB for normalized
  error metadata.

Existing invocation rows backfill as attempt 1 of their existing invocation
number. Successful attempts store normalized output type, tool-call count,
usage, measured duration, request hash, and the hash of the bounded provider
invocation ID. Failed attempts store status, output classification, measured
duration, request hash, and only `{code, retryable}` error metadata. The raw
prompt, messages, context, tool results, response, provider payload, exception,
and provider invocation ID are not stored in model-attempt evidence. Hashes are
still operationally sensitive and are not treated as anonymization.

The internal, permission-projected trace includes the new attempt identity and
normalized fields. The product API continues to omit the raw trace surface.

### Reject repeated equivalent tool calls

A model can repeat the same tool name and canonical arguments under a new call
ID. That must not bypass exact-call replay policy or cause another durable side
effect. The worker checks for an existing semantic call within the AgentRun,
and migration 0033 adds a unique index on
`(workspace_id, agent_run_id, tool_name, arguments_hash)` as the race-safe
database invariant. The existing Tool Runtime authorization, validation,
idempotency, execution, and reconciliation path remains authoritative.
Reusing a call ID that already has a tool result is an invalid model response
at the validating gateway and may consume the bounded repair budget. Normal
AgentRun execution therefore never sends that exact-ID replay to Tool Runtime.
Tool Runtime's same-ID/same-semantics replay branch remains a defense for direct
or recovery re-entry through another trusted path; the executor itself does
not reject that exact replay.

### Make escalation a fail-closed handoff

A validated escalation reason matches `[A-Z][A-Z0-9_]{0,127}`. In one tenant
transaction, the worker inserts the successful model-attempt evidence, moves
the still-current AI/HYBRID AUTOPILOT conversation to ownership `HUMAN`,
automation `OFF`, and status `WAITING_INTERNAL`, terminalizes the AgentRun as
`ESCALATED`, and stores the reason in normalized run-event, audit, and outbox
evidence. If the conversation version/ownership/automation fence does not
match, the transaction rolls back and the run fails closed. Escalation does not
generate an outbound model message or silently admit another autonomous turn.

### Require a coordinated schema rollout

Phase 8 API and worker artifacts require schema version 33 exactly. The new
logical and attempt columns are mandatory for new writes and deliberately have
no defaults. Every pre-Phase-8 worker must therefore be drained and stopped
before migration 0033 is applied. Starting an old artifact after migration is
unsupported.

Applied migrations remain immutable. Rollback is stop-and-fix-forward (or a
reviewed database restore), not editing migration 0033 or deleting attempt
evidence. The transaction-scoped semantic unique-index build may hold a write
lock on a retained `tool_executions` table and must be planned accordingly.

### Keep production disabled

`NODE_ENV=production` remains a configuration error. The worker maps the
environment exhaustively to `DEVELOPMENT`, `TEST`, or `PRODUCTION`; it never
aliases a future production path to development. This makes a later removal of
the production boot guard fail through existing tool-environment controls
instead of silently inheriting development behavior.

The kernel remains loopback-only, uses local outbox capture and the scripted
fake model, and has no live provider credentials, network calls, billing,
production ingress, workload identity, distributed rate limiting, centralized
telemetry, retention/privacy operation, recovery evidence, or external action
delivery.

## Alternatives considered

### Integrate a selected vendor now

Rejected. It would silently decide data egress, identity, regional processing,
credential, model-version, and cost policy before those requirements exist.

### Let each adapter retry internally

Rejected. Hidden attempts obscure cost and availability, cannot be fenced and
persisted individually, and may outlive the AgentRun or job lease.

### Persist only the final result

Rejected. It hides timeouts, invalid-output repairs, and retry exhaustion and
prevents a reviewer from distinguishing one logical call from several physical
attempts.

### Store complete provider requests and responses for debugging

Rejected. Those payloads can contain customer messages, retrieved CRM/Memory/
Knowledge content, tool results, and provider diagnostics. Phase 8 stores
bounded normalized metadata and hashes only.

### Reuse schema version 32

Rejected. Durable attempt identity, counters, evidence bounds, and semantic
tool-call uniqueness require database invariants. An empty or application-only
change would leave older workers and retained evidence ambiguous.

## Consequences

The live AgentRun path now has one provider-neutral validation point, bounded
deadlines and retries, and an append-only explanation of every physical model
attempt. A transient failure followed by success remains one logical model
call while exposing both physical attempts. Invalid outputs can be repaired
only within the admitted budget, and repeated equivalent tool calls cannot
gain a new durable identity merely by changing a call ID.

The additional attempt rows and events consume storage, retries add bounded
latency, and migration 0033 requires a coordinated drain and may take a write
lock while building its unique index. Request hashes and provider-ID hashes can
still correlate repeated activity and need normal trace access and retention
controls.

Most importantly, this is a provider-readiness boundary, not live-provider
readiness. The default behavior remains deterministic, local, and fake. Phase
8 supplies no evidence about provider latency, rate limits, token accounting,
cost, quality variance, safety drift, data handling, or production
availability.
