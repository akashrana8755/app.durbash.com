# Contabo loan workspace deployment

This is the loan UI and PostgreSQL persistence service at
`https://app.durbash.com`. It uses a dedicated production API; the broader
kernel's development-only startup guards remain in place. WhatsApp delivery,
automated follow-ups and lender integrations are not enabled. **Database** now
stores shared reference files, reviewed Q&A, and evidence in PostgreSQL. Library
handouts and applicant documents still store metadata/checklist status only.

## Server layout

- Host: `169.58.149.126`, accessed with the operator's existing SSH key.
- Stack: `/opt/durbash-loan`, Compose project `durbash-loan`.
- Source snapshot: `/opt/durbash-loan/source`.
- Protected configuration: `/opt/durbash-loan/.env` (root-only, mode 0600).
- Data: Docker volume `durbash-loan_postgres_data`.
- Backups: `/var/backups/durbash-loan` (root-only, 14-day retention).
- Ingress: additive `/opt/mailcow-dockerized/data/conf/nginx/durbash-loan-app.conf`.
- Public DNS: proxied Cloudflare A record `app` → `169.58.149.126`.

Only the static web container joins the existing `durbash-proxy` network. The
API, publication worker, and database use private networks and publish no host ports.
Mailcow's existing nginx terminates TLS with its existing Cloudflare Origin
certificate; Cloudflare must use Full (strict) HTTPS. No Mailcow database or
mailbox configuration is used by this application.

## First deployment

Copy a source snapshot without `.env`, `.data`, credentials, node_modules,
build outputs, or unrelated documents into `source/`. Copy `compose.yaml`,
`database-init.sh`, `bootstrap-workspace.sql`, `bootstrap-knowledge.sql`, and
`backup.sh` beside it. Generate independent random database passwords (64 hex
characters), fresh workspace/operator UUIDs, a separate SERVICE UUID in
`LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID`, and the settings referenced by Compose in `.env`.
Quote values as shell-safe assignments, because operational scripts source it.
Never copy local development credentials or run `db:seed` here.

The workspace token is 32 random bytes encoded as base64url (43 characters).
Only its SHA-256 hex digest is stored in `LOAN_ACCESS_TOKEN_SHA256`.
`LOAN_ACCESS_TOKEN_EXPIRES_AT` is a UTC ISO timestamp ending in `Z`, at most
90 days ahead. Deliver the raw token separately in a private file.

From `/opt/durbash-loan`:

```sh
docker compose config --quiet
docker compose build api web
./database-init.sh
docker compose up -d --wait api knowledge-worker web
./backup.sh
```

Bootstrap is repeatable and refuses to replace a conflicting existing identity
or membership. The operator receives `loan:read`, `loan:write`, `knowledge:read`,
and `knowledge:write`; it is not promoted to owner. The distinct publication
worker has a SERVICE membership with only `job:execute`. No demo customers are
created. Schema version 59 includes curated knowledge migration 0039, the
narrow publication-work discovery function in 0040, and incremental message
writes with indexed conversation paging in 0041. Later migrations include document storage, response/tool execution, follow-up sequences, Library delivery and staff authentication/assignment (0056–0057) and encrypted Owner AI provider settings (0058), plus self-service display names (0059). Their runtime features require the relevant deployment configuration. Migrations are checksum verified.

The dedicated production API generates local extractive knowledge Q&A drafts.
Owner AI provider settings can be configured when staff sign-in is enabled, but
this deployment entrypoint does not itself enable the conversation/OCR workers.
See [the AI provider runbook](../../docs/runbooks/loan-ai-provider.md) for protected
encryption-key setup and credential rotation. The `knowledge-worker`
service only processes durable publication jobs. Upload, review, publish, and
test use the operator's existing workspace session. Assigning collections to
live runtime agents requires an owner membership, which bootstrap does not
grant. Uploaded agent JSON records in the loan UI are separate from runtime agents.

Install `mailcow-app.conf` as the additive ingress file. Validate with
`docker exec mailcowdockerized-nginx-mailcow-1 nginx -t` before an nginx reload.
Use reload, not a Mailcow stack restart. Test the origin with the Cloudflare
Origin CA trust root before adding DNS. Mailcow documents this custom-site
mechanism at <https://docs.mailcow.email/manual-guides/Nginx/u_e-nginx_custom/>.

## Access and token rotation

Open the public URL and paste the private token into **Workspace access token**.
The browser holds it only for that tab's session. The token provides read/write
loan and knowledge access to one workspace, and active membership is rechecked
on every request. Database reuses `durbash.loan-access-token`; it has no separate
connection form, legacy knowledge token, or `VITE_DEV_TOKEN` fallback.
The access-key mode has one operator identity. Invite-only staff sign-in is now
available as an explicit deployment option; follow [the staff runbook](../../docs/runbooks/loan-staff.md)
to configure a provider, migrate schema 59, and enable it. Do not distribute the legacy operator token to
customers.

Before expiry, generate a new random token and digest. Replace only the digest
and expiry in the root-only `.env`, then run:

```sh
docker compose up -d --wait --force-recreate api
```

The previous token stops working. Store the new token in a private file and
reconnect the UI. Database passwords are separate; changing them requires
altering the matching PostgreSQL roles as well as configuration.

## Backups and recovery

The installed systemd timer runs `backup.sh` daily. It creates a custom-format
PostgreSQL dump, reads the complete archive to detect corruption, and saves a
SHA-256 checksum before expiring old dumps. These backups are on the same VPS;
copy them to separate storage for protection against server loss. The dump now
also includes uploaded reference bytes, extracted evidence, review/version
history, and publication jobs; there is no separate reference-file volume.

Verify timer and stack:

```sh
systemctl list-timers durbash-loan-backup.timer
docker compose ps
docker compose logs --tail=50 api knowledge-worker
```

For recovery, first preserve the existing volume and create a separate recovery
database/container with the same role/extension bootstrap. Verify the dump's
checksum and restore into a new, empty database owned by `durbash_owner` using
`pg_restore --exit-on-error --single-transaction` as the bootstrap administrator.
Preserve the archive's ownership and grants: `--no-owner` would assign tables to
the restoring administrator and violate the application's security contract.
Revoke PUBLIC privileges on the new database and grant CONNECT to the existing
`durbash_app`, `durbash_worker`, and `durbash_migrator` roles. Run
`source/database/security/catalog-audit.sql` against the restored database as
`durbash_migrator`, then validate record counts, schema version, authenticated
loan read/write, knowledge review/retrieval, and publication-worker behavior
before switching connections. The full
[restore procedure](backup-restore.md) includes these commands and has been
tested with PostgreSQL 18. A restore must not overwrite a live workspace
without an explicit recovery decision.
Keep `.env` separately protected: a database dump does not contain login
passwords for cluster roles or the raw workspace token.

## Updates and rollback

Take a backup before each update. Preserve the previous source archive,
`RELEASE_TAG`, Compose file, protected environment, and ingress config. Retain the existing worker identity, operator token, protected environment, and operational scripts. Build with a new release tag, stop the old API
and worker before applying schema changes, run `database-init.sh`, then run
`docker compose up -d --wait api knowledge-worker web`. Confirm schema 59,
health, anonymous rejection, authenticated metadata load, the `/api/v1/loan-workspace/messages` GET/POST routes and `/api/v1/loan-workspace/import` validation, knowledge access, and the main website/mail login. The web proxy must forward those exact new subroutes; a generic HTML 404 means the proxy whitelist is stale. Run a fresh backup after validation.

An application-only rollback is safe only when the previous API and worker
support the installed schema. If compatible, restore the previous `RELEASE_TAG`
and run `docker compose up -d --wait --no-build api knowledge-worker web`.
Releases that require an earlier schema cannot simply be pointed at schema 59. An
incompatible rollback requires a separately restored pre-upgrade database and
matching binaries, with an explicit decision about records written since the
backup. Stop the API and publication worker before switching recovery databases.
Never rewrite applied migrations or remove the live PostgreSQL volume.
Remove/revert only the app's additive ingress file if ingress rollback is
necessary, validate nginx, then reload it.
