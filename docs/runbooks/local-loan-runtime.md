# Persistent local Durbash runtime on macOS

The local portal uses `scripts/local-loan-runtime.mjs` to manage seven per-user
LaunchAgents: backend, messaging worker, document worker, knowledge worker,
frontend, Whap UI and upstream Whap.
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

The local launcher always selects Whap and forces
`LOAN_WHATSAPP_CLOUD_ALLOW_LIVE=false` for the backend and worker, overriding
inherited or saved configuration. No Meta credentials are needed for local
development. Production uses its separate Cloud API configuration and services;
see [Cloud API setup](loan-whatsapp-cloud.md).

The backend accepts and saves messages on port 3319. The messaging worker on
3320 processes up to four different customers concurrently; the document worker
on 3321 handles extraction independently. All listeners are loopback-only. See
[ordered messaging workers](loan-message-workers.md) for queue ordering, provider
budgets, recovery and the Owner's **Settings → Messaging** monitor. Native Whap
now uses the same durable ordered inbox as production WhatsApp.

See [loan messaging diagnostics](loan-observability.md) for schema-67 stage
timelines, actual AI usage and optional private metrics/trace setup. Application
startup does not start the optional monitoring containers.

Keep the same application code in both environments. Database contents,
credentials, files and channel settings remain separate. After synchronizing
code, apply any new migrations to the existing local database before restarting
the backend and worker. Back up the database and protected configuration first;
use a `pg_dump` version compatible with the PostgreSQL server. Do not run reset
or sample seed commands during recovery.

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
`http://127.0.0.1:3319/health/ready`. Use staff sign-in when configured; the
protected access-token file is only for the legacy authentication mode. Owners
can also open Whap from **Account menu → Test with Whap**. A fictional test lead
must belong to an active campaign with its conversation agent assigned.
Never replace an existing database with a sample workspace during runtime
recovery.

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

## Local verification — 1 October 2026

The checkout was synchronized with production connection changes through
`67391b4` while preserving the later campaign and dashboard UI changes. The
local backend and worker could not start because their database was at migration
62; applying the additive migrations 63 and 64 restored readiness. A PostgreSQL
18 dump and protected configuration backup are retained under the private local
runtime directory. The first backup attempt used PostgreSQL 16 `pg_dump`, which
was incompatible with the local PostgreSQL 18 server; the successful dump was
created after migration, before adding the test campaign.

One fictional **Local Whap — Home loan test** campaign was added to the empty
local workspace and explicitly activated for **Whap Local Test**. No knowledge
sources or scheduled follow-ups were added for this conversation check.

- Asking for the requested loan amount returned the CRM's ₹40,00,000 amount in
  the Whap UI.
- Requesting Hindi applied `update_contact_details` and
  `save_conversation_summary`, followed by a second model round and a Hindi reply.
- Both admissions completed with `RESPONSE_SENT`; both response turns reached
  `SENT`, and two conversation-summary versions were saved.
- All five LaunchAgents were running, and `/health/ready` reported current
  migrations, a safe runtime role and an accepting backend.
- Kernel and harness typechecks, harness build, and 92 focused Whap/Cloud API
  unit tests passed. No production deployment was performed.

This verifies local staff sign-in, inbound routing, context, actual model replies,
CRM tools, summary persistence and simulator delivery. It does not certify OCR,
RAG, timed follow-ups or live Meta delivery in this run.
