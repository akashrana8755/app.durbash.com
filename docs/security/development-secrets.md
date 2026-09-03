# Development secret handling

- Copy `.env.example` to ignored `.env`; never add `.env` or credentials to Git.
- Values in `.env.example` and CI are disposable local/test credentials. They must not be reused on shared or production infrastructure.
- Keep `POSTGRES_ADMIN_URL` and `MIGRATION_DATABASE_URL` out of application and worker process environments. `KERNEL_PROCESS_MODE=api` retains only the app URL and JWT secret; `worker` requires only `WORKER_DATABASE_URL` and discards app/JWT credentials. Combined `all` mode is local-development convenience only and is rejected for the Phase 11 OpenAI provider. Bootstrap password variables are scrubbed from every runtime mode.
- Inject `OPENAI_API_KEY` only into the isolated worker process. API-mode configuration removes it before validation and never needs provider transport authority. Do not put a real provider key in `.env`, a shell argument or history, CI for deterministic gates, source, fixtures, reports, logs, tickets, or chat. Use a least-privilege key for a dedicated, budgeted project and rotate it after suspected exposure; Durbash sends the configured project ID but cannot verify the key's administrative scope.
- `OPENAI_RETENTION_MODE` is a reviewed operator declaration, not a secret and not provider-account attestation. Verify the selected organization/project under the provider's current data-control terms before setting the egress acknowledgment.
- Generate short-lived dev JWTs with `pnpm auth:token`. Do not paste production tokens into the harness, issue trackers, logs, snapshots, or chat.
- Prefer the custom password field over URL parameters. Clear the stored token and browser site data after testing on a shared machine.
- Redact Authorization, cookie, secret, password, connection-string, and raw provider payload fields before logging.
- If a secret is committed, revoke/rotate it first, then remove it from the repository. Deleting the latest line is not sufficient because Git history and CI artifacts may retain it.
