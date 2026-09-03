# Phase 0 threat model

## Scope and assets

Phase 0 protects workspace membership, agent configuration, reliability records, audit history, development JWT secrets, and database credentials. It covers the kernel API, internal harness, PostgreSQL roles/RLS, migrations, seeds, workers, and deterministic evaluation. It does not claim production internet readiness.

## Trust boundaries

1. Browser/HTTP input to the kernel API.
2. Verified identity and membership to tenant-scoped application services.
3. Application/worker roles to PostgreSQL forced RLS.
4. Agent/model output to deterministic domain tools.
5. Business transaction to outbox/job workers and future providers.
6. Source/dependency inputs to CI and local execution.

All data crossing these boundaries is untrusted until validated at the receiving boundary.

## Priority threats and Phase 0 controls

| Threat                                   | Control and verification                                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Client selects another workspace         | Ignore client tenant selectors; derive context from verified token + active membership; cross-tenant API tests. |
| Query omits tenant filter                | Transaction-local tenant context plus forced RLS; catalog audit and behavioral canaries.                        |
| Pooled connection leaks prior tenant     | `set_config(..., true)` inside every transaction; connection-reuse security test.                               |
| Runtime bypasses RLS                     | Separate `NOBYPASSRLS` non-owner roles; no owner membership; privilege audit.                                   |
| Model/prompt injection grants capability | Server-side tool registry, schema validation, authorization, and risk policy; model/RAG text is never policy.   |
| Retry duplicates a side effect           | Stable idempotency key, request fingerprint, inbox/outbox dedupe, provider reconciliation.                      |
| Crash loses an event or job              | State plus outbox/job row commit atomically; lease expiry and bounded retry.                                    |
| Internal diagnostics expose tenant data  | Explicit enable flag, Bearer auth, token-derived scope, coarse public probes.                                   |
| Token/secret leaks in logs or Git        | Structured redaction, ignored `.env`, secret scan, password-style token input, no URL tokens.                   |
| Dependency compromise                    | Locked installs, production dependency audit, minimal provider surface.                                         |
| Audit history is rewritten               | Append-only privileges, forced RLS, attribution and correlation fields.                                         |

## Security invariants

- No authenticated tenant operation occurs outside a transaction-scoped actor/workspace context.
- No runtime process connects as superuser, owner, or migrator.
- No protected endpoint trusts workspace identity from request data other than verified auth.
- No side-effecting action executes solely because a model, document, or user message requested it.
- No critical authorization or isolation failure can be averaged away by an evaluation score.

## Explicit limitations

Development JWTs use a shared local secret and the custom harness token can live in browser local storage. There is no production IdP, secret manager, edge TLS policy, rate limiting, approval workflow, backup/restore proof, or public-network hardening in Phase 0. Use fake providers and local/CI credentials only.

## Release evidence

A Phase 0 change is acceptable only when static checks, unit tests, database audit/security tests, API integration, deterministic evaluation smoke, harness E2E, and secret/dependency hygiene pass. Any cross-tenant access, auth bypass, credential exposure, or duplicate side effect is a blocking failure.
