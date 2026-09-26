# Local Whap incoming-message tests

This integration receives signed simulator messages, persists/deduplicates them,
admits the explicit active campaign binding, and invokes the context consumer.
The consumer persists its result. Successful admission does not imply an LLM
reply, tool execution, or customer delivery.

## Configure the loan server

Use a local PostgreSQL development database with the repository migrations and
existing loan-server authentication configuration. Populate a fixture contact,
campaign, agent configuration, and application/lead in that workspace. The
contact phone must match the international digits sent by Whap.

Add these environment variables to the **local loan-server process**:

```sh
export NODE_ENV=development
export LOAN_WHATSAPP_ENABLED=true
export LOAN_WHATSAPP_PROVIDER=whap
export WHAP_BASE_URL=http://127.0.0.1:3310
export WHAP_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export WHAP_ACCOUNTS_JSON='[{"accountId":"whap-account","workspaceId":"YOUR_EXISTING_WORKSPACE_UUID"}]'
export WHAP_REQUEST_TIMEOUT_MS=3000
```

Keep the generated secret available in the simulator shell too. Configuration
is disabled unless explicitly enabled. It rejects production mode, external
origins, duplicate account mappings, undersized secrets, and unbounded timeouts.
The account mapping determines workspace identity; webhook payloads cannot
choose a workspace, contact ID, campaign, or agent.

The local entrypoint also requires the existing `DATABASE_URL`,
`LOAN_WORKSPACE_ID`, `LOAN_PRINCIPAL_ID`, `LOAN_ACCESS_TOKEN_SHA256`, and
`LOAN_ACCESS_TOKEN_EXPIRES_AT` settings. Use an isolated local test database,
apply migrations through 0051, and provision an active workspace membership
with `loan:read`, `loan:write`, and `knowledge:read`. Keep the actual
`LOAN_ACCESS_TOKEN` private for authenticated API calls. This local loader keeps
the production entrypoint's restrictions intact and permits only a loopback
listener, loopback PostgreSQL, and receiving accounts in the configured workspace.

Start from the application root in that configured shell:

```sh
export HOST=127.0.0.1
export PORT=3319
node --import tsx apps/kernel/src/entrypoints/loan-whap-server.ts
```

Set Whap's `WEBHOOK_URL` to the same port. The default context consumer is the
actual `PostgresLoanContextService` with `PostgresLoanContextKnowledgeProvider`.
It composes model-ready context and stores a redacted trace; it does not invoke
an LLM or send a reply. `COMPLETED` with reason `CONTEXT_BUILT` means context
processing finished, not WhatsApp delivery.

An explicit `LOAN_RESPONSE_ENABLED=true` selects the companion response runtime.
The local provider emits a labelled test acknowledgement; the OpenAI provider
requires a key and explicit live opt-in. Private chat files and human pending-file
assignment are separately configured. See [loan tools and response setup](../../../../docs/runbooks/loan-tools.md)
for the implemented actions, media bridge, source-change retries and uncertain
delivery reconciliation. Live paid model calls have not been exercised in this
implementation run.

The receiving endpoint is `POST /webhooks/loan-whatsapp/whap`. It requires a
loopback connection, an `application/json` body at most 65,536 bytes, and a valid
`x-hub-signature-256` HMAC of the original body bytes. At most 20 text or supported
PDF/image messages are admitted per request, with 4,096 characters per text/caption. Status-only events
are acknowledged without building context.

## Start upstream Whap

Tested upstream: [fdarian/whap](https://github.com/fdarian/whap), commit
`068442323d9f53a529fcf01dbc6b70c597c17352` (package version 0.2.1), Bun 1.3.14.
Keep this dependency outside the application checkout:

```sh
whap_dir="$(mktemp -d /tmp/durbash-whap.XXXXXX)"
git clone https://github.com/fdarian/whap.git "$whap_dir"
cd "$whap_dir"
git checkout 068442323d9f53a529fcf01dbc6b70c597c17352
bun install --ignore-scripts --frozen-lockfile
```

That upstream revision does not expose a loopback binding option. Apply this
one-line listener change to the temporary checkout before starting it:

```sh
python3 - <<'PY'
from pathlib import Path
p = Path('src/server/server.ts')
source = p.read_text()
original = 'fetch: app.fetch,\n\t\tport: port,'
replacement = "fetch: app.fetch,\n\t\thostname: '127.0.0.1',\n\t\tport: port,"
assert original in source
p.write_text(source.replace(original, replacement, 1))
PY

export WEBHOOK_SECRET="$WHAP_WEBHOOK_SECRET"
# Match the local loan server port configured above.
export WEBHOOK_URL=http://127.0.0.1:3319/webhooks/loan-whatsapp/whap
bun -e 'import { startServer } from "./src/server/server.ts"; await startServer(3310)'
```

Only synthetic fixture messages should be used: upstream Whap logs request
bodies and keeps an in-memory mock conversation store. Restart it to reset that
store. The application's PostgreSQL transcript and admission records persist.

## Open the browser chat

With the local simulator running on port 3310, start the browser interface from
this application's root:

```sh
pnpm dev:whap-ui
```

Open **http://127.0.0.1:3311**. Choose the fixture customer phone and configured
receiving account, then type a message. The UI shows simulator conversation
history and incoming text acceptance. Backend admission and context processing
still require the activation below; the UI does not generate automatic replies.
See [the chat README](../../../../scripts/whap-ui/README.md) for configuration.

## Explicitly activate campaign participation

Using the existing loan access token with `loan:write`, activate the fixture
campaign/application before injecting a message:

```sh
curl --fail-with-body http://127.0.0.1:3319/api/v1/loan-workspace/whatsapp/activate \
  -H "Authorization: Bearer $LOAN_ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"activationId":"00000000-0000-7000-8000-000000000099","contactId":"YOUR_CONTACT_ID","campaignId":"YOUR_CAMPAIGN_ID","leadId":"YOUR_APPLICATION_ID","expectedBindingVersion":"0"}'
```

`leadId` is an existing `loan.applications.id` selected from that campaign.
For the first binding use version `"0"`; subsequent commands must supply the
current returned `bindingVersion` as a decimal string. Every new command uses
a fresh UUID `activationId`; retrying the same command reuses its UUID. A stale
expected version fails rather than silently switching campaigns.

Activation replaces the contact's prior active participation and preserves its
history. It does not close/lose the prior lead or stop the global campaign.
Explicit deactivation uses
`POST /api/v1/loan-workspace/whatsapp/deactivate` with
`{activationId, contactId, expectedBindingVersion}`. Ambiguous legacy data is
not resolved by choosing the most recently created campaign.

## Send a simulated customer message

The `from` value must match the fixture contact; `to` must match the configured
receiving account. Use a new `message.id` for a new message, or repeat the exact
same ID and content to check deduplication:

```sh
curl --fail-with-body http://127.0.0.1:3310/mock/simulate-message \
  -H 'Content-Type: application/json' \
  --data '{"from":"919999999999","to":"whap-account","message":{"id":"wamid.local-test-1","timestamp":"1790337600","type":"text","text":{"body":"I would like to discuss this loan."}}}'
```

Whap sends the webhook asynchronously. Its simulation response only confirms
acceptance by Whap. Check the application's admission and context result in
PostgreSQL and the inbox transcript before treating the test as passed.

The adapter's `simulateIncomingText` and `sendText` methods only call configured
loopback Whap endpoints. They disable redirects, bound responses, and apply a
request deadline. `sendText` is a simulator test utility; the incoming handler
does not call it or automatically send a reply.

## Verification and limitations

Run the boundary/unit tests from the application root:

```sh
pnpm --filter @durbash/kernel exec vitest run \
  src/loan-whatsapp/config.test.ts \
  src/loan-whatsapp/webhook.test.ts \
  src/loan-whatsapp/whap-adapter.test.ts \
  src/loan-whatsapp/routes.test.ts \
  src/loan-whatsapp/local-server-config.test.ts
```

The PostgreSQL admission suite is
`src/loan-whatsapp/admission.integration.test.ts`, run with the repository's
integration-test database configuration. It verifies durable admission,
duplicate detection, explicit activation/version fencing, and suppression.
Automation must stay suppressed for opted-out contacts and human takeover.

With upstream Whap listening on 3310 and forwarding to 3319 using the **test-only**
secret `local-whap-test-secret-at-least-32-bytes`, run both actual-Whap smoke
cases against an isolated database:

```sh
# Set TEST_DATABASE_URL, TEST_WORKER_DATABASE_URL, and TEST_MIGRATION_DATABASE_URL
# to the repository's isolated test DB using its respective application/worker/migrator roles.
WHAP_SMOKE_BASE_URL=http://127.0.0.1:3310 \
  pnpm --filter @durbash/kernel exec vitest run \
  --config vitest.integration.config.ts \
  src/loan-whatsapp/admission.integration.test.ts
```

These tests allocate and remove their own random tenants. Port 3319 must be free:
the tests start their own listener. One verifies raw signed Unicode ingress,
actual context/RAG composition, redacted trace persistence, and replay. The other
boots the full local application and checks real authenticated activation and
configured-account membership resolution. Without `WHAP_SMOKE_BASE_URL`, only
those two network-dependent cases are skipped; ordinary PostgreSQL cases still run.

An exact provider replay reuses the stored admission and original binding.
Changed content with the same provider ID is rejected. A failed context build
returns retryable 503; a busy processing lease also returns 503 until it finishes
or its two-minute lease can be reclaimed. Whap does not automatically guarantee
those retries: replay the same simulator event after the transient failure or
expired lease. There is no background admission recovery worker in this slice.
New content or a campaign switch must never silently re-admit the old input.

The parser accepts `message.context.id` and includes it in the canonical hash
so quoted old-campaign messages can be flagged. The tested upstream simulator
drops that field when generating `/mock/simulate-message` webhooks. Exercise
quoted-message scenarios through signed webhook fixtures instead. Unknown quote
IDs also require clarification; missing attribution never proves current-campaign ownership.

These tests establish the local simulator boundary and context handoff. They
do not establish complete WhatsApp Cloud API coverage, provider consent policy
compliance, template eligibility, real delivery/read behavior, or an LLM reply
generation loop.
