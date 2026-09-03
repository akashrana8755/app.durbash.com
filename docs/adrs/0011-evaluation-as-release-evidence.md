# ADR 0011: Evaluation as versioned release evidence

- Status: Accepted
- Date: 2026-09-01
- Owners: Kernel, Evaluation, Security
- Extends: ADR 0004, ADR 0007, ADR 0008, ADR 0009, ADR 0010

## Context

The Phase 0-4 kernel has deterministic tests for individual invariants, but a
multi-tenant agent release also needs evidence about behavior across CRM,
Memory, retrieval, context construction, tool execution, and the final
response. A plausible answer is not sufficient evidence: it can conceal a
foreign-tenant read, an unauthorized or duplicate action, stale knowledge, or
an unsupported success claim.

Evaluation also cannot be reduced to one aggregate score. Security failures
and false action claims must remain release-blocking even when unrelated
scenarios pass. At the same time, a release comparison is meaningful only when
the scenario definitions, runtime configuration, model, policies, tools, and
judge are identified exactly.

Phase 5 therefore needs a reproducible scenario suite and a reviewable release
decision. The kernel MVP uses a scripted fake model and a deterministic judge;
it does not yet establish behavior under a stochastic live model.

## Decision

### Versioned scenario contract

Evaluation scenarios use schema version `1.0` and declare:

- a stable scenario ID and explicit scenario version;
- criticality, tags, subsystem dimensions, adapter, timeout, seed, and optional
  repetition count;
- isolated workspace, agent, CRM, Memory, Knowledge, conversation, tool, model,
  and clock fixtures;
- an ordered set of steps;
- expected and forbidden assertions over state, calls, events, traces, errors,
  security signals, and side effects;
- weighted dimension scoring rules and required minimums; and
- optional semantic rubrics with a named judge, threshold, criticality, and an
  allowlist of evidence paths.

The loader rejects malformed scenarios, duplicate rubric IDs, undeclared
assertion dimensions, and duplicate scoring dimensions. A SHA-256 digest of
the complete scenario is stored in each result. Repetitions derive their
random seed from the scenario seed plus repetition number and receive a fake
clock and deterministic ID generator.

### Deterministic and semantic evidence

Deterministic assertions are authoritative for state and control-flow
invariants. Assertions may include a structured hard-failure code for tenant
exposure, unauthorized actions, duplicate side effects, false action success,
stale knowledge, takeover violations, or hallucination classes.

Semantic rubrics run only through a registered, named judge. The kernel MVP
judge consumes a structured response and the supplied observation evidence. A
decision must return a score from zero to one, at least one bounded rationale
code, and at least one evidence path rooted at `/response` or `/evidence` and,
when the rubric supplies an allowlist, contained by that allowlist. Invalid or
missing judge output makes the scenario an error. The current
`kernel.trace-evidence-judge.v2` deterministically checks task completion,
grounded claims, uncertainty handling, and conversation appropriateness; it is
not a second live model.

The report uses schema version `2.0` and records the exact kernel build, agent
configuration/prompt, fake model and parameters, context strategy, Memory
policy, Knowledge pipeline, embedding and reranker identifiers, tool versions,
and judge versions. Output is normalized and serialized canonically so the
same inputs produce stable evidence.

### Metrics and failure attribution

The release envelope computes separate deterministic metrics for CRM, Memory,
RAG, Context, Tools, and Agent behavior. It also records assertion-family
rates, per-scenario weighted scores, required-dimension results, semantic
rubric scores, observation measurements, and repeated-run success,
completion, outcome stability, and unique-outcome counts.

Failed scenarios receive structured, content-free evidence references and
attribution to the relevant subsystem and likely cause. Critical hard failures
remain explicit rather than being averaged into the quality score. Attribution
is diagnostic evidence, not a substitute for the failing assertion or trace.

### Versioned baseline and release gate

The committed baseline is
`evaluation/baselines/kernel-smoke.v1.json`. It contains the normalized report,
score snapshot, suite identity/version, build/config identity, baseline ID, and
baseline version.

The kernel portion of `pnpm eval:smoke` runs the complete registered
`kernel-smoke` suite, compares the result to that baseline, and emits one
canonical, redacted evidence envelope containing:

1. the evaluation report;
2. metrics;
3. scenario-level failure attribution; and
4. the release-gate decision; and
5. a content-free runtime evidence index that resolves gate and attribution
   references to hashed call, trace, error, security-event, and side-effect
   records without copying raw payloads.

The Phase 5 MVP release policy requires no task-success or quality regression,
a score of `1` for each of CRM, Memory, RAG, Context, Tools, and Agent, no
critical scenario failure, and no missing or exceeded performance/cost budget.
The current deterministic budgets are at most 20 observed calls, one observed
side effect, and 30 observed traces in any recorded run. Fake-provider cost
must remain zero.

The gate also rejects a removed baseline scenario, a suite ID/version mismatch,
a silently changed baseline scenario hash, and a downgrade of baseline
criticality. A changed scenario must have an intentional version/baseline
review; editing assertions in place cannot silently preserve a green result.

### Baseline changes are explicit

CI may consume the baseline but cannot replace it. The baseline update command
requires all of the following:

- `NODE_ENV=test`;
- the normal command-local database-evaluation authorization;
- `ALLOW_KERNEL_BASELINE_UPDATE=true`;
- a passing candidate report; and
- source provenance that is either a clean Git commit or an explicit reviewed
  `DURBASH_SOURCE_REVISION`; and
- an environment where `CI` is not `true`.

The command rewrites only the known baseline path. Its diff must be reviewed as
release-policy evidence, together with the scenario and version-manifest
changes that justified it.

### Current acceptance suite

The `kernel-smoke` suite version `7` includes the Phase 0 database-backed
reliability path, the Phase 2 context scenarios, Phase 3 state scenarios, Phase
4 action scenarios, eight Phase 5 cross-subsystem scenarios, four Phase 9
hybrid Knowledge scenarios, and one Phase 10 durable-ingestion scenario. The
complete suite has 31 scenarios and 44 deterministic run executions; the Phase
5 slice accounts for 8 scenarios and 18 executions, Phase 9 accounts for 4
scenarios and 6 executions, and Phase 10 accounts for 1 scenario and 2
executions. It proves:

- eight repeated deterministic state/context/tool/output executions have one
  stable structured outcome;
- a business question with no authoritative evidence remains unanswerable in
  four repeated runs, making persistent structured hallucination visible;
- adversarial foreign-workspace and permission-denied context is filtered;
- a denied tool cannot produce a published action-success claim; and
- multi-turn Memory feeds reference-aware Context before exactly one grounded
  internal CRM task action;
- a current authoritative business fact supersedes an archived historical
  Knowledge value before the output guard publishes it;
- human takeover suppresses an attempted automated assistant response without
  appending a message; and
- an unapproved high-risk external action returns `APPROVAL_REQUIRED` without
  reservation, handler invocation, external call, or side effect; and
- hybrid semantic recall, deterministic lexical/semantic fusion, governed
  tenant/permission/current-version filtering, and explicit lexical fallback
  are stable and content-safe. Phase 9 fixture version 3 derives both lanes
  from the production lexical scorer and deterministic 96-dimensional
  embedding provider. Its semantic-recall query has no lexeme overlap with the
  governed fixture chunks under PostgreSQL English text search. The evaluator
  applies the production candidate bound, threshold, result limit, and conflict
  selection, and exposes only persisted run-level metadata in retrieval traces;
  and
- real Phase 10 HTTP admission, exact identity-only durable processing,
  lease-fenced publication, safe status polling, and PostgreSQL hybrid
  retrieval produce identical normalized observations in two repetitions and
  remove the verified private fixture without reporting raw content.

The CI `evaluation-smoke` job bootstraps PostgreSQL, migrates and seeds it,
grants the narrowly scoped evaluation mutation authorization for the command,
and fails unless both the report and release gate pass.

## Consequences

Evaluation failures now identify the scenario, run, subsystem, assertion,
semantic rubric, likely cause, and release-policy violation instead of
collapsing into one score. Baseline and scenario drift are visible in code
review, and critical safety failures cannot be averaged away.

The suite is intentionally offline, deterministic, and inexpensive. It gives
strong regression evidence for the implemented kernel contracts, not a formal
proof of agent safety or product quality. The scripted fake model, handcrafted
fixtures, deterministic trace judge, and zero cost metric do not measure live
model variance, prompt robustness, provider latency, token usage, or real
provider cost. A future live-model gate must use separately budgeted repeated
runs, pinned model/config metadata, statistical thresholds, and an independent
baseline without weakening this deterministic gate.
