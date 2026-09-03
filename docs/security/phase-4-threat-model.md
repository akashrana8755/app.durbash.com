# Phase 4 reliable agent-actions threat model

## Scope and security goals

This threat model covers the local Phase 4 tool registry, `ToolExecutor`, Agent
Runtime tool loop, durable tool-call/attempt records, the
`crm.create_task@1` application command and persistence, projected AgentRun
trace, and their interaction with the existing tenant transaction, worker job
fence, audit, and outbox controls. It extends the
[Phase 1 threat model](phase-1-threat-model.md) and
[ADR 0010](../adrs/0010-reliable-internal-agent-actions.md).

The primary goals are:

- a model, prompt, user, or retrieved document cannot choose tenant or actor
  authority, expand the immutable tool surface, or bypass current policy;
- one durable low-risk write identity causes at most one internal CRM task;
- retries, timeouts, concurrency, lease loss, and crashes cannot silently
  repeat or falsely report a write;
- domain mutation, change evidence, audit/outbox evidence, and terminal tool
  evidence have one tenant-scoped transaction boundary; and
- operators can distinguish success, replay, rejection, conflict, in-progress,
  failure, and ambiguity without exposing customer content or hidden policy.

This is a local-MVP threat model, not a production authorization, privacy, or
external-provider review.

## Assets

- Workspace and principal identity, membership, roles, permissions, and
  capabilities.
- Immutable AgentRun configuration and admitted tool-registry/policy versions.
- CRM contacts, contact versions, tasks, CRM change history, and task source
  attribution.
- Durable tool identity, canonical input hash, reservation state, attempt
  timing, replay count, terminal code, output hash, and reconciliation status.
- AgentRun/job lease owner and version, conversation ordering, audit records,
  and outbox records.
- Customer-supplied task titles, messages, CRM values, prompts, provider
  payloads, and other content that must not enter generic trace fields.
- The integrity of the assistant's final claim about whether an action occurred.

## Trust boundaries and data flow

1. A verified credential proposes a workspace/principal pair; active database
   membership establishes the tenant actor.
2. User messages, retrieved Memory/Knowledge, prior summaries, and model output
   cross an untrusted-data boundary. They may propose arguments but cannot
   grant authority or change policy.
3. Agent admission captures immutable configuration, registry, context/state
   policy, limits, input sequence, and conversation version.
4. The worker reattests current actor/agent/membership state under a claimed
   job lease, constructs trusted tool scope, and calls the closed registry.
5. `ToolExecutor` crosses the policy boundary only after exact resolution,
   visibility, schema, reserved-key, authorization, and risk checks.
6. The registered create-task handler crosses the CRM boundary through the
   application command. PostgreSQL forced RLS, composite tenant keys, domain
   version checks, and the current worker fence constrain persistence.
7. A bounded result returns to the model only after output validation and
   terminal persistence. A separately permission-checked HTTP projection
   crosses the operator trace boundary.
8. No Phase 4 handler crosses an external network/provider boundary.

The model-facing argument object is never a trusted identity envelope. The
handler must not accept a workspace, principal, agent, contact, conversation,
run, message, or execution identifier from that object.

## Priority threats, controls, and release evidence

| Threat                                                                                          | Mitigation and required test evidence                                                                                                                                                                                                                                                                                                                                                                                                                   | Residual risk                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tenant or identity injection in top-level or nested arguments                                   | Recursively reject reserved server-derived keys; use a closed JSON schema without coercion; bind every identity from verified `ToolExecutionScope`; execute in an explicit tenant transaction; enforce workspace-leading composite keys/FKs plus forced RLS. Unit tests include nested/case-variant identity keys and throwing/non-JSON objects; integration/security tests reuse object UUIDs across two workspaces and prove no foreign read/write.   | Novel synonyms not on a denylist are safe only because the schema is closed. Any future open object schema invalidates this assumption.                                        |
| Prompt, tool, or retrieved-content injection expands capability                                 | Treat user, Memory, Knowledge, summary, and tool output as data; construct the registry in code; expose only the intersection of exact registry version, immutable allowlist, environment, current capability, and current permission; reject unknown names/versions and recursive identity. Tests place tool instructions in user/retrieved content and prove unavailable tools remain unavailable.                                                    | The deterministic fake provider greatly narrows the prompt surface; behavior with a live LLM is not established.                                                               |
| Broken access control after admission                                                           | Reattest active worker membership, agent state/ownership, `agent:execute`, exact published config, tool registry, `tool:execute`, `crm:write`, active same-workspace contact, and optimistic contact version immediately before execution. Denial calls no handler and causes no side effect. Tests revoke membership/permission and alter contact state between admission and execution.                                                               | A compromised service credential inside the trusted process remains high impact; production workload identity and credential rotation are deferred.                            |
| Duplicate retry creates two tasks                                                               | Use the exact unique identity `workspace + AgentRun + tool-call ID + exact tool name/version`; hash exact name plus canonical arguments; replay a matching terminal result; conflict changed input; mirror the bounded identity in CRM. Integration/evaluation tests retry the same call and assert one task, one execution, one initial attempt, and the same authoritative result.                                                                    | The guarantee is local to one PostgreSQL source of truth; distributed/multi-region idempotency is not implemented.                                                             |
| Two workers race the same write                                                                 | Reserve transactionally under the unique identity, report a nonterminal duplicate as `IN_PROGRESS`, serialize domain checks, and enforce the task idempotency constraint. A concurrent integration test must produce one winner and no duplicate task/change/outbox evidence.                                                                                                                                                                           | Lock starvation and pathological database failures remain operational risks; bounded worker/job limits prevent infinite retries but do not guarantee availability.             |
| A stale or reclaimed worker commits                                                             | Assert workspace, lease owner, monotonically increasing lease version, status, and unexpired lease inside the handler transaction and again at completion. Commit the task and terminal evidence together. Security/integration tests reclaim or expire the lease and prove the stale transaction cannot persist any task, change, audit, outbox, or terminal success.                                                                                  | PostgreSQL clock/transaction/locking correctness is trusted; multi-database fencing is absent.                                                                                 |
| Confused deputy uses a legitimate tool for another contact or actor                             | The model cannot pass contact/creator IDs; the run's trusted contact and authenticated principal are bound by the kernel; the command rechecks active same-tenant contact and permissions; audit attribution uses trusted scope. Tests attempt foreign-contact IDs, forged creator fields, cross-workspace reused UUIDs, and a run/contact mismatch.                                                                                                    | An already-authorized actor may request an undesirable but low-risk task. Product abuse/rate policy is not yet implemented.                                                    |
| Malicious task title becomes executable instruction                                             | Validate title as bounded text and store it as CRM data. Do not reinterpret it as policy, SQL, template code, approval, or a second tool request. Parameterize persistence and HTML-escape at presentation boundaries. Tests include markup, SQL-looking text, and tool-like instructions while proving no additional action.                                                                                                                           | Content moderation and customer-facing rendering policy are outside this phase; downstream UIs must continue contextual output escaping.                                       |
| Output injection or malformed handler result becomes authority                                  | Require JSON compatibility, a closed output schema, finite numeric values, and a declared byte cap before a result is authoritative. The assistant can claim creation only from `SUCCEEDED`. Unit tests cover non-JSON, extra fields, wrong types, oversized output, and handler exceptions.                                                                                                                                                            | A semantically wrong but schema-valid domain result requires domain/application tests; schema validation alone cannot prove business truth.                                    |
| Tool/trace output leaks customer content, secrets, or another domain                            | Project fixed safe fields; hash arguments/results; expose bounded domain references; redact task titles, messages, CRM values, prompts, provider payloads, secrets, stack traces, and hidden reasoning; require `agent:trace` plus domain read permission and forced RLS. Tests snapshot trace keys/content, remove CRM permission, and request the trace with the other workspace token.                                                               | Hashes of low-entropy values are not anonymous. Access control, retention, and audit remain necessary.                                                                         |
| Timeout or exception causes an ambiguous write to be repeated                                   | All writes declare one attempt and no retry codes. Treat timeout, thrown exception after invocation, invalid write output, and completion-fence loss as `AMBIGUOUS`/reconciliation-required; exact replay returns that hold and never invokes the handler. Fault-injection tests interrupt each boundary and assert no automatic second attempt.                                                                                                        | Without an automated reconciler, a legitimate task may remain operationally uncertain until an operator correlates domain evidence.                                            |
| Retry policy amplifies load or repeats a side effect                                            | Registry construction caps timeout/result/attempt/backoff values, rejects write retry declarations, and allows read retry only for an explicitly `NOT_EXECUTED`, retryable, allowlisted stable error code. Tests prove max-attempt exhaustion, non-allowlisted failure, `FAILED`/`AMBIGUOUS`, and writes never retry.                                                                                                                                   | A retryable read dependency can still be stressed within its small bound; global rate limiting and circuit breakers are deferred.                                              |
| A model call ID is reused for another tool or input                                             | Include exact tool name/version in the durable identity and canonical hash so one tool's result cannot replay as another's. The Agent Runtime rejects reuse of one call ID for another tool; `ToolExecutor` conflicts when an exact named identity has changed arguments. Do not “repair” either case by generating a replacement ID inside the runtime. Tests cover different name/version and nested argument changes at their respective boundaries. | A malicious model can consume its bounded call budget with rejected calls; Agent Runtime call/step/time limits contain the run.                                                |
| Approval is bypassed by relabeling risk or calling the handler directly                         | Definitions are immutable, risk/side-effect combinations are registry-validated, and production handlers are reachable only through `ToolExecutor`. Medium/high-risk returns held outcomes; destructive is denied; Phase 4 contains no approval continuation. Architecture tests forbid a second dispatcher and unit tests assert zero handler calls for held/denied decisions.                                                                         | No real approval artifact, approver separation, expiry, or replay protection exists. Therefore approval-required tools must remain non-executable.                             |
| External network action hides behind an internal tool                                           | Registry v2 admits only the known internal/read definitions; `crm.create_task@1` is `INTERNAL_WRITE`; no provider credentials/client or network adapter is available to the handler. Tests use fake/local dependencies and assert no external requests in integration/evaluation runs.                                                                                                                                                                  | Process-level egress controls are not proved. A future provider adapter requires a new threat model, outbox/delivery identity, credential handling, and reconciliation design. |
| Partial commit reports success without task/evidence, or creates task without terminal evidence | Use one fenced tenant transaction for task, CRM change, audit/outbox, and terminal execution. Inject failures before/after each persistence step and prove full rollback or one complete committed set.                                                                                                                                                                                                                                                 | PostgreSQL durability, backups, and disaster recovery are not validated by local transaction tests.                                                                            |
| Resource exhaustion from tool loops or oversized content                                        | Bound title/input bytes, schema depth through the closed contract, result bytes, model calls, tool calls, repair attempts, agent steps, wall time, handler time, job attempts, trace rows, and response projection size. Tests hit each limit and expect a safe terminal state.                                                                                                                                                                         | Workspace/user rate limiting, quotas, and adversarial distributed traffic controls are deferred.                                                                               |
| Final assistant response invents success, assignment, due time, notification, or scheduling     | Feed structured outcomes to the Agent Runtime and construct claims only from authoritative successful fields. A create-task result is `OPEN`, unassigned, and has `dueAt: null`; viewing remains read-only. Evaluation assertions reject unsupported action claims.                                                                                                                                                                                     | Natural-language evaluation is deterministic and narrow; a live model/judge safety case is not established.                                                                    |

## Security invariants

- Registry version 2 is closed and immutable; a prompt cannot register, rename,
  reclassify, or directly invoke a handler.
- Every execution, attempt, task, CRM change, audit event, and outbox event is
  bound to one workspace; cross-tenant identifiers never grant visibility.
- Model arguments contain no server-derived identity at any nesting depth.
- Authorization is current at execution time; admission alone is not enough.
- Only reads and low-risk internal writes execute. Approval-required and denied
  outcomes cause zero handler calls and zero side effects.
- One durable create-task identity creates at most one CRM task. Exact replay
  does not create a new attempt or domain mutation.
- A changed-input replay, concurrent nonterminal call, contact-version
  conflict, invalid input, and unavailable tool cause no mutation.
- An internal write is never automatically attempted more than once. Ambiguity
  remains held until reconciled.
- No stale worker commits after lease loss, and no partial transaction leaves a
  task without its required evidence or vice versa.
- No assistant success claim exists without a validated, persisted,
  authoritative `SUCCEEDED` outcome.
- Generic traces contain hashes, bounded codes, timing, and references—not raw
  task/customer content, provider payloads, secrets, or hidden reasoning.
- No Phase 4 path performs an external network side effect.

## Required validation evidence

Release evidence must include:

- registry/unit tests for closed schemas, recursive trusted-key rejection,
  unsafe risk/side-effect/retry definitions, timeout, allowlisted read retry,
  result schema/size, exception mapping, and zero calls on denied/held policy;
- Agent Runtime tests for structured outcome handling, duplicate model-call
  IDs, repair/tool/step/time limits, truthful failure/approval responses, and
  no parallel write execution;
- CRM tests for title normalization/bounds, active same-tenant contact,
  optimistic version, application-boundary mutation, domain replay, and
  malicious-text inertness;
- database catalog/security tests for migration 0031 objects, exact grants,
  forced RLS, composite tenant keys/FKs, unique execution/task identities, and
  append-only trace evidence;
- worker/HTTP integration tests for new execution, exact replay,
  changed-input conflict, concurrent calls, permission/config drift, stale job
  fence, transactional rollback, ambiguous write hold, trace projection, and
  cross-tenant hiding; and
- deterministic evaluation of `crm.create_task@1` proving one task after retry,
  the authoritative result, no unsupported claims, and no external action.

These are release gates, not a formal proof. Any cross-tenant access, forged
identity, unauthorized handler call, duplicate task, blind write retry, stale
worker mutation, partial evidence set, false success claim, approval bypass, or
raw sensitive trace content is release-blocking.

## Incident and reconciliation posture

On an ambiguous write, suspend retries for the exact durable identity. Preserve
the AgentRun, execution/attempt, job lease, task, CRM change, audit, and outbox
records. Under the exact tenant scope, correlate the source AgentRun and tool
execution with any committed task and its evidence:

- a matching committed task/evidence set means the action was applied and must
  not be repeated;
- a still-live owning transaction or lease means wait for the fenced owner;
- an incomplete evidence set is an integrity incident, not permission to
  synthesize missing records; and
- no visible task after ruling out scope, replica, and in-flight work may be
  classified only by an authorized operator process. Automated repair remains
  deferred.

If a trace leaks content or tenant data, disable the affected projection,
preserve access/audit logs, rotate any exposed credential, and treat it as a
security incident. Do not delete evidence or relax tenant/trace permissions.

## Explicit MVP limitations and residual risk

- The create-task planner is a tiny deterministic English grammar. It neither
  understands arbitrary paraphrases nor uses an LLM fallback.
- No production IdP, workload identity, secret rotation, ingress/egress policy,
  rate limiting, abuse prevention, telemetry backend, retention/deletion
  workflow, backup/restore proof, or multi-region database is present.
- No approval workflow is implemented. Approval-required outcomes cannot be
  executed, resumed, or treated as approval.
- No external provider action, actual scheduling, task assignment, due-time
  parsing, recurrence, reminder, notification, or task lifecycle management is
  implemented.
- Reconciliation is evidence-preserving and manual. There is no automated
  reconciler or customer-facing correction workflow.
- Local fake-provider and deterministic evaluation evidence does not establish
  live-model prompt robustness or third-party provider delivery semantics.

Production boot remains intentionally disabled. A future change that adds
external I/O, executable approval, open/user-defined tools, or distributed
execution requires a new ADR, threat model, migration/evidence design, and
release gates before it can run.
