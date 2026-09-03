# ADR 0010: Reliable internal agent actions

- Status: Accepted
- Date: 2026-09-01
- Owners: Kernel, Tool Runtime, CRM
- Supersedes: none
- Extends: ADR 0003, ADR 0006, ADR 0007

## Context

Kernel Phase 4 must make agent actions reliable without widening the MVP into
external integrations or a general automation platform. The Phase 1-3 worker
already exposes a closed deterministic tool surface, but its production path
performed tool dispatch and persistence separately from the reusable Tool
Runtime. That split made retry, timeout, idempotency, and trace behavior easy to
diverge.

The first Phase 4 acceptance action is creation of an internal CRM task. It is
useful business state, is classified as a low-risk internal write, and gives us
a concrete way to prove that a retried model call cannot create a duplicate.

## Decision

### Versioned surface

Tool registry version 2 contains the registry-version-1 tools plus
`crm.create_task@1`. Agent configuration version 6 admits registry version 2.
Older published configurations and registry-version-1 AgentRuns remain valid;
the worker selects behavior from the immutable version admitted on the run.

Tool names include their major contract version. Definitions are closed at
process composition and declare:

- closed input and output JSON schemas;
- risk and side-effect class;
- permissions, capabilities, and allowed environments;
- idempotency and replay policy;
- timeout, result-size, and retry policy; and
- targeted context invalidations.

Model arguments never include workspace, principal, agent, AgentRun,
conversation, contact, message, or tool-execution identity. Those values are
bound from the trusted execution scope.

### Canonical execution path

Production and tests use `ToolExecutor`. A production execution follows this
order:

1. Resolve the exact registered name and version.
2. Recheck the admitted registry allowlist, environment, permissions, and
   capabilities.
3. Bind all tenant and actor identity from trusted scope.
4. Validate the closed input schema and reject recursively supplied identity.
5. Reauthorize risk and current domain state.
6. Reserve the durable tool-call identity.
7. Execute the owning domain application service.
8. Validate and size-bound the authoritative output.
9. Atomically commit the internal mutation, CRM change evidence, audit/outbox
   evidence, and terminal tool record in the worker transaction.
10. Return a structured outcome to the Agent Runtime and refresh only declared
    context sources.

There is no second hard-coded dispatcher for production handlers.

### `crm.create_task@1` contract

The model may supply only:

- `title`: a trimmed, non-empty task title of at most 200 characters;
- `expectedContactVersion`: the authoritative CRM contact version.

The kernel binds contact, workspace, creator, agent, AgentRun, and tool
execution. Phase 4 creates unassigned tasks only. Assignment, recurrence,
notification, reminders, and actual scheduling are not part of this contract.

The authoritative result contains the task identifier, contact identifier,
title, status, a null due timestamp, task version, and whether the domain
operation replayed. The assistant may claim creation only from a successful
authoritative result.

The deterministic MVP planner proposes this tool only for an explicit
follow-up-task request or the closed `Create a task: <title>` form. It does not
infer tasks from general intent. Due dates remain outside the version-1 tool
contract even though the CRM table can represent one for a later version.

### Authorization and risk

Only `READ` and `LOW_RISK_WRITE` definitions execute. The create-task action
requires both `tool:execute` and `crm:write`, an admitted tool name, an allowed
environment, an active same-workspace contact, and a matching optimistic
contact version.

Medium-risk and high-risk definitions resolve to confirmation or human
approval outcomes; destructive or otherwise unsupported definitions are
denied. Phase 4 does not execute an approval outcome and makes no side effect
for denied, invalid, conflict, or approval-required decisions.

### Durable identity and concurrency

The execution identity is the exact tuple:

`workspace + AgentRun + tool-call ID + exact tool name/version`.

The arguments hash is computed over the exact tool name and canonical JSON
arguments. A transactionally reserved row has one of these outcomes:

- a new reservation may execute once;
- an exact terminal duplicate returns the stored authoritative result;
- reuse with different arguments is a conflict;
- a concurrent nonterminal duplicate is reported as in progress; and
- an uncertain write is reconciliation-required and is never repeated
  automatically.

CRM also stores the same bounded idempotency identity. This is defense in depth,
not an alternate execution path. Domain optimistic concurrency remains
authoritative.

### Retry and timeout policy

Retries are declared per tool and bounded. Only side-effect-free tools may
retry a handler failure that is explicitly `NOT_EXECUTED`, retryable, and whose
bounded error code is allowlisted. Internal and external writes are attempted
once. A timeout or thrown exception during a write is treated as ambiguous and
requires reconciliation. Retry attempts and timing are durable trace records.

### Trace and disclosure

The durable trace records the admitted registry and policy versions, exact tool
identity, redacted argument summary and arguments hash, validation and
authorization decision, risk and side-effect class, reservation/replay state,
attempt count and timing, terminal error code, output hash, invalidations, and
authoritative domain references.

Trace APIs remain permission checked and tenant scoped. Raw task titles,
message content, CRM values, secrets, provider credentials, stack traces, and
hidden model reasoning are not emitted in generic tool trace fields.

## Consequences

- A low-risk agent action is now provably at-most-once per durable call
  identity and can be safely replayed.
- The worker, unit tests, and future internal handlers share one policy and
  execution implementation.
- Domain services remain responsible for business invariants and tenant-scoped
  persistence.
- Failed and held proposals remain observable without becoming side effects.
- Internal writes deliberately use one database transaction. Network-capable
  actions will require a later outbox/adapter and reconciliation design.

## Deferred

- email, SMS, WhatsApp, payment, ticketing, calendar, and other external
  provider calls;
- actual appointment scheduling or rescheduling;
- executable medium/high-risk tools and approval workflow/UI;
- user-defined tools, plugins, marketplaces, parallel tool execution, and
  distributed idempotency;
- recurring tasks, reminders, task notifications, and task assignment;
- long-running tool jobs, production provider retries, and automated
  reconciliation; and
- nondeterministic model selection or a production LLM provider.
