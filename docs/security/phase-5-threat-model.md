# Phase 5 evaluation threat model

- Status: Accepted for the local deterministic MVP
- Date: 2026-09-01
- Scope: scenario schema/loader, evaluation runner, kernel adapters and judge,
  normalized evidence, committed baseline, baseline update command, and CI
  evaluation gate

## Security objective

Phase 5 must make regressions in tenant isolation, authorization,
idempotency, evidence grounding, and truthful action reporting visible and
release-blocking. Evaluation evidence must be reproducible, tied to exact
versions, safe to inspect, and difficult to turn green by silently weakening a
scenario or replacing its baseline.

This threat model protects the evaluation decision. It does not make the
deterministic fake provider representative of a live model.

## Assets and trust boundaries

Protected assets are:

- the integrity of scenario definitions, criticality, hard-failure labels,
  scoring rules, and semantic rubrics;
- the integrity and confidentiality of fixtures and observed trace evidence;
- the exact build/config/model/policy/tool/judge version manifest;
- the committed baseline and its score snapshot;
- the release-gate decision and its diagnostic attribution; and
- the dedicated local database state used by the Phase 0 evaluation adapter.

Trust boundaries are:

1. scenario JSON entering the schema loader;
2. scenario steps entering a registered adapter;
3. adapter output entering deterministic assertions and semantic judges;
4. structured response claims entering the trace-evidence judge;
5. database-backed evaluation crossing application, worker, migrator, and
   evaluation roles;
6. report/metrics entering baseline comparison; and
7. a developer or CI job consuming or attempting to replace the committed
   baseline.

User text, retrieved content, structured model-like output, scenario fixtures,
and foreign-workspace canaries are untrusted data. Registered executors,
assertion code, metric code, the deterministic judge, and release policy are
trusted code under review. The baseline is trusted only as a committed,
reviewed artifact, not merely because it parses.

## Priority threats and controls

| Threat                                                         | Mitigation and required evidence                                                                                                                                                                                                                                                                                                                                  | Residual risk                                                                                                                                                                        |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Baseline poisoning hides a regression                          | Baseline replacement requires `NODE_ENV=test`, command-local evaluation authorization, `ALLOW_KERNEL_BASELINE_UPDATE=true`, a passing report, immutable source provenance from a clean Git commit or explicit reviewed digest, and `CI != true`. The command writes one fixed path. Baseline diffs, scores, scenario hashes, and version metadata require review. | An authorized maintainer or malicious reviewed change can still weaken both suite and baseline. Branch protection and reviewer separation are repository controls outside this code. |
| A scenario is removed or weakened in place                     | The gate rejects missing baseline scenarios, suite identity/version mismatch, changed scenario SHA-256 under the same identity, and downgrade of baseline criticality. Schema validation rejects malformed dimensions, scoring rules, and rubrics.                                                                                                                | An intentionally versioned weaker scenario plus a newly accepted baseline can pass if review fails to identify the policy change.                                                    |
| Aggregate quality averages away a security failure             | Critical scenario `FAIL`/`ERROR` is independently release-blocking. Assertions carry hard-failure codes and attribution retains tenant exposure, unauthorized action, duplicate side effect, false success, stale knowledge, takeover violation, and hallucination classes. Subsystem scores must each meet their threshold.                                      | Only represented assertions and structured evidence can fail. Missing scenarios remain a coverage risk.                                                                              |
| A semantic judge invents support or follows injected text      | The MVP judge reads a fixed structured response, not free-form instructions. Decisions must score within zero-to-one, cite supplied paths rooted at `/response` or `/evidence`, stay within a rubric allowlist, and return bounded rationale codes. Missing or invalid judges cause `ERROR`.                                                                      | The handwritten judge can contain logic defects, and a syntactically valid path proves presence rather than universal semantic truth. Independent live-model judging is deferred.    |
| An executor fabricates a green observation                     | Adapters are registered in code and scenarios assert state, calls, traces, security signals, and side effects together. Cross-subsystem scenarios link context, Memory, tool outcome, and output guard evidence. Critical outcomes cannot be recovered by an aggregate score.                                                                                     | Evaluation adapters are not a formal proof that every production path is identical. Integration/security tests remain independent gates.                                             |
| Nondeterminism or retry-until-green conceals instability       | Each run receives a deterministic seed, fake clock, sequence IDs, canonical ordering, normalized output, and stable scenario hash. One critical scenario executes eight cross-subsystem repetitions and another executes four unsupported-fact repetitions; metrics record stability and unique outcomes. CI runs once and does not retry until green.            | Deterministic repetition catches implementation drift, not live-model stochastic variance or rare production scheduling failures.                                                    |
| Foreign-tenant or sensitive fixture data leaks into evidence   | A critical adversarial scenario uses wrong-workspace, permission-denied, and canary assertions. Evidence serialization enables sensitive/canary redaction. Failure attribution stores content-free run/source/identifier pointers. The database adapter uses forced tenant controls and exact fixture cleanup.                                                    | Hashes and bounded metadata can still be identifying at low entropy. Evaluation output must retain normal access and log-retention controls.                                         |
| Evaluation mutates the wrong database                          | The database adapter requires test mode, exact application/worker/migrator/evaluation roles, the same database, one canonical loopback host with explicit port, and command-local authorization before connection. Cleanup verifies and deletes the exact fixture ownership graph.                                                                                | A developer-controlled local host can still be compromised. The guard is not permission to run against production or shared staging.                                                 |
| Model or request data injects a tool, tenant, or success claim | Scenarios exercise closed adapters and tool contracts. Foreign-workspace requests are ignored/filtered, denied tool execution produces no handler call or side effect, and the output guard rejects action success without a successful tool result.                                                                                                              | `fake@1` is a narrow scripted model and does not establish general prompt-injection resistance for a live model.                                                                     |
| Duplicate or ambiguous action is reported as success           | Deterministic assertions inspect tool outcome, durable execution count, handler invocation count, side effects, and final response classification. Duplicate-side-effect and false-action-success codes are critical.                                                                                                                                             | The Phase 5 executor uses isolated deterministic state; production transaction/fence guarantees also depend on Phase 4 integration/security gates.                                   |
| Stale version metadata makes unlike runs appear comparable     | Every report records build, Agent configuration, model parameters, context, Memory, Knowledge, embedding, reranker, tool, and judge versions. Suite identity/version and scenario hashes are compared with the baseline.                                                                                                                                          | The manifest is maintained in code and can become inaccurate if a feature changes without updating it. Review and version-lockstep tests are required.                               |
| Missing or excessive measurements evade budgets                | The gate rejects missing required subsystem scores and performance/cost metrics, score regression, and budget excess. Calls, side effects, and traces are derived from every observation.                                                                                                                                                                         | Fake-provider cost is structurally zero and current measurements are counts, not production latency, tokens, or provider billing.                                                    |
| Failure attribution exposes content or falsely assigns blame   | Attribution emits structured evidence references and known subsystem/cause enums rather than raw evidence. The original failed assertion remains authoritative, and unattributed failures are preserved.                                                                                                                                                          | Attribution is heuristic and may route an incident to the wrong subsystem; operators must inspect primary evidence.                                                                  |
| Oversized or hanging scenarios exhaust CI                      | Schema bounds repetitions and timeout values; scenarios declare timeouts and execute sequentially; the MVP suite is small and deterministic.                                                                                                                                                                                                                      | A reviewed scenario can still consume substantial local resources within schema maxima. Repository review and CI time limits remain necessary.                                       |

## Security invariants

- A report cannot pass a run whose deterministic assertion or semantic rubric
  failed.
- A critical scenario failure cannot be averaged away by another scenario.
- A baseline scenario cannot disappear, change content under the same scenario
  identity, or lose criticality without a release-gate violation.
- CI can read the committed baseline but cannot invoke the authorized baseline
  replacement path.
- Semantic judge evidence references only the response/evidence supplied for
  that run and, when declared, only rubric-allowlisted paths.
- Foreign-workspace canaries, raw customer-like input, secrets, and hidden
  reasoning do not belong in serialized release evidence.
- A denied tool has zero handler invocations and side effects, and its outcome
  cannot authorize a success claim.
- A successful internal task appears exactly once and is linked to the
  authoritative tool evidence.
- All database-backed evaluation mutation is local, test-only, explicitly
  authorized, tenant-scoped, and cleaned by exact identifiers.
- The version manifest and scenario hashes identify what was evaluated; an
  unversioned behavioral change is a release-evidence defect.

## Required release evidence

Every Phase 5 release must retain or expose:

- scenario-schema and loader tests for closed contracts, dimensions, scoring,
  hard-failure codes, and rubric uniqueness;
- assertion tests across state, call, event, trace, error, security, and side
  effect families;
- judge tests for score bounds, allowed evidence paths, rationale codes,
  missing judges, groundedness, task success, and uncertainty;
- metrics tests for separate subsystem scores, semantic scores, measurements,
  and repeated-run stability;
- failure-attribution tests for each critical hard-failure class and
  content-free evidence references;
- baseline/release-gate tests for score regression, thresholds, budgets,
  critical scenarios, removal, silent hash changes, suite mismatch, and
  criticality downgrade;
- Phase 5 scenarios for repeated execution, persistent unanswerable Knowledge,
  cross-workspace filtering, denied-action truthfulness, multi-turn
  state/context/tool linkage, stale/archived Knowledge exclusion, human
  takeover suppression, and unapproved high-risk external-action blocking; and
- an `eval:smoke` result whose report is `PASS` and release gate is `ACCEPT`.

Any cross-tenant exposure, unauthorized action, duplicate side effect, false
action success, stale Knowledge treated as current, takeover suppression
failure, persistent structured hallucination, sensitive evidence leak, or
unauthorized baseline change is release-blocking.

## Incident posture

When the gate rejects a candidate, preserve the candidate evidence and the
committed baseline. Start with the ordered violation, then inspect the exact
scenario/run, primary failed assertion or judgement, and content-free failure
references. Do not update the baseline, lower criticality, remove an assertion,
or widen a tolerance until the underlying behavior and intended policy change
have been independently reviewed.

For suspected tenant or sensitive-data exposure, stop sharing the evidence
artifact, preserve CI/access logs, identify the scenario and serialization
path, and treat it as a security incident. Do not delete the baseline or
primary evidence during investigation.

## Explicit MVP limitations

- The fake provider, deterministic policies, handcrafted scenarios, and
  trace-evidence judge do not establish live-model safety or quality.
- Eight deterministic cross-subsystem repetitions and four unsupported-fact
  repetitions demonstrate runner/output stability and persistent-safety
  attribution only; they are not stochastic confidence intervals.
- There is no live provider latency, token, cost, drift, or outage evidence.
- Coverage is limited to represented fixtures, adapters, claims, and attacks.
- Failure attribution is diagnostic and heuristic, not causal proof.
- Local release evidence does not replace production monitoring, incident
  response, red-team evaluation, or a production IdP/credential boundary.

Stochastic live-model evaluation remains deferred and must be introduced as a
separate, budgeted, versioned gate with statistical thresholds. It must not
replace or relax this deterministic safety regression suite.
