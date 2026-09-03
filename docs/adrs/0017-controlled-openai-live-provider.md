# ADR 0017: Controlled OpenAI live-provider slice

- Status: Accepted
- Date: 2026-09-03
- Owners: Agent Runtime, Platform, Security, Reliability, Evaluation
- Extends: ADR 0006, ADR 0007, ADR 0011, ADR 0014

## Context

Phase 8 established a provider-neutral validation, deadline, durable-attempt,
retry, and repair boundary, but its runtime composition accepted only the
deterministic fake provider. That is the safe default and remains essential for
offline tests and reproducible release evaluation. It does not, however,
exercise a real provider transport, real token usage, provider tool-call
encoding, regional endpoint selection, credential isolation, or stochastic
model behavior.

A first live-provider slice creates new risks. Model input can contain customer
messages and retrieved evidence; an invocation therefore causes deliberate
network and data egress and may create provider cost. Provider credentials must
not reach the HTTP process. A deployment can also disagree with the active,
immutable Agent configuration, causing a run to be admitted with a provider or
model that the worker cannot execute. Finally, local concurrency, request, and
token controls can constrain one process but cannot enforce a fleet-wide quota.

Phase 11 adds one controlled OpenAI Responses API adapter without enabling
production or changing the default provider. It is an explicitly operated
local-MVP path, not a general provider-plugin system.

## Decision

### Preserve the deterministic default

`LLM_PROVIDER=fake` and `LLM_MODEL=scripted-phase1` remain the default runtime
composition, the seeded Agent configuration, and the deterministic CI/evaluation
path. Starting the normal combined local process therefore performs no external
model request and incurs no provider cost.

The OpenAI path requires all of the following:

- `LLM_PROVIDER=openai`;
- one exact, pinned non-reasoning model snapshot from
  `gpt-4.1-2025-04-14` or `gpt-4.1-mini-2025-04-14`;
- `ALLOW_LIVE_LLM=true`;
- `OPENAI_DATA_EGRESS_ACKNOWLEDGED=true`;
- explicit project, region, and retention declarations; and
- separate `api` and `worker` process modes.

Aliases and unpinned model names are rejected. Reasoning models are excluded
from this first stateless replay contract because their multi-step continuation
requirements have not been implemented and evidenced. Deprecated snapshots are
also excluded; the allowlist must be re-reviewed against OpenAI's current
[deprecations](https://developers.openai.com/api/docs/deprecations) before it is
changed.

### Isolate transport authority in the worker

The API and worker must run as separate operating-system processes when the live
provider is selected. Combined `KERNEL_PROCESS_MODE=all` fails configuration.
Both processes receive the non-secret provider/model/project/region/retention
declarations needed to agree on admission policy, but only the worker receives
`OPENAI_API_KEY`. API and fake-mode loading remove `OPENAI_API_KEY`,
`OPENAI_ADMIN_KEY`, `OPENAI_WEBHOOK_SECRET`, and `OPENAI_CUSTOM_HEADERS` from
the process before validation and do not retain them in returned configuration.
The live provider rejects non-empty ambient admin keys, webhook secrets, or
custom headers and also passes explicit null SDK options for the first two.
Region, organization, and project SDK options are explicit, so ambient SDK
defaults cannot redirect or re-scope the controlled request. Existing
role-specific database, JWT, and cursor-secret scrubbing remains in force.

The OpenAI project is explicit and sent with requests so provider-side usage can
be attributed to the intended project. The application cannot determine the
API key's administrative scope; operators must issue a least-privilege key for
that dedicated project. The region declaration selects exactly one supported
Responses endpoint. Neither field grants tenant authority:
workspace scope, membership, retrieval, and Tool Runtime authorization remain
inside the existing Durbash boundaries.

### Require deployment and immutable Agent configuration to agree

Message admission loads the active, published Agent configuration and compares
its `model_provider` and `model_name` with the API process configuration before
creating a message, AgentRun, or durable job. A mismatch fails closed with the
safe `AGENT_MODEL_CONFIG_UNAVAILABLE` classification.

Provider changes are explicit, optimistic administrative publications.
Execution authority is the explicit mutation opt-in plus the local
`durbash_migrator` credential. `--actor-id` is validated only as an active
`OWNER`/`OPERATOR` approval reference; it is not authenticated executor
identity. A new snapshot therefore leaves `created_by_principal_id` null. Its
audit event uses `actor_type=SYSTEM`, a null `actor_principal_id`, and metadata
naming `phase11-operator-command` as source and `durbash_migrator` as executor.
The commands advance the active pointer only when the expected current version
matches and never edit an existing configuration or seed file. AgentRun
admission continues to snapshot provider/model identity, and the worker
re-attests that immutable snapshot before invocation. The publication boundary
also snapshots all caller-owned mutation fields before validation and before its
first asynchronous operation, so later caller mutation cannot change the tuple
written to the immutable version or audit event.

### Make one bounded Responses API attempt

The OpenAI adapter implements at most one physical, non-streaming Responses API
call. It sets `store: false`, disables SDK retries, forwards the gateway abort
signal and timeout, disables parallel tool calls, and disables provider
truncation. The transport accepts only the exact regional HTTPS Responses
endpoint, rejects redirects, and bounds the raw response body before SDK JSON
parsing.

Physical-attempt provenance is set immediately before invoking the injected
transport, not when the adapter or SDK method is entered. Invocation-local
asynchronous state isolates concurrent calls. Local provider preflight, SDK
prefetch, endpoint-policy, and cancellation failures before that point receive
the internal non-retryable admission marker; after that point the same safe
failure is a physical provider attempt. A completed SDK response is rejected if
the transport-dispatch bit was never set, and a closed invocation cannot start
a late transport request.

The adapter maps provider-unsafe Durbash tool names to per-request aliases and
maps returned calls back to the authoritative registered names. Stateless tool
continuation replays both the original function-call arguments and its bounded
result. The provider-returned model must attest to the requested pinned model.
All input/output/tool/usage validation, safe failure normalization, and local
duration measurement remain in the provider-neutral gateway. SDK error text,
raw response bodies, and provider request IDs do not become durable evidence.

Setting `store: false` is only the application's request not to retain the
Response as provider application state. It is not proof that provider-side
abuse-monitoring retention is disabled. `OPENAI_RETENTION_MODE` records the
operator's declared account posture so review can fail closed on a missing
declaration; the application does not inspect or enforce the provider account's
approved data-control state. Operators must verify the selected project and
organization against OpenAI's current
[data controls documentation](https://developers.openai.com/api/docs/guides/your-data)
before sending customer data.

### Add process-local containment without overstating it

A governed wrapper rejects work when the configured per-process concurrency,
request-window, or reserved output-token window would be exceeded. It does not
queue in memory. Provider-neutral request validation runs before governance,
while a second validation boundary inside governance normalizes provider
responses before the circuit observes them. Consecutive physical closed failure
classes open a per-process circuit for a configured cooldown. Rate windows and
cooldowns use a monotonic process clock, so wall-clock corrections cannot
prematurely clear or wedge containment. Any intervening dispatched success or
non-circuit failure resets the failure sequence. An authenticated downstream
preflight rejection emits `REJECTED_PREFLIGHT` and leaves provider health
history unchanged. Local request/deadline preflight and quota/circuit rejections
are non-retryable so durable Agent Runtime policy does not amplify a decision
made without provider dispatch.

The gateway preserves an internally authenticated pre-provider failure marker
through its outer validation boundary. Agent Runtime records
`MODEL_PROVIDER_ADMISSION_REJECTED` with `providerAttempted: false` and does not
create a `model_invocations` row or consume a physical-attempt number. A raw
adapter cannot assert this provenance by constructing the public failure class:
once dispatch has occurred, validation downgrades that shape to a generic
provider failure and records a physical attempt. Code or class identity supplied
by an adapter is never trusted as attempt provenance. An already-aborted worker
still terminalizes as `AGENT_WORKER_DRAINED`, with the pre-dispatch rejection
event and no physical-attempt row.

The controls reset with the worker process and are not coordinated across
replicas. They are defense-in-depth and local cost containment, not provider
limits, tenant billing quotas, fleet-wide rate limits, or production abuse
protection.

### Keep telemetry content-safe

Live-provider observations contain only the bounded decision, locally measured
duration, normalized failure code, and normalized token counts. Existing model
invocation rows for dispatched attempts retain provider/model identity, usage,
duration, hashes, and safe failure metadata; local admission rejections retain
only their content-safe run event. Logs and reports exclude prompts, Context content, tool
arguments/results, responses, raw provider payloads, authorization headers,
API keys, and provider invocation IDs. Telemetry callback failure cannot change
the invocation outcome.

### Separate deterministic and live evaluation evidence

The deterministic `pnpm eval:smoke` suite remains fake-provider, baseline-backed,
and part of CI. Its Phase 10 durable-ingestion scenario now executes real HTTP
admission, identity-only durable work, fenced publication, polling, and
PostgreSQL hybrid retrieval twice, then cleans its verified private fixture.
This closes the previously documented ingestion-evaluation gap without exposing
raw content in the report.

`pnpm eval:live:model` is a separate, opt-in stochastic suite. It requires
explicit live-model and data-egress authorization, a pinned model, provider
credentials, request/sample/output-token limits, an estimated-cost ceiling, and
operator-supplied input/output price rates. It is not run by CI, does not update
the deterministic baseline, and is not production-quality statistical evidence.
The paid command deliberately reads only its process environment, not the
repository `.env`, so persisted authorization, credentials, or caps cannot
enable a bare invocation. The runner synchronously snapshots and freezes its
complete configuration before validation and provider work.
Its schema 1.3 artifact records the exact evaluator and suite versions, a
content-addressed source revision and derived Phase 11 build, UTC start and
completion, the configured region and retention declaration, and a
domain-separated SHA-256 of the OpenAI project identifier. The raw project
identifier, credential, prompts, responses, tool values, and provider identifiers
remain excluded. An exclusive owner-only filesystem probe validates artifact
writability before gateway construction, and persistence recomputes the fixed
suite/scenario identities plus all deterministic classification, budget, token,
cost, latency, and PASS-status relationships. The persisted timeout makes each
synthetic request's conservative input reserve reproducible. Bounded,
content-safe per-attempt latency samples attest both the scenario and global
summaries. Estimated cost prices each scenario's aggregate input and output
tokens, rounding each token class once, so the estimate is exactly recomputable;
the separate conservative reservation remains the pre-call spending guard. The
report distinguishes logical evaluated cases, trusted local admission
rejections, physical provider attempts, completed responses, and dispatched
provider failures. Reservations are retained only for boundary-attested
physical attempts. Caller cancellation stops evaluation without returning an
artifact. Persistence snapshots the complete report once before invariant
validation and allowlisted projection, preventing caller-side mutation or
accessor changes between those operations.

The command accepts a clean local Git commit. Clean-source attestation reads
`HEAD`, checks status including untracked files, rereads `HEAD`, and requires
both reads to match. It invokes fixed `/usr/bin/git` with a minimal non-secret
environment, excludes ambient Git redirection/configuration variables, disables
system/global configuration, and overrides repository fsmonitor and hooks for
these evidence reads. A supplied `GITHUB_SHA` must be a lowercase commit hash,
match that stable local `HEAD`, and still have a provably clean worktree. A
dirty, status-unknown, changing, or unavailable Git identity fails before
gateway construction unless the operator supplies a reviewed
`DURBASH_SOURCE_REVISION=tree-<64-hex-digest>` for the exact source tree. The two
explicit source variables cannot be combined. This makes billed evidence
attributable without treating a mutable working-tree label as a build identity.
The command resolves and re-attests the same source identity immediately before
writing the artifact and writes nothing on mismatch. Filesystem state can still
change between checks, and an explicit tree digest is operator-attested rather
than recomputed, so authoritative evidence should run from and retain an
immutable checkout or content-addressed build.

### Reuse schema 35 and keep production disabled

Phase 11 needs no database migration. Existing immutable Agent configuration,
AgentRun snapshots, physical model-attempt records, and content-safe projections
already represent its durable state, so schema compatibility remains 35.
Production boot and non-loopback binding continue to fail unconditionally.

## Alternatives considered

### Replace the fake provider as the default

Rejected. It would make local development, CI, and deterministic release gates
dependent on credentials, network availability, cost, and stochastic output.

### Put the provider credential in a combined or API process

Rejected. Message admission needs provider/model identity but does not need
transport authority. Keeping the key worker-only reduces credential exposure
and makes process responsibility auditable.

### Let the worker discover a model at execution time

Rejected. An alias or runtime lookup could change behavior after admission.
The active configuration, deployment, AgentRun snapshot, and provider response
must agree on one pinned model identity.

### Enable SDK retries

Rejected. A hidden retry would break the one-row-per-physical-attempt evidence
contract and could exceed the durable AgentRun retry, deadline, or cost budget.

### Treat local quotas as distributed enforcement

Rejected. Process memory cannot provide fleet-wide consistency or survive a
restart. Production requires independently designed centralized limits and
provider-side budgets.

### Infer retention guarantees from an environment value

Rejected. Provider account approval and configuration are external state.
The declaration is an operator review input, not technical attestation.

## Consequences

The kernel can deliberately exercise one real provider through the existing
durable Agent Runtime while keeping normal development and CI offline. The
credential, endpoint, request, response, retry, model, and telemetry boundaries
are explicit and testable. Admission rejects an inconsistent rollout before it
creates durable work.

Operators must now manage a sensitive worker credential, verify external data
controls, publish matching immutable Agent configuration, set provider budgets,
and accept stochastic behavior and cost. A worker restart resets local quota and
circuit state. Approval provenance remains external and must not be inferred
from `--actor-id`. Phase 11 does not provide production ingress, workload
identity, centralized secrets, distributed quotas, customer billing, provider
failover, production retention verification, or production model-quality
evidence.
