# Database backup and restore

Run `./backup.sh` from this deployment directory. It reads the adjacent `.env` (or an environment-file path passed as its first argument), dumps the isolated PostgreSQL database, reads the entire archive to check it, and writes a SHA-256 checksum. Files are private to the operating-system user running the command. Only matching database backups older than the configured retention are removed, and only after a new backup succeeds.

Optional settings in the trusted, shell-compatible deployment environment file:

```sh
DURBASH_BACKUP_DIR=/var/backups/durbash-loan
DURBASH_BACKUP_RETENTION_DAYS=14
```

The archive includes all workspace rows, schema, migration ledger, ownership, and grants. Database-role passwords are not included: retain the deployment environment separately in a secure location. Document records contain metadata; this application does not yet store uploaded document file bytes. Copy completed archives and their checksums to storage outside the VPS for recovery if the VPS disk is lost.

Restore into a **new, empty database** first. The commands below use the existing isolated PostgreSQL container and never drop or clean the live database. Run them as the deployment operator, replacing the archive path and choosing a new database name:

```sh
set -euo pipefail
set -a
source .env
set +a
dc() { docker compose --project-name durbash-loan --env-file .env --file compose.yaml "$@"; }

archive=/var/backups/durbash-loan/REPLACE_WITH_BACKUP.dump
restore_db=durbash_restore_check
(cd "$(dirname "$archive")" && sha256sum --check "$(basename "$archive").sha256")
dc exec -T postgres createdb --no-password --username "$POSTGRES_USER" \
  --owner durbash_owner "$restore_db"
dc exec -T postgres psql -X --no-password --username "$POSTGRES_USER" \
  --dbname "$restore_db" --set ON_ERROR_STOP=1 --set restore_db="$restore_db" <<'SQL'
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'restore_db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO durbash_migrator, durbash_app, durbash_worker', :'restore_db') \gexec
SQL
dc exec -T postgres pg_restore --no-password --username "$POSTGRES_USER" \
  --dbname "$restore_db" --exit-on-error --single-transaction < "$archive"
dc exec -T postgres psql -X --no-password --username "$POSTGRES_USER" \
  --dbname "$restore_db" --set ON_ERROR_STOP=1 <<'SQL'
SELECT max(version) AS schema_version FROM platform.schema_migrations;
SELECT count(*) AS workspaces FROM loan.workspaces;
SQL
```

On a replacement VPS, initialize an empty PostgreSQL 18 cluster with pgvector using the checked-in role/extension bootstrap before restoring. The role names must match those in the archive. Do not run development seeds or initialize application tables in the restore target: `pg_restore` creates them.

Run the checked-in `database/security/catalog-audit.sql` against the restored database as `durbash_migrator`, then verify the loan UI can load representative records using a separately configured API instance. A successful archive read or checksum is not a substitute for this restore test. If the archive predates the deployed schema, run the normal migrator against the restored database before starting that API version.

For an actual cutover, stop writes, retain the current volume and a final backup, point the API's `DATABASE_URL` at the verified restored database, and restart the API. Point `MIGRATION_DATABASE_URL` at the same database for subsequent migrations. Database-role secrets must remain consistent with the new cluster. Keep the original database until the restored application has been accepted.
