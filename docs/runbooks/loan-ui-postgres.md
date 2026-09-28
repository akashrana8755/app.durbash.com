# PostgreSQL-backed loan workspace

The loan UI defaults to an authenticated server connection. PostgreSQL stores its records; the browser holds the current view and any pending edits. The UI and its dedicated persistence API are deployed at `https://app.durbash.com`. See the [deployment and recovery runbook](../../deploy/contabo/README.md) for server operations; the steps below describe local development.

## Local setup

Requirements: Node/pnpm versions from the root package, PostgreSQL 18 with pgvector and pgcrypto, and the repository's database roles. The existing Docker Compose service supplies the database and bootstrap roles on a fresh installation.

1. If `.env` does not exist, copy `.env.example` to `.env`. Preserve an existing environment file. Set `VITE_LOAN_DATA_MODE=server`; leave database credentials on the backend. Never put database URLs or privileged keys in a `VITE_*` variable.
2. For a fresh Docker setup, run the commands below. `db:seed` is for local fixtures and memberships only; do not run development seeds against a production database. Do not use `db:reset` on a database containing records you need.

   ```sh
   pnpm db:up
   pnpm db:migrate
   pnpm db:seed
   pnpm db:audit
   ```

   If using an existing local PostgreSQL installation, point `DATABASE_URL`, `WORKER_DATABASE_URL`, and `MIGRATION_DATABASE_URL` at an isolated database with the corresponding `durbash_app`, `durbash_worker`, and `durbash_migrator` roles. Bootstrap instructions are in [the database guide](../../database/README.md). Skip `db:up` only when PostgreSQL and its roles/extensions are already provisioned.

3. Start the API and UI:

   ```sh
   pnpm dev
   ```

   `PORT` selects the API port. `HARNESS_PORT` selects the UI port. `VITE_PROXY_TARGET` must match the API URL. Vite proxies `/api` to that server, so the browser sends requests to the same origin as the UI.

4. In another terminal run `pnpm auth:token`. Paste the generated token into **Workspace access token** and click **Connect workspace**. Database reuses this same `durbash.loan-access-token` session, with no separate login or `VITE_DEV_TOKEN` fallback. This is the existing development authentication flow, not a new customer login system. The token is kept in tab session storage and removed on disconnect or an authentication-expiry response. No token is embedded in the loan frontend build.

The default token selects the seeded local Workspace A membership. The local loan seed grants `loan:read` and `loan:write` to the two development human memberships. It creates no loan UI customers or campaigns. A newly connected workspace is empty; create records in the UI or import the old browser copy deliberately.

The worktree used for implementation was verified against a separate local database named `durbash_loan_ui_dev`, using API port 3015 and UI port 5175. These names/ports are environment configuration, not assumptions in the application code.

## Existing browser records

The previous UI saved data under `durbash.loan-workspace.v1` in local storage. The connected UI offers **Import browser workspace** only when that browser copy exists and the server workspace has no records. A confirmation shows record counts and notes that the source may include demo data. The import uses a dedicated authenticated, validated, revision-checked `POST /api/v1/loan-workspace/import`. It imports metadata and messages in one transaction and is rejected unless the server workspace is empty. It leaves the original browser copy unchanged and never merges over an existing server workspace.

Browser storage is specific to its origin, including host and port. To import existing records, use the same browser profile and origin that held the old UI. The server never discovers or uploads another browser's local data automatically.

## Save and failure behavior

- `GET /api/v1/loan-workspace` returns `{ revision, data, messageSummaries }` for the authenticated workspace. `POST` accepts `{ expectedRevision, data }`. A caller cannot select another tenant through a query or body field.
- Separate tables hold contacts, applications, campaigns, agents, templates, documents, funnels, tasks, and messages. Flexible attributes and agent JSON are stored per record in JSONB. Generated columns, indexed relationships, composite foreign keys, and forced RLS enforce database boundaries.
- Metadata saves lock the workspace revision and upsert stable record IDs in a single transaction. They never update or delete message rows, and reject nonempty `data.messages` from obsolete clients. Removing a contact or template referenced by history returns 409. A failed write rolls back every row and its revision. A stale revision returns 409, without overwriting the latest saved data.
- The UI serializes saves. Edits made while a save is pending are sent afterward. **Saved to PostgreSQL** means the API acknowledged the saved revision. Newer changes from other sessions are loaded through **Refresh latest** or a new connection.
- Network failures pause editing and retain the pending draft in memory. **Retry save** retries recoverable errors. **Download unsaved draft** exports a recovery copy. Conflict recovery requires explicitly reloading the server copy; no automatic overwrite or merge occurs. Keep a downloaded copy before leaving a failed save.
- The metadata and browser-import body limit is 4 MiB; metadata collections retain their record limits. Conversation history is excluded (`data.messages: []`), so a large transcript no longer enlarges normal workspace loads or saves.
- Loan UI records are independent of kernel runtime CRM/conversation/agent records. Persisting them does not start WhatsApp delivery, agent execution, or automatic follow-up scheduling. Library and applicant-file bytes are not stored in this aggregate; only metadata and application checklist status are saved. Database reference uploads use separate authenticated knowledge endpoints and persist their bytes, extracted evidence, reviewed Q&A, and version history in PostgreSQL.

## Incremental message history

- `POST /api/v1/loan-workspace/messages` accepts one message with a stable client-generated ID. A retry with the same ID and JSON content returns the saved message; different content under that ID returns 409. The response is `{ message, summary }`. Appends do not increment the metadata revision and require `loan:write`.
- `GET /api/v1/loan-workspace/messages?contactId=...&limit=50&before=...` returns `{ messages, nextCursor, summary }`; omit `before` for the newest page. The default is 50 and maximum is 100. Results within a page follow recorded insertion order, independent of customer-supplied timestamps. The opaque cursor is scoped to workspace and contact. Queries use `(workspace_id, contact_id, position)` keyset indexing, with no offset scan.
- Inbox previews, last inbound time, handoff status, and the two most recent outbound timestamps come from bounded indexed summary queries. They do not depend on which history pages the browser loaded. Metadata responses include these small summaries but never full transcripts.
- The UI opens one selected conversation at a time, loads older messages on demand, and keeps a failed outgoing draft with the same ID for retry. **Refresh messages** fetches current history. A refresh restarts at the newest page and cursor so intervening messages remain reachable, including when another session added more than one page. Unconfirmed drafts and retry IDs remain in memory across customer/page navigation. Workspace refresh is disabled while these are pending; disconnect/reconnect warns before discarding them.
- Metadata saves and message appends share a workspace lock; appends also serialize per contact. Database grants prohibit runtime updates/deletes of message rows. New tenant-scoped tables per campaign are unnecessary.
- Forward follow-up simulations use the two most recent outbound times for the two-message contact limit. Historical simulations needing older outbound activity are explicitly blocked; choose a later start or the sample customer. This remains a preview, not live scheduling.
- Migration 0041 preserves existing payloads and order, upgrades the position to bigint, adds timestamp/direction/handoff indexes, and makes metadata order/reference checks deferrable for atomic edits. Deploy the matching API and publication worker at schema 41; an old schema-40 binary is not a compatible rollback.

## Verification

The database tests create random temporary workspace identities and remove only those fixtures. Point tests to a dedicated development/test database.

```sh
pnpm --filter @durbash/contracts test
pnpm --filter @durbash/kernel exec vitest run src/http/routes/loan-workspace.test.ts
pnpm --filter @durbash/kernel exec vitest run --config vitest.integration.config.ts src/composition/postgres-loan-workspace-service.integration.test.ts
VITE_API_BASE_URL='' pnpm --filter @durbash/harness test:unit
PLAYWRIGHT_CHANNEL=chrome pnpm --filter @durbash/harness test:e2e:server
PLAYWRIGHT_CHANNEL=chrome pnpm --filter @durbash/harness test:e2e
```

For the PostgreSQL integration command, set `TEST_DATABASE_URL`, `TEST_WORKER_DATABASE_URL`, and `TEST_MIGRATION_DATABASE_URL` to the test database connections. They default to the repository's local Docker development URLs. Server UI browser tests mock API responses to deterministically cover network/auth/conflict recovery; the integration suite exercises actual PostgreSQL transactions and tenant isolation. The existing UI browser suite explicitly builds demo mode so it stays independent of database setup.

## Contabo deployment

The deployed stack uses PostgreSQL 18/pgvector with the same migrations and restricted runtime role. Its API and database have private container networks and no published host ports. Cloudflare and an additive Mailcow nginx virtual host provide HTTPS and same-origin `/api` routing. A dedicated, expiring workspace token authenticates the initial operator, whose active membership and permissions are checked on every request. The operator has `loan:read`, `loan:write`, `knowledge:read`, and `knowledge:write`, without owner access. Runtime-agent knowledge assignment still requires owner membership; uploaded loan-UI agent JSON records are separate.

For a database transfer, use a PostgreSQL backup/restore workflow and verify restored records and the catalog audit before switching the API. Do not copy a live Docker data directory between running servers. Keep backups outside the VPS and test restoration. PostgreSQL backups include shared knowledge-reference binaries and review/publication state. Private applicant-file binaries remain a separate storage requirement.

The existing kernel intentionally refuses production boot and keeps its current loopback/development-auth restrictions. Those guards are preserved. A separate `loan-server` entrypoint exposes workspace persistence, curated knowledge, and private health probes; the deployed frontend excludes the developer harness. Production Q&A generation is hardwired to local extractive drafts. OpenAI Q&A configuration is confined to the guarded development kernel.

Schema 41 preserves curated knowledge (0039) and narrow publication-worker discovery (0040), and adds incremental transcript storage (0041). `bootstrap-knowledge.sql` registers a distinct SERVICE principal from `LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID`, with only `job:execute`; the `knowledge-worker` processes publication jobs only. The release starts with `docker compose up -d --wait api knowledge-worker web`. Neither bootstrap promotes the operator to owner.

Daily backups have 14-day retention. Before upgrading, back up and preserve the prior release; rollback binaries must support the installed schema. Returning to a release that expects schema 38 or 40 requires a separate database recovery decision, not rewriting applied migrations. Off-server copies, individual staff accounts, live messaging, and private applicant-file storage remain separate work.

## Explicit offline demo

`VITE_LOAN_DATA_MODE=demo pnpm dev:harness` opts into the original fictional local workspace. Its loan records never write to PostgreSQL. Database always requires an authorized server session and never substitutes demo knowledge. Its reset button affects only local loan demo data. Default/server mode has no shared-workspace reset action or silent demo fallback.
