# Phase 4 reliable agent-actions runbook

## Status, purpose, and boundary

This runbook is the operational contract for the executable local Phase 4 MVP.
The policy accepted in
[ADR 0010](../adrs/0010-reliable-internal-agent-actions.md) is implemented by
migration `0031_agent_actions.sql`, tool-registry version 2, published agent
configuration version 6, and the shared `ToolExecutor` runtime. It remains an
internal, deterministic, fake-provider MVP and is not approved for production
deployment.

Phase 4 makes one bounded internal action reliable:
`crm.create_task@1` creates an unassigned CRM follow-up task for the active
contact. The phase also makes registry admission, authorization, schema
validation, durable call identity, timeouts, retry policy, result validation,
and trace evidence part of one canonical execution path.

Phase 4 does not add external providers, actual appointment scheduling,
reminders, task assignment, a human approval workflow, medium/high-risk
execution, arbitrary model-selected tools, or a production LLM. A successful
task result means only that the internal CRM task was committed. It is not
evidence that a message was sent, an appointment was scheduled, or a person was
notified.

## Immutable version selection and rollback

Every AgentRun executes the immutable versions captured when the run was
admitted. The worker must not replace those versions with whichever versions
are active when the job is claimed.

| Agent configuration snapshot                   | Registry behavior                                                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Published version 5                            | Executes registry version 1. The two earlier tools remain available and `crm.create_task@1` is not visible. |
| Published version 6                            | Executes registry version 2. Registry v2 contains all registry-v1 definitions plus `crm.create_task@1`.     |
| Missing or unsupported registry/policy version | Fail closed during worker re-attestation. Do not silently upgrade or downgrade.                             |
| Active pointer changes after admission         | Do not affect the admitted run.                                                                             |

Registry and configuration publications are immutable. Roll forward by
publishing/selecting version 6; roll back by moving the active agent pointer to
published configuration version 5. Never edit a published JSON snapshot,
rewrite migration `0031_agent_actions.sql`, or delete task/tool evidence as a
rollback mechanism. Runs already admitted under version 6 continue under their
captured snapshot.

## Canonical execution path

Production workers, package tests, integration tests, and evaluations must use
the same `ToolExecutor` policy path:

1. Resolve the exact namespaced tool name and major contract version.
2. Intersect registry membership with the run's immutable allowlist, current
   environment, workspace capabilities, and actor permissions.
3. Bind workspace, principal, agent, AgentRun, conversation, contact, and
   execution identity from trusted server scope.
4. Reject recursively supplied identity fields and validate the model's JSON
   against the closed input schema without coercion or default insertion.
5. Reauthorize risk, permissions, active contact, and live domain preconditions.
6. Reserve the durable tool-call identity and classify it as acquired, replay,
   conflict, or already in progress.
7. Invoke the CRM application command through the registered handler. There is
   no production switch statement or second direct-SQL tool dispatcher.
8. Validate the authoritative output schema and enforce the declared byte
   limit.
9. Atomically commit the internal task, CRM change evidence, audit/outbox
   evidence, and terminal tool-execution record in the fenced worker
   transaction.
10. Return a structured outcome to the Agent Runtime and refresh only the
    context sources declared by the tool definition.

Any alternate handler path that can mutate `crm.tasks` without the CRM command,
current tenant transaction, and `ToolExecutor` policy is release-blocking.

## `crm.create_task@1` executable contract

The executable Phase 4 planner admits only explicit task requests. Its closed
forms are:

- `Create a follow-up task.` produces the title `Follow up with customer`.
- `Create a task: <title>` uses the trimmed title after the colon when it is
  between 1 and 200 characters.

General intent, reminders, suggestions, and inferred future work do not propose
the tool. The current planner does not infer a due time or assignment.

| Boundary             | Phase 4 rule                                                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model arguments      | `title` and the expected contact version from authorized CRM context only. The schema is closed, and the server rechecks that version against authoritative state.     |
| Trusted scope        | Workspace, contact, principal/creator, agent, AgentRun, model call, and tool execution are server-bound and cannot be overridden by arguments.                         |
| Authorization        | Requires admitted `crm.create_task@1`, `tool:execute`, `crm:write`, an allowed environment, an active same-workspace contact, and an exact live contact-version match. |
| Mutation             | Creates one unassigned task with status `OPEN`, no due time, and version 1 through the CRM application boundary.                                                       |
| Authoritative result | `taskId`, `contactId`, `title`, `status`, `dueAt`, `version`, and `replayed`. In this MVP, `status` is `OPEN` and `dueAt` is `null`.                                   |
| Declared effect      | `LOW_RISK_WRITE` with `INTERNAL_WRITE`; automatic handler retries are disabled.                                                                                        |

Assignment, recurrence, reminders, notification, calendar booking, and task
completion are outside `@1`. A request for one of those behaviors must not be
silently reduced to a successful create-task claim. The assistant may say that
a task was created only after a `SUCCEEDED` authoritative tool outcome. It must
state the narrower outcome when the rest of the user's request was not
performed.

## Authorization, risk, and structured outcomes

Only `READ` and `LOW_RISK_WRITE` definitions execute in Phase 4. Medium-risk
definitions return user-confirmation or human-approval outcomes, high-risk
definitions return human-approval outcomes, and destructive or unsupported
definitions are denied. No Phase 4 component executes an approval outcome.

The Agent Runtime consumes the following structured outcomes; it must not
convert a held or failed call into fabricated success:

| Outcome                      | Meaning and required runtime behavior                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `SUCCEEDED`                  | Use only the authoritative result. `replayed: true` is still success but did not perform a second mutation.                 |
| `INVALID_ARGUMENTS`          | No handler and no side effect. Give the bounded validation failure back to the model only within the admitted repair limit. |
| `DENIED`                     | No handler and no side effect. Report the supported limitation without revealing hidden policy or permissions.              |
| `APPROVAL_REQUIRED`          | No handler and no side effect. Phase 4 has no approval continuation, so state that the action was not performed.            |
| `IN_PROGRESS`                | A matching durable call is already nonterminal. Do not launch a competing execution or invent a fresh call ID.              |
| `CONFLICT`                   | The exact named call identity was reused with different arguments. Treat this as a caller/runtime defect; do not execute.   |
| `FAILED` with `NOT_EXECUTED` | The handler proves that no side effect began. Only a declared, allowlisted, side-effect-free retry policy may retry.        |
| `FAILED` with `FAILED`       | The terminal attempt failed. Report failure; do not claim an action.                                                        |
| `FAILED` with `AMBIGUOUS`    | The write may have happened. Stop automatic execution and require reconciliation.                                           |

Repeated equivalent tool calls within one model response or agent loop are
bounded by the Agent Runtime's duplicate-call and maximum-tool-call guards.
Multiple write calls are not executed in parallel.

## Durable identity, idempotency, and concurrency

The durable execution identity is:

```text
workspace + AgentRun + model tool-call ID + exact tool name/version
```

The arguments hash covers the exact tool name plus canonical JSON arguments.
The database reservation and the CRM task's bounded idempotency reference use
the same call identity as defense in depth.

| Reservation state                            | Required behavior                                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Newly acquired                               | One worker may invoke the handler.                                                                       |
| Exact terminal replay                        | Return the stored authoritative result/failure and increment replay evidence; do not invoke the handler. |
| Same exact named identity, changed arguments | Return conflict; perform no mutation.                                                                    |
| Concurrent nonterminal duplicate             | Return in progress; perform no competing mutation.                                                       |
| Reconciliation required                      | Replay the held failure; never invoke the write again automatically.                                     |

The exact tool name/version is part of the durable identity, so a result from
one tool can never replay as another tool. Separately, the Agent Runtime rejects
reuse of one model call ID for a different tool before a second execution. The
unique reservation is necessary but not sufficient. The CRM command also
checks the active tenant-scoped contact and `expectedContactVersion`. This
optimistic domain check prevents a stale plan from creating a task after the
contact state it relied on changed. A concurrent winner creates one task; a
loser must observe replay, in-progress, conflict, or a version failure rather
than creating a second task.

## Retry, timeout, and result policy

Each resolved registry definition declares a positive timeout, maximum result
size, bounded attempt count, allowlisted stable retry codes, fixed retry delay,
and exact-input idempotency policy. Registry construction rejects unsafe or
unbounded policy values.

- A side-effect-free tool may retry only when its handler explicitly reports
  `NOT_EXECUTED`, marks the error retryable, and uses a code listed by that
  definition. The executor stops at the declared attempt count.
- `INTERNAL_WRITE` and `EXTERNAL_WRITE` definitions must declare one attempt,
  no retryable codes, and zero retry delay. `crm.create_task@1` is attempted
  once.
- The timeout abort signal asks a cooperative handler to stop; it is not proof
  that a write did not happen. A timeout, thrown exception, invalid write
  output, or lost completion fence is therefore ambiguous for a write.
- Every started attempt and its terminal timing/outcome is durable trace
  evidence. An execution-level retry is distinct from an AgentRun/job retry.
- Output must be JSON-compatible, match the closed output schema, and remain
  within the declared byte limit before it can become authoritative.

Do not increase retry counts to compensate for a write failure. Investigate
and reconcile the exact durable identity first.

## Trace verification

Trace access remains tenant scoped and requires `agent:trace`; CRM-specific
references also require the existing CRM read permission. Prefer the projected
HTTP trace over direct database access:

```bash
export DURBASH_API=http://localhost:3000
export DURBASH_AGENT_RUN_ID=<agent-run-id>
export DURBASH_DEV_TOKEN='<development-token>'

curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "$DURBASH_API/internal/agent-runs/$DURBASH_AGENT_RUN_ID/trace"
```

For a successful new create-task call, verify that the bounded projection can
establish all of the following without exposing the raw task title:

- configuration version 6 and `tool_registry_version: 2` were admitted;
- the exact tool identity is `crm.create_task@1`;
- authorization succeeded under the expected `authorization_policy_version`,
  risk is `LOW_RISK_WRITE`, and `side_effect_class` is `INTERNAL_WRITE`;
- the argument hash is present while server-derived identity and raw content
  are absent;
- reservation state, `attempt_count: 1`, `replay_count: 0`, and a terminal
  success with no `terminal_reason_code` are present;
- `result_hash` and bounded task/contact references are present; and
- only declared context invalidations are recorded.

Repeat the exact durable call through an automated replay test and verify the
same task/tool-execution references, no second task, no second handler attempt,
an increased replay count, and an execution outcome with `replayed: true` that
contains the stored authoritative result. Reuse the exact named call identity
with changed arguments and verify conflict plus zero mutation.

Denied, invalid, approval-required, timeout, retry, and reconciliation tests
must expose bounded decision/status codes and attempt counts. The generic tool
trace must not contain raw task titles, customer messages, CRM field values,
prompts, provider payloads, secrets, stack traces, or hidden reasoning. Reading
the trace with the other seeded workspace must return `404` without disclosing
the foreign identifier.

## Local exercise

Start from a clean migrated and seeded local database:

```bash
corepack enable
corepack prepare pnpm@11.23.0 --activate
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
pnpm auth:token
pnpm dev
```

Paste the token into the internal harness, select the seeded contact and local
conversation, and send one of the exact supported forms:

```text
Create a follow-up task.
```

or:

```text
Create a task: Call the customer about WT-102
```

Wait for the AgentRun and its post-turn job to reach terminal states. The final
answer should report one internal task with status `OPEN`; it must not claim a
due date, assignment, notification, or booking. Open the run trace and apply
the checks above.

The focused and full verification commands are:

```bash
pnpm --filter @durbash/tools test:unit
pnpm --filter @durbash/agent-runtime test:unit
pnpm test:integration
pnpm test:security
pnpm db:audit
pnpm eval:smoke

pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm --filter @durbash/harness test:e2e
pnpm build
pnpm audit --prod --audit-level high
```

The Phase 4 evaluation must include at least one exact-retry create-task
scenario proving one task, one execution, and one authoritative result. It must
also prove changed-input conflict, denial/approval with zero side effects,
bounded read retry, write ambiguity without retry, output validation/size
bounds, tenant isolation, and content-safe trace projection.

## Failure and reconciliation operations

Never “fix” an uncertain write by inventing a new model call ID, editing the
tool row to success, deleting the task, or resending the user request. Preserve
the execution, CRM, audit, and outbox evidence.

| Symptom                                         | Operator action                                                                                                                                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool is denied or approval is required          | Confirm registry/config/risk policy and current permissions. No Phase 4 approval can be resumed. Start a later user-authorized run only after the policy/config issue is intentionally changed.                                                               |
| Invalid arguments                               | Inspect bounded validation issues. Correct the caller/planner; do not add identity fields or relax the closed schema.                                                                                                                                         |
| Execution is in progress                        | Check the owning AgentRun/job and its current lease. Wait for the existing fenced work; do not start a competing write.                                                                                                                                       |
| Idempotency conflict                            | Compare exact tool name/version and argument hashes. Treat changed input under the same call ID as a defect. Preserve both the original evidence and the conflict trace.                                                                                      |
| Contact-version conflict                        | Reload authoritative CRM state and let a new, explicitly admitted user request produce a new run/call. Do not overwrite the expected version.                                                                                                                 |
| Read retry exhausted                            | Inspect attempt codes/timing and the declared allowlist. Fix the dependency; do not silently broaden retry policy.                                                                                                                                            |
| Write is reconciliation-required                | Stop all automatic retries. Correlate the exact execution ID with its tenant-scoped task, CRM-change, audit, and outbox references. Classify the operation as applied, not applied, or still unknown in an operator record. Never repeat while it is unknown. |
| Worker lease was lost                           | Verify that the old owner/version cannot complete and that its transaction rolled back. Allow only the currently fenced job owner to continue. Any mutation from a stale worker is release-blocking.                                                          |
| Output is invalid or too large                  | Treat a write result as ambiguous until domain evidence is reconciled. Fix the handler/contract; do not publish the unvalidated payload.                                                                                                                      |
| Trace includes raw task content or foreign data | Disable the affected trace projection, preserve audit evidence, and treat it as a security incident. Do not solve it by weakening trace permissions.                                                                                                          |

For the internal create-task action, reconciliation is read-only until a human
has established the facts. Search within the exact workspace for a task whose
source AgentRun/tool-execution reference matches the held call, then correlate
its CRM change and outbox/audit records. A matching committed task means the
action was applied and must not be repeated. Absence of one query result is not
by itself authorization to retry; first rule out an active transaction, stale
replica, wrong tenant scope, and missing visibility. Automated repair and
operator mutation of terminal tool state are intentionally deferred.

## Acceptance gates

Phase 4 is complete only when all of these gates pass through the real worker
and database path:

1. Migration `0031_agent_actions.sql` applies cleanly; every new tenant table
   has workspace-leading keys, composite foreign keys, forced RLS,
   least-privilege grants, and catalog-audit coverage.
2. Published configuration version 6 selects registry version 2 while version
   5 remains executable as rollback; old admitted runs retain old behavior.
3. Production tool actions enter through `ToolExecutor`; an architecture or
   code test proves no second production dispatcher can bypass it.
4. The create-task schema, trusted-scope rejection, live authorization,
   optimistic contact version, and CRM application invariants fail closed.
5. New, exact replay, changed-input, and concurrent calls produce respectively
   one mutation, stored replay, conflict, and one winner without duplicates.
6. Read retry is bounded and allowlisted; writes attempt once; timeout,
   exception, invalid output, and fence loss never trigger a blind write retry.
7. Task, CRM change, audit/outbox, and terminal tool evidence commit together
   or roll back together under the current worker fence.
8. Agent Runtime returns truthful structured outcomes and respects model,
   repair, tool-call, step, time, and duplicate-call limits.
9. Trace projections prove policy, reservation, attempts, replay, terminal
   state, result integrity, and domain references without raw sensitive
   content; permission and tenant-isolation tests pass.
10. Unit, integration, security, harness, build, dependency audit, and
    deterministic evaluation gates all pass with no external network action.

## Explicit deferrals and residual limits

- Email, SMS, WhatsApp, payment, ticketing, calendar, webhook, and every other
  external provider action are absent.
- Viewing availability remains read-only; no appointment is scheduled or
  rescheduled.
- Medium/high-risk tools can produce only held outcomes. There is no approval
  UI, approver identity, signed approval artifact, expiry, or continuation.
- Task due times, assignment, recurrence, reminders, notifications, completion,
  and deletion are not implemented by `crm.create_task@1`.
- There are no user-defined tools, plugins, marketplaces, parallel tools,
  distributed idempotency, long-running tool jobs, or automated reconciliation.
- The deterministic English planner does not understand arbitrary paraphrases
  and does not fall back to an LLM.
- The provider, channel, outbox publisher, database, and harness are local.
  Production identity, rate limits, egress policy, telemetry backend,
  backup/restore proof, and multi-region ordering are unproven.

Production boot remains intentionally disabled. Registry version 2 cannot
enable any deferred capability merely because a model asks for it.
