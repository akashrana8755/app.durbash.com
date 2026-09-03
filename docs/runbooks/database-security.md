# Database security verification

## Routine check

Start a clean local PostgreSQL 18 + pgvector service, apply migrations and seeds, then run both catalog and behavioral checks:

```bash
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
pnpm test:security
```

`db:audit` checks structural invariants such as forced RLS, tenant-table policies, object ownership, runtime grants, and role attributes. `test:security` exercises behavior through runtime credentials, including cross-workspace denial and transaction-local context cleanup. Both must pass; a correct catalog can still be used incorrectly by application code.

## Triage

### Migration cannot connect

Confirm PostgreSQL is healthy and that `MIGRATION_DATABASE_URL` uses `durbash_migrator`. The bootstrap superuser URL is separate and must not be supplied to the kernel runtime.

```bash
docker compose ps postgres
docker compose logs postgres
```

### Runtime sees no rows

RLS deliberately returns no tenant data until code starts a transaction and calls `platform.set_tenant_context` with the verified workspace/principal. Check the request transaction boundary; do not weaken the policy or use the migrator URL.

### Cross-tenant canary succeeds

Treat this as a release blocker and possible security incident. Preserve the failing test output, stop using the affected runtime build, and inspect:

1. whether the connection used `durbash_app`/`durbash_worker` rather than an owner or superuser;
2. whether the table has both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`;
3. whether the policy includes workspace checks in `USING` and `WITH CHECK`;
4. whether tenant context was set from verified auth inside the same transaction; and
5. whether an unsafe grant, role membership, or `BYPASSRLS` attribute was introduced.

Do not "fix" a failing isolation test by changing its expected result.

## Migration discipline

- Applied migration files are immutable; add a new numbered migration.
- Schema changes and privilege/policy changes ship together.
- New tenant tables use the `@tenant` catalog marker, carry `workspace_id`, and receive forced RLS before runtime grants.
- Run `pnpm db:audit` after every database change and in CI.
- Application and worker processes never receive `POSTGRES_ADMIN_URL` or `MIGRATION_DATABASE_URL`.
