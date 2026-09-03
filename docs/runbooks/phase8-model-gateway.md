# Phase 8 model gateway and attempt-policy runbook

## Purpose and boundary

Phase 8 puts every database-backed AgentRun model attempt behind a
provider-neutral validation/deadline boundary and records retries and
invalid-output repairs as separate durable attempts. This runbook covers local
configuration, migration 0033, rollout, evidence inspection, failure triage,
and rollback posture.

The only composed provider is still `fake` with model `scripted-phase1`.
`ScriptedLlmProvider` runs in process and performs no network I/O. There is no
live provider adapter, provider credential, customer-data egress, billed call,
or production model evidence in this phase. `NODE_ENV=production` remains
rejected, and the kernel must remain on loopback.

See [ADR 0014](../adrs/0014-model-gateway-and-durable-attempt-policy.md) for
the decision and the [Phase 8 threat model](../security/phase-8-threat-model.md)
for the security boundary.

## Configure the local gateway

The worker reads these settings:

| Setting                                 | Default  | Accepted range and effect                                                                     |
| --------------------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `LLM_PROVIDER`                          | `fake`   | Closed literal; no other provider is composed.                                                |
| `LLM_INVOCATION_TIMEOUT_MS`             | `5000`   | 100-30,000 ms upper bound for one physical attempt.                                           |
| `LLM_LEASE_SAFETY_MARGIN_MS`            | `250`    | 50-5,000 ms reserved before job-lease expiry.                                                 |
| `LLM_RETRY_BACKOFF_MS`                  | `100`    | 0-10,000 ms fixed wait before a scheduled retry or repair.                                    |
| `LLM_MAX_REQUEST_BYTES`                 | `262144` | 4,096-1,048,576 UTF-8 bytes for the serialized normalized request.                            |
| `LLM_MAX_RESPONSE_BYTES`                | `65536`  | 1,024-262,144 UTF-8 bytes for the serialized normalized response.                             |
| `LLM_MAX_PROVIDER_INVOCATION_ID_LENGTH` | `256`    | 32-512; applied as a UTF-8 byte ceiling before only the ID hash is retained.                  |
| `LLM_MAX_TOOL_DEFINITIONS`              | `16`     | 1-64 exact tool definitions offered in one request.                                           |
| `LLM_MAX_TOOL_CALLS_PER_RESPONSE`       | `1`      | 1-8 gateway ceiling; the current AgentRun handler still requires exactly one sequential call. |
| `LLM_MAX_TOOL_ARGUMENTS_BYTES`          | `8192`   | 256-65,536 UTF-8 bytes for each normalized tool-argument object.                              |
| `LLM_MAX_FINAL_RESPONSE_BYTES`          | `32768`  | 256-32,768 UTF-8 bytes for final/refusal/escalation text.                                     |

Configuration also requires:

- `LLM_LEASE_SAFETY_MARGIN_MS` to be shorter than both
  `LLM_INVOCATION_TIMEOUT_MS` and `JOB_LEASE_MS`;
- the final-response and tool-argument limits not to exceed
  `LLM_MAX_RESPONSE_BYTES`; and
- every value to satisfy the closed schema before the process connects to
  business dependencies.

The request deadline used for an attempt can be lower than the configured
timeout. The worker takes the minimum of the configured timeout, remaining
AgentRun duration after the safety margin, and remaining job lease after the
safety margin. It refuses to start another attempt when that result is below
100 milliseconds.

Tool execution has no Phase 8 environment timeout override. Each registered
tool keeps its execution-policy timeout, and the worker lowers that timeout to
the remaining AgentRun and job-lease windows after the same safety margin. It
does not start a tool when fewer than 100 milliseconds remain in the run
window. When that run window is still safe but the job-lease window is below
100 milliseconds, it instead fails closed as
`AGENT_TOOL_INVOCATION_DEADLINE`.

The retry budgets are not environment variables. They are immutable AgentRun
limits captured at admission. The current product admission snapshot uses:

| Limit                     | Current value | Meaning                                                 |
| ------------------------- | ------------- | ------------------------------------------------------- |
| `maxProviderRetries`      | `1`           | AgentRun-wide retries after the first physical attempt. |
| `maxInvalidOutputRepairs` | `1`           | AgentRun-wide response-contract repair attempts.        |
| `maxModelCalls`           | `3`           | Successful logical model steps.                         |
| `maxRunDurationMs`        | `30000`       | Total bounded AgentRun execution duration.              |

Do not increase an admitted retry budget to compensate for dependency
instability. Review worst-case latency, job lease, idempotency, provider cost,
and fleet concurrency before publishing a different immutable configuration.

## Understand retry and repair behavior

The validating gateway performs exactly one adapter call. The worker may
schedule another physical attempt only as follows:

| Normalized outcome                                                     | Automatic action                                                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `RATE_LIMITED`, `TIMEOUT`, or `UNAVAILABLE`                            | Retry only when the adapter permits it, the provider-retry budget remains, and the backoff leaves a safe deadline. |
| Pre-dispatch gateway `INVALID_REQUEST`                                 | Fail as a kernel/configuration request defect without adapter dispatch, retry, or repair.                          |
| Adapter-declared `INVALID_REQUEST`                                     | Record the single dispatched attempt, then fail without retry or repair; kernel policy keeps it non-retryable.     |
| Gateway `INVALID_RESPONSE`                                             | Add the fixed repair instruction and retry only while the repair budget remains.                                   |
| Valid response whose output type is `INVALID`                          | Record it as failed `INVALID`, then apply the same repair policy.                                                  |
| `AUTHENTICATION`, `SCRIPT_EXHAUSTED`, `SCRIPT_MISMATCH`, or `INTERNAL` | Record failure and fail the run without provider retry.                                                            |
| Exhausted retry or repair budget                                       | Record the final failed attempt and fail the run.                                                                  |

Adapter failure messages are discarded. Persisted failure metadata contains
only the normalized code and effective retryability. The kernel's closed code
map is the maximum retry authority; an adapter can veto a retry but cannot
elevate a non-retryable code. The worker uses a fixed safe message. A repair
request adds only this fixed instruction:

```text
The previous output failed the response contract. Return exactly one valid
final response, refusal, escalation, or non-empty tool-call list.
```

No hidden adapter retry is permitted. A durable attempt row and scheduling
event must commit under the current job and AgentRun lease fences before the
configured backoff and next attempt. A process-clock feasibility check is only
provisional. Inside the failure-evidence transaction, while the job fence is
held, one conditional statement uses PostgreSQL `clock_timestamp()` to require
that the fixed backoff, lease safety margin, and a 100 ms invocation window
still fit before the persisted AgentRun lease and
`started_at + maxRunDurationMs`. It also rechecks the AgentRun
owner/version/status fence and persisted AgentRun-wide budget. The accepted
counter update and retry/repair-scheduled event are coupled in that statement.
If time or budget was lost, the failed attempt and `MODEL_ATTEMPT_FAILED` event
remain, but no retry starts.

Worker drain cancels an in-flight invocation or backoff and prevents a
subsequent adapter attempt. If drain arrives after a retry event and counter
committed but during its backoff, that evidence remains and the run fails as
`AGENT_WORKER_DRAINED`; the scheduled adapter call does not start.

After any otherwise valid response, the worker rechecks the total AgentRun
duration before acting on the output. A late response is still retained as a
successful physical attempt, but the run becomes `LIMIT_REACHED` with reason
`MAX_RUN_DURATION_REACHED`. The worker does not execute a late tool call,
create a late final/refusal message, or perform a late escalation handoff.

The worker also rechecks duration after initial context work at the next loop
boundary, after Tool Runtime returns and before context refresh, and after a
refreshed context is persisted. Model-call, tool-call, total-step, and
run-duration limit decisions use a fenced `LIMIT_REACHED` transition with a
`RUN_LIMIT_REACHED` event plus `agent.run.limit_reached` audit and outbox
evidence. The known reason codes are:

| Reason code                | Decision boundary                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `MAX_MODEL_CALLS_REACHED`  | Before another logical model call.                                                  |
| `MAX_TOOL_CALLS_REACHED`   | After a valid tool-call response, before entering Tool Runtime.                     |
| `MAX_TOTAL_STEPS_REACHED`  | Before another model step or, after a tool-call response, before another tool step. |
| `MAX_RUN_DURATION_REACHED` | At loop, post-response, pre-tool, post-tool, and post-context duration checks.      |

The pre-model safety-window failure `AGENT_MODEL_INVOCATION_DEADLINE` and the
pre-tool job-lease failure `AGENT_TOOL_INVOCATION_DEADLINE` are deadline
failures, not evidence that the corresponding admitted count/duration limit
has already elapsed.

## Preflight migration 0033

Drain and stop every API and worker running a pre-Phase-8 artifact before the
migration. The new `logical_invocation_number` and `attempt_number` columns are
mandatory and have no defaults for new writes; an older worker cannot safely
persist a model invocation after migration 0033. Old artifacts also expect the
previous schema compatibility version.

On retained data, run this read-only preflight with the migrator connection:

```bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SET LOCAL ROLE durbash_owner;

SELECT count(*) AS oversized_usage_rows
FROM agent_runtime.model_invocations
WHERE pg_catalog.octet_length(usage::text) > 8192;

SELECT count(*) AS oversized_error_rows
FROM agent_runtime.model_invocations
WHERE error IS NOT NULL
  AND pg_catalog.octet_length(error::text) > 32768;

SELECT workspace_id, agent_run_id, tool_name, arguments_hash, count(*)
FROM tool_runtime.tool_executions
GROUP BY workspace_id, agent_run_id, tool_name, arguments_hash
HAVING count(*) > 1;

ROLLBACK;
SQL
```

Both size counts must be zero and the duplicate query must return no rows. Any
other result is an evidence-integrity incident to investigate. Do not truncate
metadata, rewrite hashes, delete tool executions, or edit the migration merely
to make it pass.

Migration 0033 creates a unique index on the retained tool-execution table in
the migration transaction. On a large database, estimate build time and plan
for its write lock. Phase 8 is not a zero-downtime mixed-version migration.

## Apply and verify the rollout

With all older processes stopped:

```bash
pnpm db:migrate
pnpm db:audit
```

Then start only the Phase 8 artifact. It requires schema version 33 exactly:

```bash
KERNEL_PROCESS_MODE=all pnpm dev:kernel
```

For split processes, start the Phase 8 worker before resuming writes through
the Phase 8 API. Keep role-specific credentials isolated as described in the
[Phase 6 runbook](phase6-hardening.md).

Verify local readiness and the migration version:

```bash
DURBASH_DEV_TOKEN="$(pnpm --silent auth:token)"

curl --fail-with-body http://127.0.0.1:3000/health/ready
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://127.0.0.1:3000/api/v1/operations/status
```

Readiness must be `ready`, the runtime role must be safe, and operational
status must report migration version 33. At the Phase 8 boundary,
`NODE_ENV=production`, a non-loopback host, or `LLM_PROVIDER` other than `fake`
failed configuration. Phase 11 later permits a separately guarded OpenAI
provider only under the process, credential, egress, model, and evaluation
controls in the [Phase 11 runbook](phase11-controlled-openai-provider.md);
production and non-loopback boot remain rejected.

Run the implementation gates:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm test:integration
pnpm test:security
pnpm build
```

The Phase 8 integration case injects one normalized `UNAVAILABLE` failure and
then a success. It must produce two physical rows for logical invocation 1,
attempts 1 and 2, one `MODEL_PROVIDER_RETRY_SCHEDULED` event, and an AgentRun
provider-retry count of one.

## Inspect attempt evidence

The internal trace requires the existing trace permission and remains absent
from `/api/v1`. After submitting a local message and obtaining its AgentRun ID:

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "http://127.0.0.1:3000/internal/agent-runs/$AGENT_RUN_ID/trace"
```

Interpret each `modelInvocations` record as follows:

| Field                         | Meaning                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| `invocation_number`           | Monotonic physical adapter-attempt sequence across the AgentRun.         |
| `logical_invocation_number`   | Logical model step; retries and repairs retain the same value.           |
| `attempt_number`              | One-based physical attempt within that logical invocation.               |
| `status`                      | `SUCCEEDED`, `FAILED`, or `TIMED_OUT`.                                   |
| `output_type`                 | Normalized response class, `INVALID`, or `ERROR`.                        |
| `request_hash`                | SHA-256 of the normalized request; not the prompt or an anonymizer.      |
| `provider_invocation_id_hash` | SHA-256 of the bounded provider ID on responses; raw ID is not retained. |
| `usage`                       | Bounded normalized token counters, not a billing record.                 |
| `duration_ms`                 | Locally measured attempt duration.                                       |
| `error`                       | Null on success; otherwise only normalized `code` and `retryable`.       |

The associated AgentRun events use:

- `MODEL_PROVIDER_RETRY_SCHEDULED` when a transient provider retry is
  committed;
- `MODEL_OUTPUT_REPAIR_SCHEDULED` when a response-contract repair is
  committed; and
- `MODEL_ATTEMPT_FAILED` when no subsequent attempt is scheduled.

The durable AgentRun counters are administrative evidence and are not added to
the product response. An authorized owner inspection can compare counters and
rows without selecting customer content:

```sql
SELECT provider_retry_count, invalid_output_repair_count
FROM agent_runtime.agent_runs
WHERE workspace_id = :'workspace_id'::uuid
  AND agent_run_id = :'agent_run_id'::uuid;

SELECT invocation_number,
       logical_invocation_number,
       attempt_number,
       provider,
       model_name,
       status,
       output_type,
       duration_ms,
       error
FROM agent_runtime.model_invocations
WHERE workspace_id = :'workspace_id'::uuid
  AND agent_run_id = :'agent_run_id'::uuid
ORDER BY invocation_number;
```

Do not add raw request, response, context, provider body, exception, or
provider invocation ID to this query, the trace projection, logs, events, or
support tickets.

## Triage failures

### Timeouts or unavailable attempts

Confirm whether the terminal AgentRun failure is `LLM_PROVIDER_TIMEOUT`,
`LLM_PROVIDER_UNAVAILABLE`, or `AGENT_MODEL_INVOCATION_DEADLINE`. Inspect the
physical attempt sequence, measured durations, retry scheduling event, job
lease, and admitted run duration. A deadline failure before adapter dispatch
means too little run or lease time remained for another safe attempt.

The default fake adapter has no network dependency. A rate-limit,
unavailability, or persistent timeout outside an injected test indicates a
kernel defect or an unauthorized adapter change; stop the affected worker and
preserve attempt/events evidence.

Do not lengthen the provider timeout beyond the job lease, reduce the lease
safety margin below its schema bound, or add an unrecorded retry around the
worker.

### Invalid-output repairs

Inspect the failed attempt's normalized `INVALID_RESPONSE` metadata and the
subsequent attempt number. Do not persist or log the rejected raw output. The
fixed repair instruction and the original validated request remain subject to
the same byte, tool, usage, and deadline bounds.

The local scripted adapter should not produce an invalid output in normal
operation. A non-test repair is therefore a code/configuration defect. If the
one admitted repair is exhausted, the run fails with
`AGENT_INVALID_MODEL_OUTPUT`; do not manually mark it successful.

### Repeated equivalent tool call

`REPEATED_EQUIVALENT_TOOL_CALL` means the model supplied the same exact tool
name and canonical argument hash under a different call ID within one
AgentRun. Preserve the model-invocation and Tool Runtime evidence. Do not
delete the earlier execution or bypass the unique index. Reusing a call ID that
already appears in request tool results is rejected by the validating gateway
as a repairable invalid model response, so normal AgentRun execution never
reaches Tool Runtime's exact-ID replay branch. A changed call ID does not create
new authority. Tool Runtime still replays same-ID/same-semantics input as a
storage-level idempotency defense when another trusted or recovery path invokes
the executor directly; the executor itself does not reject that exact replay.

### AgentRun limits and invocation deadlines

For any `MAX_MODEL_CALLS_REACHED`, `MAX_TOOL_CALLS_REACHED`,
`MAX_TOTAL_STEPS_REACHED`, or `MAX_RUN_DURATION_REACHED` event, expect terminal
AgentRun status `LIMIT_REACHED`, cleared run-lease fields, a
`RUN_LIMIT_REACHED` event, and matching audit/outbox evidence under the same
reason code. A missing or mismatched evidence set is a fencing incident; do not
convert the run to success manually.

When an otherwise valid provider response crosses the duration boundary, also
expect its final physical attempt to be `SUCCEEDED`. The response output is
diagnostic only: there must be no new tool execution, outbound final/refusal
message, or human handoff caused by it.

`AGENT_MODEL_INVOCATION_DEADLINE` means the remaining run or job window after
the safety margin could not fit the 100 ms minimum model attempt.
`AGENT_TOOL_INVOCATION_DEADLINE` specifically means the remaining job-lease
window could not fit the 100 ms minimum tool attempt while the run window was
still safe. A short remaining run window at the tool boundary takes precedence
and uses `LIMIT_REACHED` with
`MAX_RUN_DURATION_REACHED` instead. Inspect the job lease, run timing, and the
tool execution-policy timeout; do not increase a timeout past either fenced
deadline.

### Escalation

A valid `ESCALATION` reason matches `[A-Z][A-Z0-9_]{0,127}`. In one tenant
transaction the worker inserts the successful attempt, terminalizes the
AgentRun, preserves the reason code in run-event, audit, and outbox evidence,
and changes the still-current AI/HYBRID AUTOPILOT conversation to
`ownership=HUMAN`, `automation_mode=OFF`, and `status=WAITING_INTERNAL`. No
outbound model response or post-turn job is created. If the conversation
version, ownership, or automation fence fails, that transaction rolls back and
the run fails closed; do not force the escalation row successful.

### Authentication, script, or internal provider failure

These failures are not provider-retried. An `AUTHENTICATION` code would be an
invalid state for the credential-free fake adapter. `SCRIPT_EXHAUSTED` or
`SCRIPT_MISMATCH` indicates a deterministic composition defect.
`LLM_PROVIDER_INTERNAL` is the safe classification for an unknown exception;
`AGENT_INVALID_MODEL_REQUEST` identifies a rejected kernel-built request.
Inspect code and normalized evidence; never expose the original exception as a
response or store it as attempt metadata.

## Drain, rollback, and recovery

Use `SIGTERM` and wait for the configured worker drain before maintenance. Do
not apply migration 0033 while an old worker can still own or complete an
`agent-turns` job.

Drain stops new claims and propagates cancellation to the current job handler,
gateway, adapter signal, and retry wait. An in-flight provider attempt is
normalized and durably recorded as `TIMEOUT`, no provider retry is started,
and the AgentRun terminates with `AGENT_WORKER_DRAINED`. If cancellation occurs
during backoff, the earlier retry-scheduled event/counter can remain, but no
next physical attempt exists. This fail-closed terminal state is intentional;
the worker does not resume a partially observed model/tool sequence after
restart.

After migration 0033, do not start a Phase 7-or-earlier artifact and do not
reverse the schema manually. If Phase 8 behavior must be disabled:

1. drain and stop Phase 8 workers;
2. leave queued work durable and stop admitting new AgentRuns if necessary;
3. preserve model-attempt rows, AgentRun events, tool executions, audit, and
   outbox evidence;
4. fix forward with an artifact compatible with schema 33; and
5. use a reviewed full database restore only if the incident response requires
   reverting the migration and accepts loss of all later writes.

An interrupted nonterminal AgentRun continues to use the existing fail-closed
reconciliation path; it is not resumed from an unproven model or tool step.

## Production blockers

Phase 8 closes none of the following production gates:

- selection, contract testing, and operation of a live model provider;
- data-classification, egress, residency, retention, and deletion policy;
- provider/workload credentials and rotation;
- network allowlisting, transport cancellation, circuit breaking, distributed
  concurrency/rate limits, and cost quotas;
- exact model/version lifecycle and rollback;
- live-provider latency, usage, cost, safety, quality, and stochastic
  evaluation evidence;
- centralized telemetry, alerts, SLOs, incident response, backup/restore, and
  retention evidence; and
- trusted TLS ingress, public exposure, external delivery, and reconciliation.

The adapter factory used by tests is not a substitute for any of these gates.
