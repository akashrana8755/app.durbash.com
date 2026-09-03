# ADR 0004: Layered test and evaluation gates

- Status: Accepted
- Date: 2026-08-31

## Context

Conventional tests can prove deterministic invariants but cannot alone measure agent behavior. End-to-end output comparisons are also insufficient: a plausible response can hide an unauthorized read, unsupported CRM write, or incorrect tool call.

## Decision

CI has independent, diagnosable gates:

1. **Static:** formatting, linting, architecture rules, type checking, and production builds.
2. **Unit:** domain invariants, contracts, canonicalization, and pure policies with deterministic clocks/IDs.
3. **Database security:** migrations, seeds, catalog audit, privileges, forced RLS, and cross-tenant canaries on PostgreSQL with pgvector.
4. **API integration:** real HTTP/auth/transaction/repository behavior against PostgreSQL.
5. **Evaluation smoke:** a small deterministic scenario set using fake providers and normalized traces.
6. **Harness E2E:** browser verification of public health and Bearer-token handling with intercepted deterministic APIs.
7. **Security hygiene:** committed-secret scanning and production-dependency audit.

Evaluation scenarios are versioned data: initial state, conversation input, allowed/required actions, forbidden behavior, expected state, and rubric. Assertions inspect the final answer and the trace: selected context, tool name/version/arguments, state mutation, authorization, idempotency, and terminal status. IDs, timestamps, order-insensitive collections, and provider-specific noise are normalized before snapshots.

Security, authorization, cross-tenant isolation, and forbidden-side-effect failures are critical gates; aggregate quality scores cannot average them away. Flaky tests are fixed or explicitly quarantined with an owner and expiry, never silently retried until green.

The Phase 0 smoke set includes a `kernel.phase0.v1` adapter scenario that runs
the real authenticated HTTP command, replay, changed-payload conflict, tenant
read, one-shot worker dispatch, and pre/post database inspection path. It uses
the dedicated evaluation tenant, a private per-run idempotency key, and exact-ID
worker claims, so unrelated queued work is never claimed. Cleanup first locks
and verifies the complete request-hash/job/event/audit/inbox ownership graph,
then deletes exact primary keys in one transaction. The mutating adapter
requires a test environment, application, worker, migration, and evaluation
URLs with their exact database roles, one canonical loopback host and explicit
port, and command-local authorization. It validates this topology before opening a connection and
asserts exactly one idempotency record, job, outbox event, audit event, and
inbox receipt with consistent trace attribution. Synthetic foundation
scenarios remain runner/canonicalization self-tests.

Phase 5 promotes the smoke suite into versioned release evidence as specified
by [ADR 0011](0011-evaluation-as-release-evidence.md). The complete Phase 0-5
kernel suite now emits a normalized report, separate CRM/Memory/RAG/Context/
Tools/Agent metrics, repeated-run statistics, scenario-level failure
attribution, and a release-gate comparison against the committed baseline.
Scenario hashes, suite identity/version, exact build/config/model/policy/tool/
judge metadata, criticality, score thresholds, and performance/cost budgets are
part of the decision. CI may consume but cannot update the baseline.

## Consequences

CI costs more than one undifferentiated test command, but failures identify the
broken layer. The Phase 5 MVP remains deterministic and offline-capable through
the scripted fake model and trace-evidence judge. Real-model statistical
evaluation remains a later, separately budgeted gate; deterministic repeated
runs must not be presented as evidence of live-model variance.
