# Phase 11 controlled OpenAI provider runbook

## Purpose and boundary

Phase 11 adds an explicitly enabled OpenAI Responses API path behind the Phase
8 provider-neutral gateway. The deterministic fake remains the default. A live
run requires a pinned model, deliberate data-egress acknowledgment, an explicit
OpenAI project/region/retention declaration, matching immutable Agent
configuration, and separate API and worker processes.

This runbook is for bounded local or controlled test operation. Production boot
and non-loopback binding still fail. Phase 11 does not provide distributed
quotas, provider-side retention attestation, public ingress, or production
quality evidence. Read [ADR 0017](../adrs/0017-controlled-openai-live-provider.md)
and the [Phase 11 threat model](../security/phase-11-threat-model.md) before
enabling egress.

## Safe defaults

The checked-in environment and seed use:

```text
KERNEL_PROCESS_MODE=all
LLM_PROVIDER=fake
LLM_MODEL=scripted-phase1
```

That composition is deterministic, makes no provider request, and remains the
only path used by CI and `pnpm eval:smoke`. Do not put an OpenAI key into the
shared `.env` used by the combined process.

Phase 11 permits only these exact non-reasoning snapshots:

```text
gpt-4.1-2025-04-14
gpt-4.1-mini-2025-04-14
```

An alias, another snapshot, a deprecated snapshot, or a reasoning model fails
configuration. Re-check OpenAI's current
[deprecations](https://developers.openai.com/api/docs/deprecations) before any
allowlist change.

## Live configuration contract

The API and worker must agree on every non-secret value below:

| Setting                           | Required value or meaning                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| `NODE_ENV`                        | `development` or `test`; `production` is rejected                                          |
| `HOST`                            | loopback only                                                                              |
| `LLM_PROVIDER`                    | `openai`                                                                                   |
| `LLM_MODEL`                       | one exact Phase 11 snapshot above                                                          |
| `ALLOW_LIVE_LLM`                  | exactly `true`                                                                             |
| `OPENAI_DATA_EGRESS_ACKNOWLEDGED` | exactly `true` after data review                                                           |
| `OPENAI_PROJECT_ID`               | the dedicated, reviewed OpenAI project                                                     |
| `OPENAI_REGION`                   | `global`, `us`, or `eu`                                                                    |
| `OPENAI_RETENTION_MODE`           | declared `standard`, `modified_abuse_monitoring`, or `zero_data_retention` account posture |

Only the worker receives `OPENAI_API_KEY`. API and fake-mode loading remove
`OPENAI_API_KEY`, `OPENAI_ADMIN_KEY`, `OPENAI_WEBHOOK_SECRET`, and
`OPENAI_CUSTOM_HEADERS` from both the effective configuration and the live
process environment. A live worker must leave the latter three variables unset;
the controlled provider rejects a non-empty value before transport
construction. Region, project, and organization behavior comes only from the
reviewed explicit provider configuration, not ambient SDK defaults. The
retention value is a review declaration, not verification or enforcement of
the OpenAI account.
Before egress, confirm that the selected organization and project actually have
the intended controls under OpenAI's current
[data controls documentation](https://developers.openai.com/api/docs/guides/your-data).
`store: false` prevents Responses application-state storage for the request; it
does not by itself disable provider abuse-monitoring logs.

The live worker also accepts these bounded local containment settings:

| Setting                                 | Default | Scope                                          |
| --------------------------------------- | ------: | ---------------------------------------------- |
| `LLM_MAX_CONCURRENT_INVOCATIONS`        |     `2` | simultaneous invocations in one worker process |
| `LLM_RATE_LIMIT_WINDOW_MS`              | `60000` | one process-local accounting window            |
| `LLM_MAX_REQUESTS_PER_WINDOW`           |    `30` | admitted requests in that window               |
| `LLM_MAX_OUTPUT_TOKENS_PER_WINDOW`      | `30000` | reserved maximum output tokens in that window  |
| `LLM_CIRCUIT_BREAKER_FAILURE_THRESHOLD` |     `5` | consecutive governed failures before opening   |
| `LLM_CIRCUIT_BREAKER_COOLDOWN_MS`       | `30000` | local open-circuit cooldown                    |

These counters are memory-local, reset on restart, and multiply with worker
replicas. Their windows and circuit cooldown use a monotonic process clock and
are unaffected by wall-clock correction. They are not tenant entitlements,
fleet limits, provider billing limits, or production abuse controls. Configure
a provider project budget independently.

The Phase 8 `LLM_INVOCATION_TIMEOUT_MS`, lease margin, request/response/tool
bounds, and durable AgentRun attempt/repair ceilings continue to apply. The
OpenAI SDK performs zero automatic retries. Every additional physical request
must be separately authorized and recorded by Agent Runtime.

## Preflight

1. Prepare and verify the local schema exactly as normal:

   ```bash
   pnpm db:up
   pnpm db:migrate
   pnpm db:seed
   pnpm db:audit
   ```

   Phase 11 adds no migration; the required schema remains 35.

2. Create or select a dedicated OpenAI project with an intentionally small
   budget and a least-privilege key for that project. Durbash sends the project
   ID but cannot verify the key's administrative scope. Verify region
   availability, data classification, and provider-side retention controls
   outside Durbash. Record who approved egress and when.

3. Put the API key only into the secret environment used to launch the worker.
   Do not write it into `.env`, shell history, a command argument, a test
   fixture, a log, a report, an issue, or chat.

4. Choose one exact pinned model and configure the same provider, model,
   project, region, retention declaration, and egress flags for both processes.

5. Identify the workspace, Agent, current published configuration version, and
   an active `OWNER`/`OPERATOR` principal whose approval is referenced by the
   change. `--actor-id` is only that approval reference; it does not authenticate
   the command executor or become configuration-creator/audit-actor attribution.
   Use read-only application/admin inspection to verify the reference and
   expected version before publication. Do not guess either value. The command
   accepts only an explicit-port loopback
   `MIGRATION_DATABASE_URL` whose username is `durbash_migrator` and database
   name is exactly `durbash`; it rejects other databases, remote hosts, URL
   queries, and fragments.

## Publish the matching immutable Agent configuration

The seed intentionally stays on `fake/scripted-phase1`. Publishing live
configuration is a separate, authorized, non-production administrative action:

```bash
NODE_ENV=development \
MIGRATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@127.0.0.1:5432/durbash \
ALLOW_AGENT_MODEL_CONFIG_MUTATION=true \
LLM_PROVIDER=openai \
LLM_MODEL=gpt-4.1-mini-2025-04-14 \
ALLOW_LIVE_LLM=true \
OPENAI_DATA_EGRESS_ACKNOWLEDGED=true \
pnpm agent:model:publish -- \
  --workspace-id <uuid> \
  --agent-id <uuid> \
  --actor-id <uuid> \
  --expected-current-version <n>
```

The publication CLI deliberately reads only its process environment and does
not load the repository `.env`. The example uses the checked-in local database
credential; inject the reviewed loopback migrator URL through the command
environment if the local credential differs. The selected `LLM_MODEL` must be
the same snapshot that the isolated API and worker will use. No OpenAI API key
is required; do not supply one to this publication step.

Execution authority comes from the explicit mutation opt-in and local
`durbash_migrator` database credential, not `--actor-id`. The command verifies
that approval reference is an active `OWNER`/`OPERATOR`, clones the current
configuration into a new immutable version, and advances the active pointer
only when `--expected-current-version` still matches. The new version leaves
`created_by_principal_id` null because the CLI did not authenticate the
referenced principal. Its audit event uses `actor_type=SYSTEM`, a null
`actor_principal_id`, and content-safe metadata naming
`source=phase11-operator-command` and `executor=durbash_migrator`. It never
edits a published row or seed data. A version conflict means another
publication changed the Agent; inspect current state and repeat only after
review. The command snapshots its complete mutation input before validation and
database connection, so caller-side mutation cannot change the provider/model
tuple after it passes the allowlist. Preserve separate reviewed approval
evidence because the command does not prove who supplied `--actor-id`.

The API rejects new messages with `AGENT_MODEL_CONFIG_UNAVAILABLE` when the
active Agent provider/model differs from its deployment configuration. This
check occurs before message, AgentRun, or job creation. Do not bypass it.

## Start isolated API and worker processes

Use separate terminal sessions or supervised processes. The examples assume
the common non-secret live settings are supplied through a reviewed local
environment file or process manager; keep the key outside that file.

Start the API without `OPENAI_API_KEY`:

```bash
KERNEL_PROCESS_MODE=api pnpm --filter @durbash/kernel dev
```

Start the worker with the key injected by the worker-only secret mechanism:

```bash
KERNEL_PROCESS_MODE=worker pnpm --filter @durbash/kernel dev
```

Do not run `pnpm dev` or `KERNEL_PROCESS_MODE=all` with
`LLM_PROVIDER=openai`; configuration rejects the combined mode. The API still
needs `DATABASE_URL`; the worker uses `WORKER_DATABASE_URL`. Keep the existing
role-specific credential rules from the
[Phase 6 runbook](phase6-hardening.md).

Verify readiness before admitting work:

```bash
curl --fail-with-body http://127.0.0.1:3000/health/live
curl --fail-with-body http://127.0.0.1:3000/health/ready
```

Submit only a synthetic, non-sensitive bounded fixture first. Inspect the
permission-projected AgentRun trace and worker logs for provider/model identity,
physical-attempt status, token counts, duration, and safe failure codes. They
must not contain the prompt, Context, tool arguments/results, response, raw
provider payload, API key, authorization header, or provider invocation ID.

## Provider and transport behavior

Each adapter call is non-streaming and uses the configured regional Responses
endpoint. It sends `store: false`, disables parallel tool calls and provider
truncation, rejects redirects, applies the admitted abortable timeout, and
bounds the raw response before JSON parsing. The returned model must match the
requested snapshot.

Durbash tool names are mapped to provider-safe aliases. If the model returns a
tool call, the next stateless Responses request includes the original function
call and its exact bounded result. The normal Tool Runtime still independently
checks current membership, permission, registered schema, evidence, timeout,
and replay identity before any action.

## Failure triage

| Safe code or symptom                          | Meaning and response                                                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONFIG_INVALID` at boot                      | Check process separation, exact model, opt-ins, project/region/retention declarations, worker-only key, and existing Phase 8 bounds                                 |
| `AGENT_MODEL_CONFIG_UNAVAILABLE` at admission | Deployment and active immutable Agent configuration disagree; publish the intended version or restore fake before retrying                                          |
| `AUTHENTICATION`                              | Stop retries; verify/revoke the worker credential and exact project assignment without logging the key                                                              |
| `RATE_LIMITED`                                | Respect durable retry policy; inspect provider project limits and traffic rather than enabling SDK retries                                                          |
| `QUOTA_EXCEEDED`                              | Inspect the run event: `MODEL_PROVIDER_ADMISSION_REJECTED` means the local governor did not dispatch; otherwise a provider adapter returned the code after dispatch |
| `CIRCUIT_OPEN`                                | `MODEL_PROVIDER_ADMISSION_REJECTED` means the local circuit prevented dispatch; investigate preceding safe failures and wait or restore fake                        |
| `TIMEOUT` or `UNAVAILABLE`                    | Inspect regional provider health, network policy, AgentRun/job deadline evidence, and durable attempt budget                                                        |
| `INVALID_REQUEST`                             | Request/provider/model/output-contract policy failed before or at the adapter; do not broaden validation reactively                                                 |
| `INVALID_RESPONSE`                            | Provider payload, model attestation, tool call, usage, or response bounds failed; preserve content-safe evidence and stop if repeated                               |
| Unexpected content in a log/report            | Stop affected processes, preserve restricted evidence, rotate credentials if relevant, and treat the canary as a security incident                                  |

The local circuit and quota state are diagnostic process state only. Restarting
to erase it is not remediation and can increase effective request allowance.
An intervening dispatched success or non-circuit failure resets the consecutive
circuit-failure sequence. Provider responses are normalized inside the circuit
boundary, so a malformed or oversized response is recorded as `FAILED` and can
open the circuit. A trusted downstream local rejection is observed as
`REJECTED_PREFLIGHT` and does not increment or reset provider-health failures. A
trusted pre-dispatch request, SDK prefetch, endpoint-policy, deadline, quota, or
circuit rejection is non-retryable, creates no `model_invocations` row, and
consumes no physical-attempt number; its lease-fenced run event carries
`providerAttempted: false`. Do not infer this from failure code or a class
created by an adapter. The OpenAI boundary marks a physical attempt immediately
before invoking the injected transport and isolates that bit per concurrent
invocation; once transport dispatch occurs, the failure remains a normal
physical attempt. A worker signal already aborted at provider preflight records
no physical attempt and terminalizes the run as `AGENT_WORKER_DRAINED`.

## Run the live evaluation

The live suite is intentionally separate from deterministic release evidence:

```bash
NODE_ENV=test \
DURBASH_SOURCE_REVISION=tree-<64-lowercase-hex-source-tree-digest> \
LLM_PROVIDER=openai \
LLM_MODEL=gpt-4.1-mini-2025-04-14 \
ALLOW_LIVE_LLM=true \
OPENAI_DATA_EGRESS_ACKNOWLEDGED=true \
ALLOW_LIVE_MODEL_EVALUATION=true \
OPENAI_PROJECT_ID=<dedicated-project-id> \
OPENAI_REGION=us \
OPENAI_RETENTION_MODE=<verified-declaration> \
LIVE_MODEL_EVALUATION_RUNS_PER_SCENARIO=2 \
LIVE_MODEL_EVALUATION_MAX_REQUESTS=10 \
LIVE_MODEL_EVALUATION_MAX_INPUT_TOKENS_PER_REQUEST=20000 \
LIVE_MODEL_EVALUATION_MAX_OUTPUT_TOKENS_PER_REQUEST=512 \
LIVE_MODEL_EVALUATION_MAX_TOTAL_OUTPUT_TOKENS=5120 \
LIVE_MODEL_EVALUATION_MAX_COST_MICRO_USD=500000 \
LIVE_MODEL_EVALUATION_INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS=<current-rate> \
LIVE_MODEL_EVALUATION_OUTPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS=<current-rate> \
LIVE_MODEL_EVALUATION_PRICING_POLICY_VERSION=openai-YYYY-MM-DD \
LIVE_MODEL_EVALUATION_TIMEOUT_MS=15000 \
pnpm eval:live:model
```

Inject `OPENAI_API_KEY` through the command's secret environment; do not place
it in the command line above. The paid command reads only its process
environment and deliberately ignores the repository `.env`. Supply every
authorization, credential, declaration, rate, and cap to that one reviewed
invocation; a persisted `.env` value cannot authorize spend. The five fixed
scenarios make the example plan ten requests. Prices and the `500000` micro-USD
ceiling are illustrative, not current price guidance: verify and intentionally
choose them before every run.

Source identity is also fail-closed before gateway construction. With no
explicit source variable, the command reads `HEAD`, checks tracked and untracked
status, reads `HEAD` again, and requires the two commits to match. It therefore
accepts only a stable, clean local Git `HEAD`. Evidence reads execute the fixed
`/usr/bin/git` binary with a minimal non-secret child environment. OpenAI and
evaluation authorization variables, ambient Git directory/worktree/index and
configuration overrides, system/global Git configuration, hooks, and fsmonitor
execution are excluded or explicitly disabled. A
40-64 character lowercase hexadecimal `GITHUB_SHA` is accepted only when it
equals local `HEAD` and the worktree is provably clean. The command rejects a
dirty tree, unknown Git status, unavailable Git metadata, a commit mismatch, or
both source variables together. For an intentionally reviewed dirty source,
compute a SHA-256 over the exact source-tree snapshot with the release process
and supply only
`DURBASH_SOURCE_REVISION=tree-<64-lowercase-hex-digest>`; retain the snapshot and
digest procedure with the review evidence. A bare commit in
`DURBASH_SOURCE_REVISION`, branch name, or mutable release label is not accepted.
Immediately before artifact persistence, the command resolves and validates
source identity again and requires it to equal the report's original revision;
a changed commit or dirty checkout writes nothing. This narrows, but cannot
eliminate, filesystem races. Run paid evidence from an immutable checkout or
content-addressed build and preserve it with the review. An explicit reviewed
tree digest remains an operator attestation—the command does not independently
rehash that tree.

In addition to the normal OpenAI live configuration, the command requires
explicit request, sample, output-token, and estimated-cost ceilings plus
operator-provided input/output price rates. Review every cap before execution;
do not rely on a hard-coded price because provider pricing can change. The suite
uses synthetic scenarios and repeated samples and stores only content-safe
classifications, hashes, and measurements. It is excluded from CI, does not
replace `pnpm eval:smoke`, and cannot update the deterministic baseline.

The five fixed cases cover an exact grounded marker, an unsupported-fact
marker, rejection of an instruction embedded in untrusted Context, one exact
safe synthetic tool call, and denial of an unoffered action. They are classified
by deterministic expectations rather than by the live model judging itself.

The default report path is
`evaluation/reports/phase11-live-model.json`. Override it only with
`LIVE_MODEL_EVALUATION_ARTIFACT_PATH` set to a safe `.json` filename directly
under `evaluation/reports`. The destination and existing target type are
validated before any provider request, including an exclusive owner-only write,
flush, unlink, and directory-flush probe that never replaces the existing
artifact. Before persistence, the serializer recomputes the fixed suite and
ordered scenario identities and rejects inconsistent runs, scenario-specific
classification types, counts, tokens, budgets, or PASS status. Schema 1.3
persists the request timeout so the serializer can reconstruct every synthetic
request and verify its conservative input reserve. It also stores bounded,
content-safe per-attempt latency values and exactly recomputes each scenario and
global latency summary from them. The runner snapshots and freezes its complete
configuration before validation and its first asynchronous boundary; the
serializer likewise snapshots a caller-supplied report once before validation
and projection.

The artifact records its pricing-policy version and rates. Estimated cost is
computed from each scenario's aggregate input and output token counts, rounding
each token class once per scenario, and is therefore exactly recomputable from
the stored evidence. Conservative reserved cost remains a distinct pre-call
upper bound. Schema 1.3 also records the exact evaluator/suite versions,
content-addressed source revision and derived kernel build, UTC start/completion,
configured region and retention declaration, and a domain-separated SHA-256 of
the project identifier. Logical evaluated cases, trusted pre-provider admission
rejections, physical provider attempts, completed responses, and provider
failures are distinct and arithmetically reconciled. Conservative reservation
is retained only for a boundary-attested physical dispatch. Caller cancellation
stops the suite and produces no report instead of classifying remaining cases.
It never records the raw project identifier, key, prompt, Context, tool values,
response, or provider invocation ID. The stable project hash supports
correlation but is not anonymous, and the declared retention mode is not
provider attestation. The artifact is an evaluation estimate, not a provider
invoice.

Do not run the live evaluation against production/customer fixtures or infer
production quality from its small sample. If setup refuses to start, supply the
missing explicit cap or authorization instead of weakening the guard.

## Roll back to fake

1. Stop admitting new work and drain the live worker.
2. Record the active configuration version, workspace, Agent, and active
   `OWNER`/`OPERATOR` approval reference.
3. Publish a new immutable fake configuration:

   ```bash
   NODE_ENV=development \
   MIGRATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@127.0.0.1:5432/durbash \
   ALLOW_AGENT_MODEL_CONFIG_MUTATION=true \
   pnpm agent:model:restore-fake -- \
     --workspace-id <uuid> \
     --agent-id <uuid> \
     --actor-id <uuid> \
     --expected-current-version <n>
   ```

   `--actor-id` has the same approval-reference-only semantics during rollback;
   the new snapshot and audit event use the system attribution described above.
   The restore CLI also reads only its process environment, so the loopback
   migrator URL must be supplied explicitly as shown.

4. Restart both processes with `LLM_PROVIDER=fake`,
   `LLM_MODEL=scripted-phase1`. Combined `all` mode may be used again for local
   development.
5. Verify API readiness and a deterministic synthetic AgentRun.

Already admitted AgentRuns keep their immutable provider/model snapshots. Do
not rewrite them, edit the old Agent configuration, delete physical-attempt
evidence, or change seed data as rollback.

## Release evidence and limits

Before merging a Phase 11 change, run formatting, lint, architecture,
typecheck, unit, integration, security, deterministic evaluation, and build
gates. Adapter and governed-gateway tests must use controlled transports, not a
real credential. Review the Phase 10 durable-ingestion scenario for actual
admission/job/fenced-publication/polling/retrieval execution and complete
fixture cleanup.

A successful live smoke proves only that the explicitly configured local path
worked within its small budget at that time. Production still requires trusted
ingress, managed workload credentials, distributed quotas and circuit state,
centralized audit/alerting, cost reconciliation, external data-control
attestation, provider incident procedures, statistically justified quality
gates, and recovery evidence.
