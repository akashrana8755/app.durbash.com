# ADR 0005: Phase 0 security boundaries

- Status: Accepted
- Date: 2026-08-31

## Context

The kernel handles tenant state and will eventually execute business actions. Phase 0 is a developer foundation, not a production identity or network perimeter, but insecure defaults would become embedded dependencies.

## Decision

- Authentication is local development JWT only. Tokens require the configured issuer, audience, signature, expiry, subject, principal, and workspace membership. The secret is local/CI-only and never committed.
- Authorization and tenant scope are server decisions. User text, RAG content, model output, tool arguments, and browser fields cannot grant access or select a workspace.
- `/health/live` and `/health/ready` are public and disclose only coarse status. `/internal/*` routes require Bearer authentication and do not exist unless `INTERNAL_HARNESS_ENABLED=true`.
- The browser harness is an internal developer tool. A custom token may be stored in local storage for convenience; production credentials must never be used there. No token is logged or placed in a URL.
- Database runtime, worker, migrator, and owner capabilities are separate. Runtime paths use forced RLS and least privilege.
- Model/provider output and all inbound payloads are untrusted. Validate schemas, identifiers, state transitions, tool permission, and risk before execution. Phase 0 uses deterministic fake providers only.
- Logs and errors are structured and redacted. Secrets, full tokens, raw credentials, and sensitive payloads are excluded. Audit events are append-only and attributable.
- Dependencies are locked; CI scans committed history for secrets and audits production packages. Local `.env` files remain ignored.

## Deferred before production

Production OIDC/SSO, key rotation and managed secrets, TLS/ingress policy, abuse/rate controls, approval workflows for risky tools, retention/deletion policy, backup/restore drills, supply-chain provenance, and external penetration testing require separate acceptance. Enabling the Phase 0 API on a public network is unsupported.

## Consequences

Local development remains convenient without presenting dev JWTs as a production design. Internal endpoints and harness behavior fail closed when their explicit flag or valid token is absent.
