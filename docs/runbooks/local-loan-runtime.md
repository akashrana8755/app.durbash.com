# Persistent local Durbash runtime on macOS

The local portal uses `scripts/local-loan-runtime.mjs` to manage five per-user
LaunchAgents: backend, knowledge worker, frontend, Whap UI and upstream Whap.
Launchd restarts exited services and starts them when the user logs in.
Listeners remain on loopback; this does not deploy or expose the app publicly.

Keep runtime configuration, credentials, uploaded files and downloaded simulator
dependencies in `~/Library/Application Support/DurbashLocal` with directory mode
0700 and credential/file mode 0600. Do not use `/tmp` or `/private/tmp`: these
locations can be removed across a restart, including scripts needed by launchd.

`runtime.json` contains absolute paths named `workspaceDirectory`, `nodeBinary`,
`whapDirectory` and `bunBinary`. Pin the workspace to the checkout being tested.
Do not archive that checkout while the local app depends on it. `env.json`
contains the explicit local loan server configuration described in
[loan-tools.md](loan-tools.md), including the existing local database and workspace
identity. Store the model key in `openai-api-key.txt` and the matching workspace
access token in `access-token.txt`. These files remain outside Git. Never copy
their values into a LaunchAgent plist, command-line argument or browser URL.

When staff sign-in is enabled, sign in with the configured identity provider
instead of using the legacy access token. Owners can manage the OpenAI key and
models under **Settings → AI Provider** after configuring encrypted storage;
see [workspace OpenAI settings](loan-ai-provider.md). The legacy model key file
is optional once workspace credentials are saved. Preserve the private
encryption key alongside configuration backups, separately from database dumps.

Owners can prepare **Settings → Connections → WhatsApp Cloud API** while Whap
remains active. See [Cloud API setup](loan-whatsapp-cloud.md) for credentials,
webhook requirements, template import and explicit live campaign activation.

Set `LOAN_DOCUMENT_STORAGE_DIR` to the permanent `private-files` subdirectory.
The launcher uses `whap-uploads` for simulator attachments and `logs` for private
service diagnostics. Both ends share the configured local webhook secret.
The upstream simulator checkout and pinned Bun executable live under `vendor`;
follow the existing [Whap guide](../../apps/kernel/src/loan-whatsapp/WHAP.md) for
the pinned revision and loopback-only listener patch.

From the configured application checkout:

```sh
node scripts/local-loan-runtime.mjs start
node scripts/local-loan-runtime.mjs status
node scripts/local-loan-runtime.mjs restart backend
```

Start is idempotent for loaded service labels. Restart only the affected service
when repairing the backend. To intentionally stop all services and disable their
automatic recovery for this login session:

```sh
node scripts/local-loan-runtime.mjs stop
```

The portal is at `http://127.0.0.1:5173`, Whap UI at
`http://127.0.0.1:3311`, and backend readiness at
`http://127.0.0.1:3319/health/ready`. Use the protected access-token file to connect
the portal. Never replace an existing database with a sample workspace during
runtime recovery.

Whap's upstream text store is still in memory: its display history does not
survive a Whap restart. Durbash's PostgreSQL transcript survives independently.
Original uploaded bytes require a backup of `private-files` and `whap-uploads`
in addition to a PostgreSQL backup. File metadata or OCR text cannot reconstruct
a missing original; only restore bytes whose SHA-256 matches the stored digest.

For a missing AI reply, inspect the original admission and response turn before
resending anything. An earlier failed turn may hold later messages in order.
Replay the original signed webhook with the same provider message ID, timestamp
and content to reuse its saved admission. Do not replay a send marked `UNKNOWN`;
follow the existing owner reconciliation flow instead.
