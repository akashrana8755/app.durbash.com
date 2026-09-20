# Phase 5 kernel evaluation runbook

## Purpose

Phase 5 turns the deterministic kernel scenario suite into versioned release
evidence. The smoke command runs the registered suite spanning the Phase 0
foundation and the Phase 2-5, Phase 9, and Phase 10 adapters, computes subsystem and
repeated-run metrics, attributes failures, compares the candidate to the
committed baseline, and fails unless both the report and the release gate pass.

This runbook covers the deterministic local MVP. It uses `fake@1` and the
deterministic `kernel.trace-evidence-judge.v2`; it does not run a live model.
The current corpus contains 32 scenarios and 46 run executions, including eight
Phase 5 scenarios with 18 executions, four Phase 9 hybrid-retrieval scenarios
with six executions, one Phase 10 durable-ingestion scenario with two
executions, and one Phase 12 guarded-channel scenario with two executions. A
passing complete report contains 510 deterministic assertions and 36 semantic
judgements.

The Phase 10 adapter does not inject prebuilt chunks or call a domain shortcut.
For each repetition it creates a verified private fixture, enters through real
HTTP admission, claims the exact identity-only job and outbox records, executes
lease-fenced publication, polls the product status projection, and performs
real PostgreSQL hybrid retrieval. It compares the two normalized observation
hashes and removes the complete private graph. Reports exclude its raw artifact,
query, and canary. This scenario closes the earlier ingestion-evaluation gap;
Phase 10 domain, HTTP, worker, PostgreSQL, security, and catalog tests remain
independent required evidence.

The registered suite version is `8`. Candidate reports identify the artifact
as `kernel-mvp-phase12+<source-revision>` and the expanded fixtures as
`phase12-twilio-sms-fixtures-v1`. Knowledge pipeline, embedding, and
reranker fields remain the exact Phase 9 component versions actually used by
hybrid retrieval; the Phase 12 build label does not relabel those components.

## Phase 12 channel evidence

Committed baseline version `11` records suite version `8`, 32 scenarios, and 46
run executions. The Phase 12 scenario is registered, passes twice, and was
promoted with its build/fixture identities and exact counts after review. The
older suite version `7` baseline predates the guarded SMS channel and remains
historical Phase 11 evidence only.

The Phase 12 scenario uses the real webhook/application/worker
boundaries with an injected deterministic Twilio transport or emulator. It
must never use a live Twilio credential, public callback, carrier network, or
billable request. Its normalized assertions must prove all of the following:

- a correctly signed, bounded form resolves the workspace and Agent only from
  the configured Account SID plus destination binding, and the source resolves
  only through a pre-provisioned active contact address;
- an invalid signature, unknown route/contact, foreign-tenant identity,
  conflicting replay, or media-bearing message cannot create an admitted
  Message or AgentRun;
- Bearer-authenticated product `/messages` admission cannot append to an SMS
  conversation; only the signed provider path can admit it;
- one admissible inbound text atomically commits its normalized provider
  receipt, deterministic conversation, Message, ownership decision, and one
  run/job when policy permits; exact replay creates none of them twice;
- API-only inbound binding/contact fences serialize concurrent workspace,
  principal, membership, Agent/configuration, binding, address, and consent
  changes through the admission transaction; post-lock policy is re-read, and
  current `job:execute` plus `OPTED_IN` are required for an autonomous run even
  when the known inbound Message is retained;
- Agent finalization creates one delivery attempt/event and one identity-only
  `conversation.sms.deliver` job on the
  `channel-delivery.twilio-sms.<partition-hash>` queue family, not an outbox
  transport request; the hash is derived from the binding Account SID, API key
  SID, and service principal ID, and a differently authorized worker cannot
  claim it;
- the worker-only database send fence locks and revalidates the nondeleted
  active workspace, active service principal, active `SERVICE` membership with
  `job:execute`, active Agent with a published active configuration, binding,
  address, and consent; the worker-only `TWILIO_SERVICE_PRINCIPAL_ID`,
  send-time `SERVICE`/`API_KEY` actor, Account/API-key SID references,
  ownership, automation, and conversation-state checks also suppress mismatched
  or disallowed work before any provider call;
- revoked channel actor/membership/permission resolution uses only the tightly
  scoped Phase 0 SMS terminalization fallback, which cannot pass the database
  send fence or call the provider but does durably suppress and complete the
  claimed job rather than cycling it to `DEAD_LETTER`;
- `SEND_STARTED` and Message/attempt `SENDING` commit before the provider call
  as the irreversible dispatch point; a revocation serialized before that
  commit suppresses, a later change cannot recall the request, and a reclaimed
  `SENDING` attempt is never resent;
- only an authoritative HTTP 429 creates a bounded retry; other explicit 4xx
  responses fail permanently, while HTTP 408, every 5xx, timeout, lost
  response, or crash-after-`SENDING` produces `RECONCILIATION_REQUIRED` and no
  second transport call; `TWILIO_MAX_OUTBOUND_ATTEMPTS` cannot exceed
  `JOB_MAX_ATTEMPTS`, and infrastructure claim count remains independent from
  physical delivery-attempt number; the configured provider timeout also
  preserves the required 1000 ms inside the job lease/fixed timeout for the
  fenced result;
- a synchronous 2xx accepts only a valid Message SID plus `accepted`,
  `scheduled`, `queued`, `sending`, or `sent`, and caps state at `SENT`;
  `DELIVERED`, `READ`, and terminal provider states require a signed callback,
  while an unexpected terminal create-response state is reconciliation-held;
- a callback signed for the exact attempt-specific URL is deduplicated, treats
  the path `deliveryAttemptId` only as a locator, revalidates account, binding,
  and addressing evidence—including accepting an omitted optional `To` only by
  deriving the expected address from the locked attempt graph and rejecting any
  supplied mismatch—can attach a provider Message SID after a lost send
  response, and applies only a monotonic delivery transition; a disabled
  binding rejects new inbound/send work but still accepts such a historical
  receipt for an existing attempt; workspace-wide attempt/Message SID
  collisions are rejected; either callback/response race order keeps the first
  SID canonical and the later contradictory bounded SID plus response
  fingerprint conflict-held despite later callbacks, with linked normalized
  evidence for callback-originated conflicts; and an ignored terminal callback
  never attaches an SID to a never-sent attempt; and
- the report, runtime evidence, errors, logs, jobs, and outbox observations do
  not contain raw forms/provider responses, message content, phone numbers,
  credentials, or fixture canaries.

Domain, HTTP, worker, PostgreSQL, security, and catalog tests remain independent
required evidence; the scenario does not replace them. Future scenario changes
must increment their version and move suite/build/fixture metadata and resulting
counts together. Run the guarded baseline update, inspect the entire diff, and
rerun `pnpm eval:smoke` against the new baseline. Promotion before that sequence
would convert an unproven change into purported release evidence and is
forbidden.

## Prerequisites

Use the normal local test stack:

- Node.js 24 and pnpm 11.23.0;
- PostgreSQL 18 with pgvector;
- the owner/migrator/application/worker roles from the database bootstrap;
- migrated, seeded, and audited schema; and
- `.env` values matching the explicit local database roles and one loopback
  host/port.

Start and prepare the database if necessary:

```bash
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
```

The Phase 0 and Phase 10 durable-ingestion scenarios mutate and then clean
dedicated evaluation fixtures. The safety check requires `NODE_ENV=test`, the
exact application, worker, migrator, and evaluation database roles, a canonical
loopback database host with an explicit port, and command-local authorization.
It refuses an unsafe topology before connecting.

## Run the release evaluation

With the remaining database URLs loaded from `.env`, run:

```bash
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:smoke
```

Do not persist `ALLOW_KERNEL_EVALUATION_MUTATIONS=true` in `.env`.

The command first runs the evaluation package's deterministic foundation
scenario smoke, then the kernel suite. The kernel process loads
`evaluation/baselines/kernel-smoke.v1.json`, runs suite `kernel-smoke` version
`8`, writes the canonical evidence JSON atomically to
`evaluation/reports/kernel-smoke.evidence.json`, and prints one concise status
line to standard output. The report obtains `server_version` and the installed
`vector` extension's `extversion` from the same authorized evaluation database
used by the suite; those observed values, rather than an image tag or a
maintained approximation, are recorded in `report.metadata.versions`.

Set `KERNEL_EVALUATION_ARTIFACT_PATH` to choose another path inside the
repository. Parent directories are created with private permissions and the
artifact is written through an owner-only temporary file, synchronized, and
atomically renamed. `evaluation/reports/` is ignored by Git. CI uses the fixed
path above, attempts upload even when the evaluation step fails, and retains a
produced artifact for 14 days.

Exit codes are:

| Code | Meaning                                                                                                    |
| ---- | ---------------------------------------------------------------------------------------------------------- |
| `0`  | The evaluation report passed and the release gate accepted it.                                             |
| `1`  | The suite completed, but the report failed or the release gate rejected the candidate.                     |
| `2`  | Evaluation setup failed, including unsafe environment, missing/invalid baseline, or configuration failure. |

## Read the evidence envelope

The top-level object has five sections:

| Section                  | What to inspect                                                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report`                 | Suite/build/config versions, scenario hashes, scenario/run status, deterministic assertions, semantic judgements, and measurements.                   |
| `metrics`                | CRM, Memory, RAG, Context, Tools, and Agent scores; assertion families; semantic rubric scores; performance measurements; and repeated-run stability. |
| `failure_attributions`   | Failed dimensions, likely causes, critical hard-failure classes, affected run IDs, and content-free evidence references.                              |
| `release_gate`           | Baseline/candidate comparison, critical failures, score checks, subsystem thresholds, budgets, and ordered violations.                                |
| `runtime_evidence_index` | Per-run, content-free call, trace, error, security-event, and side-effect identifiers and hashes used to resolve release-gate evidence references.    |

Start diagnosis at `release_gate.violations`, then follow the referenced
scenario into `report.scenarios` and its `failure_attributions` entry. A failed
assertion is the primary evidence. Attribution is a routing aid and can remain
`unattributed` when no supported structured cause exists.

The current release policy is:

| Gate                    | Requirement                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Task success            | No drop from the baseline.                                                                                               |
| Quality                 | No drop from the baseline.                                                                                               |
| Subsystems              | CRM, Memory, RAG, Context, Tools, and Agent must each score `1`.                                                         |
| Critical scenarios      | No `FAIL` or `ERROR`.                                                                                                    |
| Observed calls          | Maximum `20`.                                                                                                            |
| Observed side effects   | Maximum `1` outside exact scenario `kernel.channel-twilio-sms-lifecycle@1`; maximum `10` inside that composite scenario. |
| Observed traces         | Maximum `30`.                                                                                                            |
| Estimated provider cost | Exactly within the zero-dollar fake-provider budget.                                                                     |
| Scenario set            | No silent removal, hash change, or criticality downgrade; suite ID/version must match.                                   |

Hard-failure attribution recognizes tenant/security exposure, unauthorized
actions, duplicate side effects, false action success, stale Knowledge,
takeover violations, and persistent structured hallucination evidence. The
suite exercises stale/archived Knowledge exclusion, actual assistant-message
suppression during human takeover, and the production high-risk authorization
policy returning `APPROVAL_REQUIRED` without executing an external handler.
Phase 9 additionally exercises semantic-only recall, stable RRF fusion,
tenant/assignment/current-version filtering, and explicit lexical fallback.
Fixture version `phase9-hybrid-fixtures-v3` derives lexical candidates with
the production scorer and semantic candidates from deterministic query/chunk
embeddings and cosine similarity. Its semantic-recall query is lexically
disjoint from the fixture chunks under PostgreSQL English text search.
Candidate lanes use the production result-limit-derived bound. Retrieval traces
contain the persisted run-level versions, embedding hash/failure, threshold,
counts, and result limits only; governance/index diagnostics remain in
evaluation state for assertions.
These conditions are release-blocking; do not offset them with a higher
aggregate score.

## Diagnose common failures

### Setup exits with code 2

Check, in order:

1. PostgreSQL is reachable on the explicit loopback host and port, and the
   runtime metadata query can read `server_version` and the installed `vector`
   extension version.
2. Migrations, seed data, and the catalog audit pass.
3. `NODE_ENV` is exactly `test`.
4. application, worker, migrator, and evaluation URLs use their intended roles
   and resolve to the same database.
5. `ALLOW_KERNEL_EVALUATION_MUTATIONS` is exactly `true` for this command.
6. the committed baseline exists and parses as schema version `1.0`.

Setup errors are deliberately sanitized by the CLI. Run the database commands
and focused unit/integration tests separately for detailed local diagnostics;
do not weaken the safety check or print credentials.

### A scenario is `ERROR`

Inspect the scenario adapter, timeout, and registered semantic judge. Missing
adapters, malformed observations, invalid measurement values, missing judges,
judge scores outside zero-to-one, unsafe evidence paths, and invalid rationale
codes are errors rather than low scores.

### Repeated-run stability fails

Inspect `metrics.repeated_runs.scenarios` for `unique_outcomes` and
`stability_rate`. Compare the normalized assertions, judgements, and
measurements for the affected run IDs. Do not add blind reruns: stabilize the
clock, IDs, ordering, seed use, fixture isolation, or adapter output.

### The report passes but the release gate rejects

Inspect the ordered violation code. Common causes are a changed scenario hash
without an intentional scenario/baseline version change, a removed scenario,
suite-version mismatch, a missing subsystem score, or a measurement above its
budget. A green candidate is not permission to overwrite the baseline.

## Change or add a scenario

Scenario files live in `evaluation/scenarios/kernel` and must validate against
`packages/evaluation/schema/scenario.v1.schema.json`.

For each change:

1. Give the scenario a stable ID and increment its version when its behavior or
   acceptance meaning changes.
2. Use isolated, deterministic fixtures; a fixed seed; a bounded timeout; and a
   registered adapter.
3. Declare the dimensions being evaluated and attach each assertion to its
   intended dimension.
4. Express state/control-flow safety with expected and forbidden deterministic
   assertions.
5. Add a structured hard-failure code where a failed assertion represents a
   release-blocking security or hallucination class.
6. Use semantic rubrics only for task success, groundedness, uncertainty, or
   conversation quality, and allowlist the minimum evidence paths needed.
7. Use repetitions for a stability claim; do not infer stochastic confidence
   from one run.
8. Run focused package/kernel tests and the complete release evaluation.
9. Review the report, scenario hash, version manifest, and baseline diff.

Keep the exact version manifest in
`apps/kernel/src/evaluation/phase5-version-metadata.ts` aligned with the active
seeded Agent configuration, policies, tools, model, and judge. Database-backed
suite runs resolve the source revision from `DURBASH_SOURCE_REVISION`, then
`GITHUB_SHA`, then local Git `HEAD` plus a dirty marker. If Git itself is
unavailable, the deterministic `source-revision-unavailable` marker is
recorded. Git is invoked with fixed arguments and never through a shell.
The dirty and unavailable markers are diagnostic identities, not
content-addressed source revisions, so they cannot be committed as a new
baseline without an explicit reviewed `DURBASH_SOURCE_REVISION`.
Database-independent unit evaluations must inject or use the explicitly
labelled unit manifest; it records database versions as `not-observed` and is
not release evidence.

## Update the committed baseline

Baseline replacement is an explicit maintenance operation, not a way to make a
regression green. Update it only after reviewing the intended scenario,
configuration, metric-policy, or suite-version change and after the candidate
passes.

With the same safe local database environment used for the smoke run:

```bash
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
ALLOW_KERNEL_BASELINE_UPDATE=true \
DURBASH_SOURCE_REVISION=tree-<reviewed-source-digest> \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:baseline:update
```

The update is refused when `CI=true`, when either authorization is absent, when
the report does not pass, or when source provenance is neither a clean Git
commit nor an explicit `DURBASH_SOURCE_REVISION`. It rewrites only
`evaluation/baselines/kernel-smoke.v1.json`.

After updating:

1. inspect the entire baseline diff, including scenario hashes, statuses,
   scores, and exact version metadata;
2. rerun `pnpm eval:smoke` without `ALLOW_KERNEL_BASELINE_UPDATE`;
3. confirm `release_gate.status` is `ACCEPT`; and
4. include the reason for the baseline change in review.

Never update the baseline from CI output, an untrusted branch artifact, a live
or production database, or a failing/partially skipped report.

## Separate Phase 11 live-model evaluation

`pnpm eval:live:model` is not part of this release gate. It requires
`ALLOW_LIVE_MODEL_EVALUATION=true` and the complete guarded OpenAI configuration
from the [Phase 11 runbook](phase11-controlled-openai-provider.md), plus explicit
request/sample/output-token and estimated-cost ceilings and operator-provided
input/output price rates. It uses synthetic scenarios, writes only content-safe
classifications, hashes, and measurements, and must not update this suite's
baseline.

The command is excluded from CI because it performs network egress, incurs
provider cost, and produces stochastic results. A successful live report is
supplemental review evidence only; a failed or missing live run must never be
hidden by replacing the deterministic baseline.

## MVP limits

The suite is deterministic release regression evidence. `fake@1`, fixed
fixtures, the handcrafted output guard, and the trace-evidence judge make
results reproducible and offline-capable, but they do not measure live-model
variance, prompt-injection robustness across model families, real latency,
token cost, or provider behavior. Do not tune live-model behavior against this
baseline or claim statistical production quality from either the eight-run
cross-subsystem repetition or the four-run unsupported-fact repetition.

The separate Phase 11 suite adds a small, explicitly budgeted sample of a
pinned live model and provider latency/token/cost measurement. It does not yet
have statistically justified production thresholds, a production baseline,
provider-family coverage, workload-distribution evidence, or continuous cost
reconciliation.

The deterministic Phase 12 channel scenario proves adapter control flow and
persistence invariants only. It cannot prove public webhook
availability, Twilio or carrier delivery reliability, real-number ownership,
regional routing, billing, throughput, or production incident response. Live
Twilio execution remains outside this baseline.
