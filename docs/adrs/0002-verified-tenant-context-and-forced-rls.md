# ADR 0002: Verified tenant context and forced PostgreSQL RLS

- Status: Accepted
- Date: 2026-08-31

## Context

Every major kernel entity is workspace-owned. Application filters alone are too easy to omit, especially in future tools, jobs, and retrieval code. Connection pooling also makes session-scoped tenant state hazardous.

## Decision

Tenant identity comes only from verified server-side authentication and active membership. A workspace ID supplied in a URL, header, query, form, tool argument, or harness control is never authority.

For every tenant operation:

1. Verify the token and resolve the principal plus active workspace membership.
2. Begin a database transaction using the runtime role.
3. Call `platform.set_tenant_context(workspace_id, principal_id)` before any tenant query.
4. Execute all reads/writes through that transaction.
5. Commit or roll back. The transaction-local settings disappear before the pooled connection is reused.

Tenant tables carry `workspace_id`, use workspace-leading keys/indexes where relevant, and use composite foreign keys when referencing another tenant record. PostgreSQL RLS is enabled and forced. Runtime and worker roles are `NOBYPASSRLS`, do not own application objects, and cannot assume the owner role. Policies use both `USING` and `WITH CHECK` so reads and writes fail closed.

Public liveness/readiness probes do not establish tenant context and return no tenant data. Protected internal endpoints derive scope from the Bearer token exactly like production-facing application endpoints.

## Verification

Database security tests must prove:

- no context returns no tenant rows;
- workspace A cannot read, insert, update, or delete workspace B records;
- switching transactions on one pooled connection does not retain the prior workspace;
- runtime roles cannot disable RLS, assume ownership, or write append-only records incorrectly; and
- the catalog audit rejects a tenant table without forced RLS or an unsafe privilege.

## Consequences

Repositories must accept a transaction-scoped context rather than an unconstrained pool. Administrative maintenance uses an explicit privileged path; application code never falls back to it.
