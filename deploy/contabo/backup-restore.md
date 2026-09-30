# Backup policy and recovery

## Selected hosting-provider backups

The owner reports that the hosting provider performs daily backups and has chosen to keep that arrangement without adding another backup service or destination. During the approved deployment, select `DURBASH_BACKUP_MODE=provider_managed`. Both preflight and monitoring will identify backups as externally managed and unverified; they do not query or verify the provider's backup service.

This mode does not require local encrypted backup artifacts, an age recovery recipient or an offsite upload hook. Monitoring still checks the application filesystem's free space, service health, queues and alert delivery setup. The mode affects preflight and monitoring only: it does not change provider settings or enable/disable an existing backup timer. Do not install the application backup timer for a provider-only deployment. Directly invoking `backup.sh` still runs the application backup procedure below and requires its prerequisites.

Before relying on recovery for real customer data, record the existing provider service's actual coverage of PostgreSQL data, private applicant/Library files (including pending simulator uploads) and protected configuration/wrapping keys, retention, latest successful backup, and restore procedure. Rehearse recovery into isolated targets and verify database integrity, matching document bytes, staff access and saved credential decryption without live sending. Provider account access and recovery evidence remain pending; the reported daily schedule alone does not prove recoverability. This acceptance uses the selected provider service and does not require a new backup destination.

## Retained application-managed backup option

Omitting `DURBASH_BACKUP_MODE` preserves `application` mode; setting it explicitly to `application` selects the same policy. Any other value fails validation. The rest of this document describes this optional application-managed procedure.

`backup.sh` creates a complete version-2 recovery bundle. It never stops or restarts the application, changes the database, or sends anything off-server unless an operator has configured an offsite hook. The application backup systemd timer invokes this same script.

**Prerequisites when selecting application-managed backups:** install the prerequisites, configure a recovery public key, provision private storage, run and restore a complete backup, and configure an independently verified offsite destination. Local application backups alone do not survive VPS loss. These prerequisites do not apply to the selected provider-managed mode.

## Installation and protected settings

Install Python 3.9 or newer, `age`, and Docker Compose on the Linux deployment host. Copy `backup.sh`, `backup.py`, `backup-file-references.sql`, and `compose.yaml` into `/opt/durbash-loan`; keep the scripts root-owned. The restore helper uses only Python's standard library. The Linux timer remains at 03:20 UTC with a randomized delay; do not enable it until a manual backup and recovery rehearsal succeed.

On a **separate trusted recovery machine**, use `age-keygen` to create a recovery identity. Store its private identity outside the VPS and the backup destination, with an independently protected recovery copy. Put only its public `age1…` recipient into server configuration. Never put the recovery private identity in `.env`, this repository, the backup bundle, or chat. Losing that identity makes encrypted backups unrecoverable. Key rotation requires retaining identities needed for older backups.

The trusted, shell-compatible `/opt/durbash-loan/.env` must be a regular mode-0600 file without symlink components. It contains the actual database passwords, staff/OIDC configuration, and stable AI/WhatsApp wrapping keys; the helper encrypts an exact separate copy as `config.env.age`. The database contains the corresponding encrypted provider credentials. Preserve both encrypted artifacts and the independent recovery identity. Any future configuration moved into external secret files needs its own recovery coverage before using this procedure.

```sh
DURBASH_BACKUP_MODE=application
DURBASH_BACKUP_DIR=/var/backups/durbash-loan
DURBASH_BACKUP_RETENTION_DAYS=14
DURBASH_BACKUP_AGE_RECIPIENT=age1REPLACE_WITH_RECOVERY_PUBLIC_RECIPIENT
# Host path corresponding to the Compose /data/loan-private bind mount:
DURBASH_BACKUP_PRIVATE_FILES_DIR=/opt/durbash-loan/private-files
# Optional until an offsite destination and hook have been provisioned:
# DURBASH_BACKUP_OFFSITE_HOOK=/opt/durbash-loan/upload-encrypted-backup
```

Create the backup directory with mode 0700 and the private-files directory with mode 0700 and ownership matching the API container user. Do not make directories world-readable to resolve a permission failure. Backup and private-file directories must be separate, absolute, nonsymlink paths. A missing file directory fails even before document workflows are enabled; provision an empty private directory for that case.

Allow sufficient free disk space for the original private files, their staging copy, the uncompressed staging tar, the database dump, and the final encrypted bundle. Temporary plaintext is confined to a mode-0700 directory and removed on normal success/failure; `.incomplete-*` directories left by a power loss or SIGKILL contain private data and must be handled as such. They are never treated as completed backups. Do not manually remove one while its backup process holds the lock.

Run from the deployment directory:

```sh
./backup.sh
# An alternative protected .env path can be passed as the sole argument.
```

The script takes a nonblocking filesystem lock, exports a read-only inventory of committed applicant/Library and staged simulator-upload file references, completes and reads the entire custom-format PostgreSQL dump, validates the staged files against that inventory, encrypts the data and configuration, writes SHA-256 checksums, and atomically publishes a directory:

```text
<database>_v2_<UTCtimestamp>_<random-id>/
  backup.tar.age          # database.dump, private-files/, internal content manifest
  config.env.age          # exact protected deployment configuration, encrypted separately
  SHA256SUMS              # checksums of the two encrypted files
  COMPLETED.json          # formatVersion=2, completedAt, database, offsiteConfigured
  OFFSITE_CONFIRMED.json  # present only after the configured hook exits successfully
```

The completion marker is published only with the complete encrypted artifacts. All local files are mode 0600; directories are mode 0700. Logs contain no environment contents, document names, provider keys, command error output, or hook output. A missing prerequisite, corrupt file, failed dump/encryption, or failed offsite hook returns a nonzero exit code. Concurrent invocation fails before making a dump.

Retention applies only to expired version-2 directories for this database, after a fresh complete backup and any configured offsite hook succeed. Existing `.dump` and `.dump.sha256` backups are preserved indefinitely; decide their retention separately after a successful new-format recovery test. An offsite failure retains the new complete local bundle and all older bundles. It does not create `OFFSITE_CONFIRMED.json`.

## Online snapshot consistency

The ordering is intentional: **export committed file references, finish the PostgreSQL snapshot, then copy private files and validate the inventory against that staged copy**. The inventory uses the checked-in reference SELECT inside an explicit read-only transaction. Every inventoried path must exist in staging with the recorded byte count and digest before a completion marker is published or older backups can expire. A missing previously committed binary now fails the backup even when all remaining files have valid hashes.

The inventory and dump use separate read snapshots. This relies on the existing immutable-file contract: both applicant and Library storage publish an immutable `<UUID>-<SHA256>.bin` atomically before committing its database reference, and the application never overwrites or garbage-collects published files. New references committed after inventory collection have already-published bytes that the full traversal copies after the dump finishes. Files committed later can be copied too; extra bytes do not invalidate the earlier database snapshot. Unfinished `<UUID>-<UUID>.tmp` uploads are omitted, and every copied binary must match its digest-bearing filename. The final restore check still queries the restored database itself, so it verifies the exact dump rather than treating the earlier inventory as an exhaustive dump manifest.

This guarantee requires the existing write-before-metadata, immutable-file contract and **no file deletion, garbage collection, external rewrite, manual storage cleanup, configuration/key rotation, or schema migration during backup**. The backup checks configuration stability and aborts if it changes. A future file GC mechanism must coordinate with this backup lock or use a different snapshot protocol. For a maintenance operation that breaks these assumptions, an operator must separately quiesce writers first; the backup script never assumes permission to stop a running app.

PostgreSQL `pg_restore --file=/dev/null` and SHA-256 verification detect archive corruption but are not database restore acceptance. A full rehearsal below must also prove that every restored database reference has matching private bytes.

## Optional offsite hook

`DURBASH_BACKUP_OFFSITE_HOOK` is an absolute executable path. The helper invokes it once with the **completed encrypted bundle directory as its sole argument**, using a minimal environment containing only a standard `PATH`. Database/provider secrets exported from `.env` are not inherited. Hook stdout/stderr are suppressed because storage tools can disclose credentials in errors. Configure any destination credentials in the hook's own protected server configuration, not arguments or log messages.

The operator-owned hook must upload **all four required files** to separate storage, verify their remote sizes and checksums, apply the remote retention/access policy, and exit zero only when the remote copy is recoverable. It must not upload staging directories, plaintext `.env`, or the recovery private identity. `OFFSITE_CONFIRMED.json` means only that this configured hook reported success; the recovery rehearsal must fetch a copy from the destination and prove decryption and restore. Before that, offsite recovery remains pending. With no hook, the local backup succeeds but explicitly prints the pending status and records `offsiteConfigured=false`.

## Decrypt and verify without touching production

Use an isolated, trusted recovery host with enough free space. Copy the entire encrypted bundle from the offsite destination (or local backup during the first rehearsal), preserving mode-0700 directory / mode-0600 file permissions. Put the independent age identity in a mode-0600 regular file. The destination must **not already exist**. Do not use the live private-files directory.

```sh
umask 077
python3 /opt/durbash-loan/backup.py restore \
  /private/recovery/REPLACE_WITH_BUNDLE \
  /private/recovery/independent-age-identity.txt \
  /private/recovery/verified-files
```

The helper verifies encrypted checksums, authenticates/decrypts with age, rejects unsafe archive paths and links, checks the full plaintext content manifest and each immutable file digest, then publishes the new private destination. It never connects to a database. Results include `database.dump`, `private-files/`, `manifest.json`, and mode-0600 `config.env`. Do not print or paste `config.env`; use it only to reconstruct an isolated recovery environment. An encrypted checksum alone is not proof that the independent private identity has been retained.

## Restore into an isolated PostgreSQL database

Use a separate PostgreSQL 18 container with pgvector, the checked-in role/extension bootstrap, and matching role names/passwords from the recovered configuration. Do not run development seeds. The following commands assume `dc` points **only at that recovery Compose project**, never at the live deployment. Create a new database; do not reuse a live database or pass `--clean`/`--no-owner`. Keep ownership and grants so the application's forced-RLS security contract survives.

```sh
set -euo pipefail
umask 077
# Define dc using your isolated recovery compose file/project and protected config.
# Do not run the restored configuration as a shell script until it is reviewed privately.
restore_db=durbash_restore_check
recovery_dir=/private/recovery/verified-files
# POSTGRES_USER must be the recovery cluster's bootstrap administrator.
dc exec -T postgres createdb --no-password --username "$POSTGRES_USER" \
  --owner durbash_owner "$restore_db"
dc exec -T postgres psql -X --no-password --username "$POSTGRES_USER" \
  --dbname "$restore_db" --set ON_ERROR_STOP=1 --set restore_db="$restore_db" <<'SQL'
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'restore_db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO durbash_migrator, durbash_app, durbash_worker', :'restore_db') \gexec
SQL
dc exec -T postgres pg_restore --no-password --username "$POSTGRES_USER" \
  --dbname "$restore_db" --exit-on-error --single-transaction < "$recovery_dir/database.dump"
dc exec -T postgres psql -X -A -t --no-password --username "$POSTGRES_USER" \
  --dbname "$restore_db" --set ON_ERROR_STOP=1 \
  < /opt/durbash-loan/backup-file-references.sql \
  | python3 /opt/durbash-loan/backup.py check-references "$recovery_dir"
```

`check-references` fails if any restored applicant or Library record points to missing bytes, a different digest, or an incorrect size. The exported rows contain storage identifiers and digests, not document contents. Run `source/database/security/catalog-audit.sql` as `durbash_migrator` against the restored database. Confirm the migration ledger matches the release, record counts are credible, and migrations/checksums are valid. If upgrading an older restore, migrate normally before starting the corresponding API.

Start a separate API against this restored database and the recovered private directory (with correct runtime UID and mode 0700). Keep live LLM calls and Cloud sending disabled during rehearsal. Verify staff membership and assignment boundaries, representative document/Library downloads, knowledge retrieval, and the ability to decrypt saved provider credentials with the recovered wrapping keys. Do not send messages or enable a second live worker during a restore test. Record the tested bundle, application revision/schema, successful reference count and acceptance results without recording secrets.

A production recovery cutover requires a separate explicit decision: stop writers, retain the original volume and a final backup, restore database **and matching private files/configuration**, and switch all API/worker/migration connections together. Preserve the original data until the recovered application has been accepted. No script here performs that cutover.

## Verification provided

Run `python3 deploy/contabo/backup.test.py` for isolated process-level tests with mocked Docker and age. These exercise inventory/dump/copy ordering, read-only inventory failure, missing committed files and reference-size mismatches before completion/retention, complete data/config recovery, immutable digest and private-permission failures, locking, encrypted-artifact handoff, failed-offsite retention, tamper rejection, and preservation of old dumps. The missing-file regression proves the retained older bundle can still restore the lost bytes; the concurrent-upload regression proves files published during the dump remain included. Mocks do not prove real age interoperability or PostgreSQL restoration; perform the independent identity round-trip and actual isolated database rehearsal above before launch.

A local implementation rehearsal also passed with native PostgreSQL 18.6 and an official age 1.3.2 binary verified against its release-asset SHA-256. It used only isolated synthetic databases and a temporary independent age identity: real dump/restore, two applicant/Library references, file hash equality, exact protected-config decryption, tampered-bundle rejection, and missing-file rejection all passed. The fixture databases, identity, binaries, and recovered data were removed afterward. This validates the routine; a production/offsite recovery rehearsal is still pending.
