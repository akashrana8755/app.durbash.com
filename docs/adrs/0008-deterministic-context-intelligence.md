# ADR 0008: Deterministic context intelligence

- Status: Accepted
- Date: 2026-08-31

## Context

The Phase 1 vertical slice assembled policy, configuration, recent messages,
CRM, memory, and knowledge with fixed source routing. The resulting package was
tenant-filtered, budgeted, and traceable, but every source was queried before
the context builder could decide whether it was relevant. CRM was projected as
one all-fields item, reference rewriting was specific to Sunday availability,
and ranking did not distinguish authority, freshness, or factual conflicts.

Phase 2 must choose context before loading optional sources, retain the
evidence for that choice, and degrade without inventing business facts.

## Decision

The kernel uses a versioned deterministic context planner before optional
retrieval.

1. The planner classifies a turn as `FAST` or `DEEP`. `FAST` is deliberately
   narrow and accepts only complete acknowledgement/continuation grammars. All
   business facts, actions, history requests, and ambiguous references default
   to `DEEP`.
2. A plan contains exact source routes, an exact CRM field allowlist, bounded
   Memory and Knowledge queries, reference-resolution evidence, rationale
   codes, and total/per-source budgets. Planning never grants a permission or
   authorizes a tool.
3. Mandatory policy, agent configuration, and recent conversation context are
   loaded first. Optional CRM, Memory, and Knowledge providers are invoked only
   when both the plan and the immutable worker permission snapshot allow them.
4. References are resolved only from explicit, workspace-scoped evidence. An
   explicit current-turn reference wins; otherwise a unique most-recent
   conversation reference may be used. Ambiguous or absent evidence remains
   unresolved and cannot enable an entity-specific action.
5. Candidates are ranked deterministically using relevance, authority,
   freshness, confidence, and planner priority. Exact semantic duplicates may
   collapse while retaining supporting provenance. Conflicting facts are
   retained or explicitly superseded only when a current authoritative value
   has strictly stronger authority than stale alternatives.
6. `FAST` and `DEEP` use fixed, versioned budget profiles bounded by the
   admitted AgentRun maximum. Required policy/control items fail explicitly if
   they do not fit; optional items receive stable exclusion reasons.
7. Context plans, resolutions, source usage, degradations, conflicts, ranking
   signals, selections, exclusions, and provenance are persisted. Trace APIs
   never return context content and redact source identifiers when the caller
   lacks the corresponding domain permission.
8. Phase 1 policy snapshots remain executable through a conservative legacy
   plan. Newly published agent configurations use context policy version 2.

## Consequences

- Trivial turns avoid Memory and Knowledge reads.
- Business turns load only the CRM fields and retrieval sources named by the
  plan.
- The same admitted input and source snapshots produce the same plan, ranking,
  budget decisions, and trace.
- An unavailable or denied optional source is visible as a degradation rather
  than being silently treated as reliable empty evidence.
- The Phase 2 planner remains rule-based. LLM planning, model-generated
  compression, embeddings, hybrid retrieval, generalized entity linking, and
  expanded action authorization remain outside this decision.

## Rejected alternatives

- **Load every source and filter afterward:** this cannot prove that denied or
  irrelevant data was excluded before exposure.
- **Use an LLM for every plan:** it adds latency and non-determinism to trivial
  turns without improving the MVP acceptance criteria.
- **Resolve ambiguous references by choosing the newest candidate:** recency
  alone is insufficient evidence when the highest-precedence tier contains
  multiple entities.
- **Silently prefer one conflicting source:** this hides uncertainty and can
  turn stale relationship memory into an unsupported business claim.
