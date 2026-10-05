# Contabo loan application deployment

The production artifact supports staff sign-in, the loan workspace, RAG,
WhatsApp Cloud messages, authenticated hosted Whap testing, AI responses/tools, document extraction, scheduled
follow-ups and advisor queues. Features require explicit configuration; building
or pushing the code does not enable messaging or deploy the application.
The current artifact requires database schema **67**.

## Existing server layout

- Host: `169.58.149.126`, accessed using the operator's existing SSH key.
- Stack: `/opt/durbash-loan`, Compose project `durbash-loan`.
- Source snapshot: `/opt/durbash-loan/source`.
- Protected configuration: `/opt/durbash-loan/.env`, mode `0600`.
- Database: Docker volume `durbash-loan_postgres_data`.
- Applicant/Library files: `/opt/durbash-loan/private-files`, mounted at
  `/data/loan-private` in the API. Reference knowledge bytes remain in PostgreSQL.
- Backups: `/var/backups/durbash-loan`; see [backup and restore](backup-restore.md).
- Additive ingress: `/opt/mailcow-dockerized/data/conf/nginx/durbash-loan-app.conf`.
- Public origin: `https://app.durbash.com`, behind Cloudflare and Mailcow nginx.

Only the web container joins `durbash-proxy`. The API and database publish no
host ports. The API's identity network permits outbound provider HTTPS.
Mailcow terminates TLS using the existing Cloudflare Origin certificate; retain
Full (strict) HTTPS. Do not change Mailcow databases, mailboxes or the main site.

## Prepare a release

Host operational tools require Node.js 24, Python 3.9 or newer, `age`, and
Docker Compose v2. These prerequisites must be verified during deployment
preparation; a built application image does not install the host tools.

Use one reviewed Git commit for the whole release. Archive committed source;
do not copy a working directory containing credentials, private files, simulator
state, local databases or generated recordings. Preserve the previous source,
image tags, Compose and ingress files, and protected configuration for recovery.

Copy the deployment files beside `source/`, including the current Compose,
bootstrap SQL, database initializer, backup helpers, preflight/monitor helpers
and their service/timer units. Keep script permissions executable where needed.
Copy `.env.example` to `.env` only for a new installation. For an existing stack,
merge new settings into the protected configuration without replacing existing
workspace IDs, principals, database passwords or encryption keys.

Use independent random database passwords (64 hexadecimal characters avoids URL
escaping problems), separate UUIDs for the operator, knowledge worker and
messaging automation principal, and stable 32-byte base64 encryption keys.
The environment file uses literal shell-safe assignments. Never log it or run
`docker compose config` without `--quiet` around real secrets.

Prepare the private directory before starting the container. The current image
runs as the `node` user (UID/GID 1000); verify that identity if changing the image:

```sh
install -d -m 0700 -o 1000 -g 1000 /opt/durbash-loan/private-files
```

The bind mount refuses to create a missing host directory. Do not expose it
through nginx. Follow [staff setup](../../docs/runbooks/loan-staff.md) to register
the exact production HTTPS callback in the existing OIDC application, or use a
separate application if credential isolation is desired. The first
verified bootstrap Owner signs in and later invites Managers/Advisors. Staff
mode disables the old shared workspace token. Password recovery and MFA are
configured and accepted at the identity provider.

## Approved deployment sequence

These commands change production and require deployment approval. Read
[the launch checklist](../../docs/runbooks/loan-production-launch.md) first.
After preparing configuration, check it without starting or changing services:

```sh
node preflight.mjs --env-file .env --stack-dir /opt/durbash-loan --offline
docker compose config --quiet
```

The initial configuration keeps Cloud sending/AI/OCR off so staff and provider
settings can be completed first. A successful setup check is not authorization
to launch customer campaigns. The owner selected existing daily hosting-provider
backups (`DURBASH_BACKUP_MODE=provider_managed`); use that recovery process for the
pre-migration recovery point. Its coverage and restore capability are operator
managed, not verified by these helpers. Application-managed encrypted backups
remain available if selected later. Old DB-only scripts do not cover private
files or encryption keys.

```sh
docker compose build api web
docker compose stop api messaging-worker document-worker knowledge-worker
bash database-init.sh
docker compose up -d --wait api messaging-worker document-worker knowledge-worker web
```

The initializer applies all migrations through **67** and provisions existing
workspace/service identities idempotently. It refuses conflicting identities
and never creates demonstration customers. Do not run development seeds on the
production database. Staff migrations are 0056–0057, AI settings 0058, profile
names 0059, Cloud configuration 0060, durable incoming messages/receipts 0061,
resumable campaign launches 0062, and explicitly enrolled hosted simulator
campaigns/leads with a durable inbox 0063. Migration 0064 preserves retired Cloud
connections; 0065 adds template submission reservations and status-event processing.
Migration 0066 adds ordered customer message workers, bounded queue recovery,
shared provider budgets and explicit send-start fences. The API, messaging and
document workers run separately; production response concurrency defaults to one.
See [messaging worker operations](../../docs/runbooks/loan-message-workers.md)
before changing concurrency or provider limits.

Migration 0067 adds stable message traces and tenant-scoped diagnostic events,
actual provider usage observations and bounded retention. See
[observability setup](../observability/README.md) before activating the optional
collector, Grafana stack or independent uptime probe.

For the approved monitoring activation, copy `compose.observability.yaml` beside
the stack's base Compose file and persist
`COMPOSE_FILE=/opt/durbash-loan/compose.yaml:/opt/durbash-loan/compose.observability.yaml`
in the protected `.env`. Later default Compose operations then retain the overlay.
Configuration paths use the absolute `DURBASH_OBSERVABILITY_CONFIG_DIR`, default
`/opt/durbash-loan/source/deploy/observability`; source-directory changes must not
move the stable `/opt/durbash-loan/monitoring-secrets` directory. Keep that directory
0700 with only `metrics-token` and `smtp-password` regular files at mode 0644,
mounted individually read-only for container readability. Keep `.env` at mode 0600.

The overlay adds private Alertmanager `v0.34.1`, with verified STARTTLS email via
`mail.durbash.com:587` using `alert@durbash.com` as login, sender and recipient.
Only Alertmanager joins the extra notification-egress network. Grafana joins a
separate `grafana-access` bridge to support its loopback `127.0.0.1:3300` binding;
use an authorized SSH tunnel rather than adding a public domain. Production
Collector, Tempo and Prometheus remain internal with no published ports. API and
workers export to `collector:4318` over the internal network. The operational helper intentionally
checks the base application's expected services, so separately verify all
monitoring services, scrapes, traces and alert/recovery delivery. UptimeRobot
monitor 804173821 is active as of 5 October 2026 for the public readiness keyword
check, with an initial UP, free email alerts to `akashrana8755@gmail.com` and an
accepted built-in test submission. Inbox receipt and incident/recovery behavior
remain unverified. See the
[external uptime evidence](releases/20261005-external-uptime.md).

Install the current inner web configuration with the web image and the additive
`mailcow-app.conf` at the ingress path. Validate nginx before reloading:

```sh
docker exec mailcowdockerized-nginx-mailcow-1 nginx -t
docker exec mailcowdockerized-nginx-mailcow-1 nginx -s reload
```

Reload nginx without restarting the Mailcow stack. Both proxy layers must allow
the current staff, Cloud, advisor/human queue, outbound and file routes. Library
uploads and template review-sample uploads allow 15 MiB requests for 10 MiB base64
files. AI connection testing and
Cloud management have longer route timeouts; ordinary requests remain bounded.
Whap is retired from production. Both proxies return 404 for `/whap`,
`/whap/*` and `/api/v1/loan-whap/*`; deployment builds omit simulator assets.

## Connect and accept the runtime

Owners configure OpenAI through **Settings → AI Provider** and Meta through
**Settings → Connections**. Keep keys out of frontend variables and Git. Follow
[AI settings](../../docs/runbooks/loan-ai-provider.md) and
[WhatsApp Cloud setup](../../docs/runbooks/loan-whatsapp-cloud.md).

Keep `LOAN_SIMULATOR_ENABLED=false`; production Compose forces it off and
preflight rejects attempts to re-enable it. Local development tooling remains
separate from the deployed application.

After configuration and deployment approval for real WhatsApp, enable the Cloud runtime, response
worker and live LLM flags; enable extraction with the OpenAI OCR provider for
scanned files. Maintain the independent automation identity. Restart only the
application service whose protected configuration changed. Validate Meta
credentials, register/verify the public HTTPS callback, subscribe to messages and
`message_template_status_update`,
and import supported approved templates. Activation and campaign launch are
separate explicit Owner actions. Existing Whap campaigns remain simulator data;
use a fresh live test campaign and consenting test recipients.

Run the launch preflight, monitoring probe and full acceptance checklist. Check
Owner/Manager/Advisor access, model/OCR connectivity, messages and delivery
receipts, CRM/funnel tools, follow-up cancellation, handover, queued-message
recovery and file persistence. Test a large valid upload through the **public**
URL, not only directly against the API. Check the main website and mail login.
Public `/health/ready` can be the frontend HTML fallback; inspect the API's
internal JSON readiness through Compose rather than treating HTML 200 as health.

Install the monitor timer only after configuring and testing its alert hook.
The selected SMTP account and recipient are `alert@durbash.com`; follow
[SMTP setup](smtp-alert.md), keeping its password outside the source checkout.
Do not install a second backup timer for the selected provider-managed mode.
Systemd logs are local evidence, not external alerts. See
[monitoring](monitoring.md) and [backup recovery](backup-restore.md).

## Rollback

Never rewrite applied migrations or remove the live PostgreSQL volume. Current
API/worker artifacts require exact schema **67**. An application-only rollback
is safe only if the previous release supports the installed schema. Otherwise,
restore the pre-upgrade database **and matching files/configuration** into a
separate recovery target, validate security grants and application access, then
make an explicit cutover decision about newer records. Preserve the original
volume until acceptance. Reverting ingress means restoring only the app's
additive configuration, validating nginx and reloading it.

The old shared access-key mode remains available for the historical single-user
installation; it must not be distributed as staff authentication. Keep production
staff mode enabled once accepted. Provider credential rotation does not change
workspace identity or replace encryption wrapping keys.
