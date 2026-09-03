# Phase 11 controlled live-provider threat model

## Scope and security objective

Phase 11 permits an explicitly authorized local worker to send bounded AgentRun
input to one pinned OpenAI Responses API model. It extends the
[Phase 8 model-gateway threat model](phase-8-threat-model.md) and
[ADR 0017](../adrs/0017-controlled-openai-live-provider.md). All earlier tenant,
Context, Tool Runtime, durable-attempt, lease, and production-disable controls
remain authoritative.

The security objective is to add a real transport without turning provider
configuration, retrieved text, or provider output into tenant or action
authority; without exposing the API key to the HTTP process; and without hiding
physical attempts, unbounded response data, or customer content in telemetry.

This is a local-MVP threat model. It is not authorization to expose the kernel
publicly or run it with `NODE_ENV=production`.

## Protected assets

- workspace-scoped customer messages, Context, Knowledge, Memory, CRM facts,
  and tool results sent as model input;
- the OpenAI API key and project identity;
- active immutable Agent configuration and AgentRun provider/model snapshots;
- Tool Runtime permissions, evidence gates, and replay identities;
- provider budget, availability, and durable physical-attempt evidence; and
- logs, metrics, evaluation reports, and failure projections that must remain
  content-safe, including truthful configuration-creator and audit-executor
  attribution.

## Trust boundaries

1. The authenticated API derives tenant/actor authority and loads the active
   Agent configuration before admission.
2. PostgreSQL durably snapshots provider/model and owns job/AgentRun fences.
3. The isolated worker is the only process with provider transport authority.
   The local `durbash_migrator` session executes model publication;
   `--actor-id` is checked only as an active `OWNER`/`OPERATOR` approval
   reference and is not authenticated executor identity.
4. The provider-neutral gateway validates and bounds the request and normalized
   response around the OpenAI adapter.
5. HTTPS transport crosses Durbash's trust boundary to the explicitly selected
   OpenAI regional endpoint and project.
6. Tool calls cross back through the closed local Tool Runtime; a provider call
   never executes a tool directly.
7. Operational and evaluation projections cross into lower-trust diagnostics
   and must not contain model content or credentials.

## Priority threats, controls, and residual risk

| Threat                                                                                                               | Implemented control                                                                                                                                                                                                                                                                                                                                                                                          | Residual risk / required response                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An accidental environment change sends customer data or incurs cost                                                  | Fake remains the default; OpenAI requires `ALLOW_LIVE_LLM=true`, explicit egress acknowledgment, project, region, retention declaration, and a pinned allowlisted model                                                                                                                                                                                                                                      | Anyone authorized to change worker configuration can still enable egress. Use deployment review, project budgets, and the runbook preflight                                                                                 |
| The API or fake process retains ambient OpenAI authority                                                             | Live mode requires separate `api`/`worker` processes; API and fake-mode loading scrub API/admin keys, webhook secrets, and custom headers from configuration and the process; the live provider rejects ambient SDK authority and supplies explicit SDK scope/endpoint options                                                                                                                               | Process inspection, crash dumps, shell history, and external secret stores are outside application control. Rotate on suspected exposure                                                                                    |
| Deployment admits work for a provider/model the worker cannot execute                                                | Admission compares the active published Agent provider/model with API configuration before creating a message, run, or job; AgentRun snapshots and worker re-attestation preserve identity                                                                                                                                                                                                                   | A badly coordinated process/config rollout can deny new work. Drain and restore the prior immutable configuration; do not bypass admission                                                                                  |
| An unpinned or deprecated model silently changes or loses behavior                                                   | Only two current exact GPT-4.1 snapshot IDs are accepted; provider response model is attested                                                                                                                                                                                                                                                                                                                | The provider may change service behavior around a snapshot or retire it. Monitor deprecations and require a new reviewed allowlist/evaluation change                                                                        |
| A reasoning-model continuation loses required state                                                                  | Phase 11 excludes reasoning models and uses a closed stateless tool replay contract                                                                                                                                                                                                                                                                                                                          | Supporting another model family requires a new replay design and evidence                                                                                                                                                   |
| SDK retry or local prefetch creates false physical-attempt evidence                                                  | SDK `maxRetries` is zero; invocation-local state flips only immediately before the injected transport call, success requires that bit, closed calls block late dispatch, and only durable Agent Runtime may authorize another attempt                                                                                                                                                                        | A connection can fail after provider receipt, so billing/outcome can remain ambiguous. Durable evidence must record the normalized failure; do not blind-retry outside policy                                               |
| Slow, oversized, redirected, or malformed provider responses consume resources or bypass endpoint policy             | Abortable deadline, exact regional Responses endpoint, redirect denial, raw-body byte bound before JSON parsing, gateway response/tool/usage validation, and disabled provider truncation                                                                                                                                                                                                                    | DNS, TLS, proxy, and operating-system network policy are not fully attested by application tests. Production egress controls remain required                                                                                |
| Provider output invokes an unauthorized or invented tool                                                             | Per-request aliases map only offered tools; parallel calls are disabled; output-contract validation, tool registry, current authorization, schema checks, and durable Tool Runtime remain mandatory                                                                                                                                                                                                          | A permitted tool can still have application-level defects. Preserve Tool Runtime evidence and stop the worker on unexplained actions                                                                                        |
| Retrieved content injects provider instructions                                                                      | The adapter separates instruction records from `CONTEXT_DATA`; Knowledge remains untrusted; Context authority and Tool Runtime permission do not come from model text                                                                                                                                                                                                                                        | Models are probabilistic and can mishandle instructions. Live evaluation is limited evidence, not a proof of prompt-injection resistance                                                                                    |
| Raw content, keys, or provider identifiers leak through logs/errors/evaluation                                       | Safe failure mapping, local duration, normalized token counts, content-free observations, provider-ID hashing, logger redaction, and raw-payload exclusion                                                                                                                                                                                                                                                   | Debuggers, third-party proxies, provider logs, and misconfigured infrastructure may retain data. Treat any canary occurrence as an incident                                                                                 |
| `store: false` is mistaken for zero provider retention                                                               | Documentation distinguishes application-state storage from abuse-monitoring retention; retention mode is only an operator declaration                                                                                                                                                                                                                                                                        | The app cannot verify organization/project approval or provider-side state. Verify current OpenAI data controls before use and stop egress if uncertain                                                                     |
| One tenant, wall-clock correction, or loop exhausts cost/capacity                                                    | Per-process concurrency, monotonic request/token windows and circuit cooldown, AgentRun attempt/step/duration ceilings, and an explicit project sent with requests                                                                                                                                                                                                                                           | Limits are not per-tenant or distributed and reset on restart. The app cannot verify key scope; operators must use a least-privilege project key and provider budget                                                        |
| An operator command targets a production, remote, or unrelated local database, or its input changes after validation | Publication requires exact development/test mode and an explicit-port loopback URL for the `durbash` database through the `durbash_migrator` role; query and fragment overrides are rejected; caller-owned mutation fields are snapshotted before validation and the first asynchronous boundary                                                                                                             | A local port can still be tunneled elsewhere. Operators must inspect the target and use the reviewed local stack before authorizing mutation                                                                                |
| An approval reference is mistaken for authenticated executor identity                                                | `--actor-id` is checked only for active `OWNER`/`OPERATOR` membership; the new config stores a null creator and audit uses `SYSTEM`/null actor fields plus exact command-source and database-executor metadata                                                                                                                                                                                               | Approval authentication and provenance remain external; preserve reviewed change evidence and never infer that the referenced principal executed the CLI                                                                    |
| Circuit or quota state, or adapter-supplied provenance, is treated as authoritative                                  | Trusted pre-dispatch failures are internally marked, non-retryable, and create only `MODEL_PROVIDER_ADMISSION_REJECTED`; a raw adapter-created admission-shaped failure is downgraded and recorded as a physical attempt. Inner response validation feeds normalized failures to the circuit; trusted preflight leaves health state unchanged, while an intervening dispatched non-circuit outcome resets it | Replica count and restart can multiply effective allowance. Never use these counters for billing, entitlement, or production SLO claims                                                                                     |
| Live evaluation unexpectedly runs in CI, inherits stale authorization, or changes deterministic evidence             | Separate command, process-environment-only authorization, and explicit budget/rate requirements; the repository `.env` is ignored and deterministic smoke remains fake and baseline-backed                                                                                                                                                                                                                   | An operator can still spend the explicitly authorized budget. Use a dedicated project and inspect the command-scoped cap before starting                                                                                    |
| Caller mutation or local admission makes billed live evidence contradict actual provider dispatch                    | Runner configuration is snapshotted and frozen before validation/work. Trusted pre-provider rejections have a distinct classification; logical cases, physical attempts, completions, provider failures, and per-attempt reservations reconcile exactly. Cancellation produces no report                                                                                                                     | Local evidence is not provider billing attestation. Preserve provider-side usage evidence and investigate discrepancies                                                                                                     |
| A billed live report cannot be written or is internally forged/inconsistent                                          | Before gateway construction, an exclusive owner-only probe proves report-directory write, flush, unlink, and directory-flush capability without replacing an existing artifact. Persistence snapshots once, reconstructs request input floors, and checks fixed identities, scenario-specific classifications, exact aggregate-token pricing, and latency summaries against bounded samples                  | Storage can still fail after the probe, local evidence is not cryptographically signed, and filesystem permissions can change concurrently. Preserve external provider evidence and investigate any write failure           |
| A billed live report cannot be attributed to exact code or provider policy                                           | Artifact schema 1.3 records evaluator/suite/build provenance and policy declarations. Git attestation uses fixed `/usr/bin/git`, a minimal secret-free environment, disabled ambient/system/global configuration and fsmonitor/hooks, `HEAD`/status/`HEAD`, plus same-identity re-attestation before persistence                                                                                             | Filesystem state can still change between checks, an explicit tree digest is not independently rehashed, and local wall-clock accuracy is trusted. Run from and preserve an immutable checkout/build plus provider evidence |
| The new provider path is interpreted as production readiness                                                         | Production boot and non-loopback bind remain rejected; no schema migration or deployment switch removes those guards                                                                                                                                                                                                                                                                                         | A future code change can remove guards. Public rollout requires a separate production decision and security evidence                                                                                                        |

## Abuse and incident handling

### Suspected credential exposure

Stop live workers, revoke or rotate the key in the provider project, remove it
from process environments and secret stores, and inspect content-safe logs for
the bounded time window. Do not paste the key into tickets, commands, test
fixtures, or chat. Re-enable only after validating API-mode scrubbing and
worker-only injection.

### Unexpected egress, cost, or request volume

Drain the live worker and restore the active Agent configuration to
`fake/scripted-phase1`. Review provider project usage, durable model-attempt
counts, normalized token usage, local quota decisions, and deployment replica
count. Local counters are not authoritative provider billing evidence.

### Model/configuration mismatch

Keep admission closed. Compare API and worker `LLM_PROVIDER`/`LLM_MODEL` with
the active published Agent configuration and its expected current version.
Publish a new immutable configuration or restore fake through the guarded
operator command; never update a published row in place or rewrite an already
admitted AgentRun snapshot.

### Content or identifier leakage

Stop affected processes, preserve the original restricted artifact, and rotate
credentials if authorization material may be involved. Search logs and reports
for a synthetic canary rather than copying customer content. Treat raw prompt,
Context, tool argument/result, response, provider payload, unredacted provider
ID, or API key occurrence as a release blocker.

### Provider failure or open circuit

Do not defeat the circuit or add SDK retries. Verify project authentication,
regional endpoint selection, provider status, and the durable retry budget.
Wait for the local cooldown or restore fake. Ambiguous delivery must remain a
recorded failure, not an assumed non-attempt.

## Required security evidence

- configuration tests for fake defaults, live opt-ins, pinned models, process
  separation, required declarations, and API key scrubbing;
- adapter tests for exact endpoint selection, redirect rejection, raw response
  bounds, abort/deadline forwarding, `store: false`, zero SDK retries, tool
  alias/replay, model attestation, and closed failure mapping;
- governed-gateway tests for concurrency, request/output-token windows, circuit
  behavior, restart-local semantics, and content-free observations;
- admission tests proving provider/model mismatch creates no message, AgentRun,
  or durable job;
- logger and trace tests using canaries for keys, authorization, prompts,
  context, tool values, responses, payloads, and provider identifiers;
- operator-command tests for non-production authorization, isolated migration
  credentials, approval-reference validation, expected-version conflict,
  immutable publication, null configuration creator, `SYSTEM`/null audit
  actor, exact source/executor metadata, and fake restoration;
- deterministic Phase 10 ingestion evaluation proving the actual durable path,
  repeated observation stability, content safety, and complete cleanup; and
- an explicitly budgeted live-evaluation report reviewed separately from CI
  and the deterministic baseline, including runner-boundary configuration
  rejection, pre-spend artifact-writability proof, and schema 1.3 content-safe
  provenance plus cross-field invariant validation.

## Residual risk and deferred controls

- no production workload identity, centralized secret manager integration, or
  automated key rotation;
- no cryptographic binding between `--actor-id` and the person running the
  command; approval provenance remains external reviewed evidence;
- no distributed/per-tenant quota, centralized circuit, chargeback, budget
  reconciliation, or cost anomaly automation;
- no provider failover, multi-provider policy, streaming, Batch API, reasoning
  model, or hosted embedding path;
- no application verification of provider-side retention/account approval;
- no production egress firewall, proxy attestation, private connectivity, data
  classification workflow, deletion orchestration, or legal-hold integration;
- no statistically powered production quality, multilingual, adversarial, or
  latency evaluation; and
- no public ingress, production boot, backup/restore, or disaster-recovery
  evidence.

Phase 11 is a controlled live-provider experiment inside the local kernel. It
is not production AI readiness.
