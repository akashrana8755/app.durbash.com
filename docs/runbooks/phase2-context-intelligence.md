# Phase 2 context-intelligence runbook

## Purpose and boundary

Phase 2 adds deterministic context planning to the existing Phase 1 AgentRun.
It decides which context is needed before optional domain reads, builds a
ranked and budgeted package, and persists durable decisions whose trace API
projection is content-free. It does not add an LLM planner, embeddings, a new
tool permission, or a live model provider.

Context policy is selected by the immutable agent-configuration snapshot:

- `context_policy_version: 1` keeps the conservative Phase 1 context path.
- `context_policy_version: 2` enables the
  `phase2-context-plan-v1` deterministic planner.

The local Phase 2 seed publishes agent configuration version 4 and points both
seeded agents to policy 2. Policy 2 remains an opt-in per published agent
configuration; there is no process-wide Phase 2 flag. Admission copies the
active configuration ID and policy version into the AgentRun, so a later
configuration switch cannot change an already admitted run.

See
[ADR 0008](../adrs/0008-deterministic-context-intelligence.md) for the design
decision and the
[Phase 1 canonical-flow runbook](phase1-canonical-flow.md) for the end-to-end
conversation fixture. The accepted but not-yet-executable next slice is defined
by [ADR 0009](../adrs/0009-deterministic-state-intelligence.md) and the
[Phase 3 state-intelligence runbook](phase3-state-intelligence.md).

## Runtime flow

For a policy-2 run, the worker performs these operations in order:

1. Reattest the admitted agent configuration, limits, provider, tool registry,
   membership, and permission snapshot.
2. Load mandatory system policy, agent configuration, and bounded recent
   conversation context.
3. Normalize and rewrite the query, resolve only supported workspace-scoped
   references, and produce a versioned `FAST` or `DEEP` plan.
4. Remove denied or unavailable sources from the plan before their providers
   are invoked.
5. Load only the planned CRM fields and, when selected, query-filtered Memory
   and assigned Knowledge sources.
6. Rank, deduplicate, analyze conflicts, enforce per-source and total token
   budgets, and construct the model context.
7. Persist the plan, source-load decisions/usage, ranking decisions, provenance,
   conflicts, degradations, and token usage before model execution.

Planning selects evidence; it never grants permission or authorizes a tool.
Tool execution still passes the closed registry, argument schema, actor
permission, evidence, idempotency, and version-precondition checks.

## FAST and DEEP routing

| Path   | Selected for                                                                   | Optional reads                                                                                                           |
| ------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `FAST` | A strict complete acknowledgement or continuation such as `thanks` or `go on`  | Keeps required control/conversation context and CRM display identity; omits Memory and Knowledge.                        |
| `DEEP` | Every business fact, question, action, history request, or ambiguous reference | Selects an exact CRM field allowlist and enables Memory or Knowledge only when deterministic routing rules require them. |

Unknown wording defaults to `DEEP`. This intentionally favors sufficient
evidence over an optimistic fast-path classification.

The planner emits exact source routes, rationale codes, CRM field keys,
bounded retrieval queries, reference-resolution outcomes, and fixed
per-source budgets. CRM receives only the requested Phase 1 field keys. Memory
selects active, unexpired records by entity reference and normalized query
overlap. Knowledge searches only assigned, ready workspace knowledge bases and
records its retrieval evidence.

## Safety behavior

- An explicit current-turn reference wins. Otherwise, only a unique known or
  most-recent conversation reference can be substituted. Multiple candidates
  produce `REFERENCE_AMBIGUOUS`; no candidate produces
  `REFERENCE_UNRESOLVED`. Neither outcome permits the planner to invent an
  entity reference.
- Workspace and permission filtering happens before ranking, token estimation,
  conflict analysis, or model-context construction. A denied optional source
  is recorded as `SOURCE_PERMISSION_DENIED` and is not read.
- Source failures and partial results are explicit degradations. An empty or
  unavailable optional source is not treated as proof of a business fact.
- Equivalent evidence is deterministically merged while retaining supporting
  provenance. A current authoritative fact may supersede strictly weaker stale
  evidence. Competing evidence that does not meet that rule remains an
  `UNRESOLVED` conflict.
- Conflict traces contain normalized claim keys and SHA-256 value hashes, not
  raw claim values. The runtime must communicate uncertainty rather than
  silently choosing unsupported evidence.
- Required control context fails the build if it cannot fit its budget.
  Optional candidates receive stable exclusion reasons instead of overflowing
  the admitted AgentRun limit.

## Activate policy 2

Apply the schema and seed before admitting a policy-2 run:

```bash
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
```

Migration 0029 adds the durable trace fields. The seed creates published
configuration version 4 with `context_policy_version: 2` and activates it for
the two local agents. For any other agent, publish a new immutable
configuration containing policy version 2, then atomically move that agent's
`active_config_version_id` to the new snapshot. Never edit a published
configuration in place.

Confirm the active policy from a maintenance connection. Runtime API and
worker processes must never receive `MIGRATION_DATABASE_URL`.

```sql
BEGIN;
SET LOCAL ROLE durbash_owner;

SELECT agent.workspace_id,
       agent.agent_id,
       config.version AS active_config_version,
       config.config ->> 'context_policy_version' AS context_policy_version,
       config.agent_config_version_id
FROM agent.agents AS agent
JOIN agent.agent_config_versions AS config
  ON config.workspace_id = agent.workspace_id
 AND config.agent_id = agent.agent_id
 AND config.agent_config_version_id = agent.active_config_version_id
WHERE agent.status = 'ACTIVE'
ORDER BY agent.workspace_id, agent.agent_id;

COMMIT;
```

After activation, exercise both routes with fresh conversations:

1. Submit `Thanks` and expect a completed run whose first context build has
   `policy_version = 2`, `execution_path = FAST`, and planner version
   `phase2-context-plan-v1`. Its plan should omit Memory and Knowledge.
2. Submit the canonical budget-and-viewing request and expect `DEEP`, selective
   CRM fields, the relevant Memory/Knowledge routes, and the existing bounded
   tool sequence.

## Inspect the durable trace

Use the existing permission-projected endpoint:

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "$DURBASH_API/internal/agent-runs/$DURBASH_AGENT_RUN_ID/trace"
```

Each `contextBuilds` record exposes:

- `execution_path`, `planner_version`, and `policy_version`;
- bounded `plan_trace` and `resolution_trace` objects;
- `conflict_trace`, `degradations`, and per-source `source_usage`;
- `token_estimator_version`, selected token count, and package hash.

`contextItems` exposes selection state, exclusion reason, authority,
freshness, confidence, utility/ranking signals, deduplication identity, hashed
fact identity, supporting provenance, and conflict keys. It deliberately does
not expose the context content projection. Callers still need `agent:trace`;
CRM, Memory, and Knowledge identifiers and structured details are additionally
redacted unless the caller has that domain's read permission.

When debugging, verify all of these together:

- the build's numeric `policy_version`, which reflects the AgentRun snapshot;
- the build's `execution_path` and `planner_version`;
- each route's status and rationale rather than only `enabledSources`;
- `sourceLoads`, source usage, `degradations`, and unresolved conflicts;
- selected and excluded context-item decisions; and
- source/total token usage against the admitted maximum.

## Roll back to policy 1

Rollback is a configuration-pointer change, not a database downgrade.
Migration 0029 and existing Phase 2 trace rows stay in place.

1. Stop or pause new message admission if every subsequently observed run must
   use the same policy during the change.
2. Select the newest published configuration for the target agent whose
   `context_policy_version` is 1.
3. In one owner maintenance transaction, lock the agent row and move
   `active_config_version_id` and `current_config_version` to that snapshot;
   increment the agent row version.
4. Resume admissions and prove a newly admitted run snapshots policy 1 and
   records planner version `phase1-static-v1`.

The following maintenance statement performs steps 2 and 3 for one agent.
Replace the two values before running it and require exactly one returned row.

```sql
BEGIN;
SET LOCAL ROLE durbash_owner;

SELECT 1
FROM agent.agents
WHERE workspace_id = '<workspace-id>'::uuid
  AND agent_id = '<agent-id>'::uuid
FOR UPDATE;

WITH target AS (
    SELECT config.agent_config_version_id, config.version
    FROM agent.agent_config_versions AS config
    WHERE config.workspace_id = '<workspace-id>'::uuid
      AND config.agent_id = '<agent-id>'::uuid
      AND config.lifecycle_status = 'PUBLISHED'
      AND config.config ->> 'context_policy_version' = '1'
    ORDER BY config.version DESC
    LIMIT 1
)
UPDATE agent.agents AS agent
SET active_config_version_id = target.agent_config_version_id,
    current_config_version = target.version,
    version = agent.version + 1
FROM target
WHERE agent.workspace_id = '<workspace-id>'::uuid
  AND agent.agent_id = '<agent-id>'::uuid
RETURNING agent.active_config_version_id, agent.current_config_version;

COMMIT;
```

An in-flight or queued AgentRun keeps the configuration and policy captured at
admission. Drain or explicitly reconcile those runs if the rollback requires
uniform policy-1 behavior immediately. Do not delete policy-2 configuration
versions or rewrite historical AgentRuns. Re-running `pnpm db:seed` activates
the seeded policy-2 version again when the seeded agent was moved back to an
older version.

## Validation

Run the focused deterministic checks first:

```bash
pnpm --filter @durbash/context test:unit
pnpm --filter @durbash/crm test:unit
pnpm --filter @durbash/memory test:unit
pnpm --filter @durbash/knowledge test:unit
pnpm --filter @durbash/kernel test:unit
```

With the local database migrated, seeded, and audited, run the integrated
security and evaluation gates:

```bash
pnpm test:integration
pnpm test:security
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:smoke
```

The Phase 2 scenario set covers FAST routing, reference resolution, source
permission denial, authoritative conflict resolution, no-evidence degradation,
and token-budget pressure. Finish with the repository gates:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm build
```

Never persist `ALLOW_KERNEL_EVALUATION_MUTATIONS=true` in `.env`.

## Troubleshooting

| Symptom                                  | Check                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New runs still record policy 1           | Inspect the active immutable agent configuration. A process restart does not change the pointer, and existing runs keep their admitted snapshot.        |
| An acknowledgement uses `DEEP`           | FAST accepts only the closed acknowledgement/continuation grammar after normalization. Unknown or business-bearing text intentionally defaults to DEEP. |
| Memory or Knowledge was not queried      | Inspect the source route. `PLANNER_OMITTED`, `SOURCE_PERMISSION_DENIED`, and `SOURCE_UNAVAILABLE` are distinct outcomes.                                |
| A CRM field is missing                   | Inspect `routes[].crmFields`. Phase 2 does not fall back to an all-fields CRM read.                                                                     |
| A property reference was not substituted | Inspect `resolution_trace` for unresolved or multiple highest-precedence candidates. Do not repair this by selecting an arbitrary reference.            |
| No authoritative answer is produced      | Inspect degradations and conflicts. Missing or competing evidence must remain explicit; do not weaken the evidence gate.                                |
| Context exists but is absent from trace  | This is intentional. The trace records bounded decisions, hashes, and provenance metadata, never the model-facing content.                              |
| Trace source details are redacted        | The caller has `agent:trace` but lacks the corresponding `crm:read`, `memory:read`, or `knowledge:read` permission.                                     |
| A required item exceeds its budget       | Treat it as a policy/configuration error. Increase the admitted budget deliberately or reduce required control content; do not silently drop the item.  |
