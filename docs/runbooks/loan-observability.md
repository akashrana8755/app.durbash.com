# Loan messaging diagnostics and observability

Schema-67 diagnostics and the production Collector, Tempo, Prometheus, Grafana
and private Alertmanager stack were activated on 4 October 2026. All three scrape
targets, trace ingestion, private Grafana access and an SMTP alert/resolution test
passed. SMTP acceptance was observed; mailbox delivery was not independently
verified. See the
[production evidence](../../deploy/contabo/releases/20261004-observability-deployed.md)
for the immutable application release and final monitoring revision record.
The [5 October protected Grafana hostname deployment](../../deploy/contabo/releases/20261005-grafana-domain-deployed.md)
records the active HTTPS route and successful verified Owner sign-in through
Auth0 and Grafana.

UptimeRobot monitor 804173821 is active outside the VPS as of 5 October 2026, with
an initial UP and free email notifications enabled. Its built-in test submission
succeeded; inbox receipt and incident/recovery behavior were not verified. See the
[external uptime record](../../deploy/contabo/releases/20261005-external-uptime.md).
The existing Contabo host monitor and its prior SMTP acceptance
remain separate from the new observability stack. Adding configuration alone does
not deploy these services or establish delivered notifications.

## What is enabled by default

`LOAN_OBSERVABILITY_ENABLED=true` enables manual instrumentation and bounded
PostgreSQL diagnostics when the migrated application starts. API, messaging and
document processes participate. Remote trace export, protected metric scraping
and model cost estimation need explicit settings; their defaults are empty.

| Setting                      | Default | Purpose                                                                                                                |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `LOAN_OBSERVABILITY_ENABLED` | `true`  | Record safe stage events and provider observations. Set `false` to disable this recording and the diagnostics service. |
| `LOAN_OTLP_TRACES_ENDPOINT`  | Empty   | Optional HTTP(S) endpoint ending exactly in `/v1/traces`, without credentials, query or fragment.                      |
| `LOAN_METRICS_TOKEN`         | Empty   | Separate 32–128 character URL-safe bearer credential for `/internal/metrics`. The route is absent without it.          |
| `LOAN_AI_PRICING_JSON`       | Empty   | Explicit per-model USD rates for estimating the cost of calls with known actual usage.                                 |

Keep settings in the protected local `env.json` or production environment file,
not in Git, chat, screenshots, browser URLs or command-line arguments. A metrics
credential is independent of the staff/operator token and OpenAI key.

The [local runtime](local-loan-runtime.md) reads configuration from
`~/Library/Application Support/DurbashLocal/env.json`; keep its parent directory
0700 and configuration 0600. After backing up configuration and the database,
install the release dependencies and apply migration 67 before restarting the
affected application processes. Restart backend, messaging worker and document
worker individually. Preserve Whap and its UI while doing this: Whap's in-memory
display history is cleared on simulator restart. The launcher continues to force
Whap transport and disable live WhatsApp Cloud sending.

For optional local traces, set the endpoint to
`http://127.0.0.1:4318/v1/traces` after preparing the collector. The local stack
template scrapes ports 3319, 3320 and 3321. Starting the application does not start
monitoring containers. See the [stack setup](../../deploy/observability/README.md)
for secret permissions, networking and the optional Contabo overlay.

## Production monitoring activation

The production overlay uses an absolute configuration directory:
`DURBASH_OBSERVABILITY_CONFIG_DIR=/opt/durbash-loan/source/deploy/observability`.
Its config mounts do not depend on the first Compose file's relative directory.
An operator-maintained `/opt/durbash-loan/observability` symlink can be selected
instead by setting that variable explicitly. Keep credentials outside either
source directory.

Use `/opt/durbash-loan/monitoring-secrets` with directory mode 0700 and exactly
two regular files, `metrics-token` and `smtp-password`, each mode 0644. Individual
read-only mounts expose only the required file to each non-root container; host
users cannot traverse the private directory. The metrics token must match the
application setting. Provision the SMTP password privately from the existing
protected SMTP configuration. The application `.env` remains mode 0600.

Persist the following file selection in `/opt/durbash-loan/.env` after monitoring
activation:

```dotenv
COMPOSE_FILE=/opt/durbash-loan/compose.yaml:/opt/durbash-loan/compose.observability.yaml
```

This keeps later default Compose operations aware of the monitoring services.
The existing read-only operational helper explicitly uses the base file and
checks expected application services; monitor overlay health separately.

Production Prometheus forwards rules to private Alertmanager `v0.34.1`.
Alertmanager authenticates to `mail.durbash.com:587` over certificate-verified
STARTTLS, sends from `alert@durbash.com` to `alert@durbash.com`, and sends resolved
notifications. It has no published host port; Alertmanager joins a separate
bridge for notification egress. Verify a harmless alert and recovery through this
route before recording notification acceptance. The standalone local stack has
no email routing.

The Contabo overlay maps `mail.durbash.com` to Docker's `host-gateway` for
Alertmanager because the host's local DNS otherwise returns container loopback
`127.0.1.1`. This changes only the SMTP network destination: the mail hostname,
TLS server name and STARTTLS certificate verification remain unchanged. A TCP
connection check is not proof of SMTP authentication or delivered alerts; record
the notification smoke test separately.

Grafana joins a dedicated `grafana-access` bridge to permit Docker's loopback
publication on `127.0.0.1:3300`; an internal-only network cannot publish that port.
The local HTTP configuration uses an authorized SSH tunnel and the private
`durbash-owner` Grafana login. The active production sign-in URL is
`https://grafana.durbash.com` through a host-systemd Cloudflare Tunnel to that
loopback listener, with Cloudflare Access using Auth0 and an explicit allow policy
for `akash@durbash.com`. Keep Grafana's own login; Access does not inherit Durbash
staff roles. The hostname requires Access JWT validation at the connector.
Access sessions last six hours and require the Durbash Auth0 identity provider,
the Owner email and the namespaced string claim
`https://durbash.com/claims/verified_email=verified`. The dedicated
[Auth0 Post Login Action](../../deploy/observability/auth0-grafana-verified-email.js)
rejects an unverified email for its exact client and emits the verified marker.
The working integration uses the native Auth0 tenant issuer because
`login.durbash.com` was unresolved during setup.
The dedicated unit is active and enabled, using `DynamicUser` and `LoadCredential`: its source
token stays root-owned outside source control at mode 0600 in a 0700 directory,
and systemd passes a service-only runtime copy through `--token-file`. Host
networking remains available for DNS, outbound Cloudflare and loopback port 3300; the
filesystem/capabilities remain restricted. Production uses Grafana's HTTPS root
URL and secure cookies; the defaults preserve local HTTP use. See the
[protected hostname procedure](../../deploy/observability/README.md#protected-grafana-hostname)
and [deployed evidence](../../deploy/contabo/releases/20261005-grafana-domain-deployed.md).
Anonymous curl requests reached Access, the verified Owner passed both logins and
all ten dashboard panels rendered without errors. Direct public VPS port 3300
was unreachable from the operator's Mac. Live non-Owner and unverified-user
denials and reboot recovery were not tested. Production Collector, Tempo and Prometheus
remain internal, without published ports. Application processes export traces to
`collector:4318` over the internal network. The standalone local stack retains
Collector's loopback port 4318 publication. Alertmanager has no published port and uses
only its separate notification-egress bridge for SMTP.
See the [deployment setup](../../deploy/observability/README.md) for the exact
environment paths and lifecycle commands.

UptimeRobot monitor 804173821, **Durbash — Production readiness**, targets
`https://app.durbash.com/health/public` outside the VPS. Its unauthenticated GET
requires the exact case-sensitive substring `"status":"ready"`, checks every 300
seconds, times out after 5 seconds and does not follow redirects. The saved
free-plan healthy-code default is 2xx and 3xx; this is a keyword check, not an exact
JSON parser or custom exact-200 status rule. A missing keyword starts an incident.
The external dashboard confirmed Up with a 464 ms initial response and zero
incidents. Free email alerts are enabled for `akashrana8755@gmail.com`; the built-in
test was accepted at 2026-10-05T06:01:53Z. No paid seat was purchased. Inbox receipt
was not verified, and no production outage or incident/recovery test was performed.
The independent server SMTP destination remains `alert@durbash.com`. The supplied
separate-host probe remains an alternative; it was not installed by this setup.

## Owner workflow

Open **Account menu → Settings → Messaging** as an Owner. The page combines the
existing queue health/recovery controls with message activity, a selected
message's timeline and AI request observations. API authorization rechecks the
current staff membership and Owner role; a previously valid session cannot retain
this access after role revocation.

Activity supports period, channel, campaign, contact and status filters, with
newest-first pagination. Its period uses India calendar days
(`Asia/Kolkata`): today, seven days or thirty days. The usage/outcome summary is
workspace-wide for the selected period, independent of the other activity
filters. Data refreshes every 15 seconds while the page is visible.

The timeline correlates receipt, queue, context preparation, knowledge retrieval,
AI, tools, sending, delivery and document analysis using a stable receipt trace
ID. A duplicate receipt retains its trace. Timeline and call detail are bounded
to 500 events and 100 observations per trace; a truncation flag indicates more
records exist. Older work can show coarse timestamps from existing records with
a historical/unmeasured indicator. Missing older observations cannot reconstruct
actual token use or precise stage durations.

Read outcomes carefully:

- **AI paused** means a human handover/control decision, rather than processing
  failure. **Skipped** means a reply was deliberately suppressed.
- **Reply sent** means the provider accepted the send. Delivered/read receipts,
  when available, are separate; acceptance alone does not prove customer receipt.
- **Uncertain delivery** requires reconciliation. The existing recovery controls
  never blindly resend a request that might already have reached the provider.
- Reply latency measures durable inbound receipt to accepted send, including
  queue time. AI latency measures individual physical provider requests.
- Reply success is `sent / (sent + failed + unknown)`. Pauses, suppression,
  completed work without a reply and in-flight messages are excluded. It is not
  a WhatsApp delivery/read rate.

The read-only Owner APIs are `/api/v1/loan-observability/activity`,
`/api/v1/loan-observability/activity/:inboxId` and
`/api/v1/loan-observability/summary`. Responses are not cached. Existing Messaging
retry/reconciliation APIs retain their existing authorization and audit rules.

## Count physical AI requests, not messages

A normal response can use one physical model request. A required continuation
after tool execution is a second business round. Each round can make one format
repair, so two rounds can produce four physical requests before later retries or
context rebuilds. A tool batch itself does not call the model. Clarification and
cached replay paths can use zero requests. Worker retries and source changes can
add requests; one customer message is not a fixed billing unit.

Document observations are counted separately by classification, extraction or
structure purpose. Native PDF text extraction itself uses no OpenAI request.
Structuring readable text, or analyzing a scanned PDF/image, can invoke the
model; bounded extraction retries can add physical requests. These observations
share the originating message trace when available.

Local budget denial before dispatch is recorded as **not attempted**, with no
provider token usage or cost. It is excluded from physical call totals. A real
HTTP 429 received after dispatch is an attempted, throttled provider request.
Format-invalid output still consumed a physical request and may have valid
usage; provider success does not imply that the overall reply completed.

Usage is taken from the actual provider response: input, output and cached input
tokens. Cached input is a subset of input. If counters are missing, invalid, or
unavailable after a timeout/crash, usage is `null`/not recorded rather than zero.
Prompt-size estimates and quota reservations are not actual billed usage. Known
token totals are accompanied by coverage counts for calls with unknown usage.

Pricing must be explicitly configured for the exact model identifier, with all
three numeric fields: `inputPerMillionUsd`, `outputPerMillionUsd` and
`cachedInputPerMillionUsd`. Obtain rates from the provider and record when they
were verified; there are no built-in current prices. The estimate is:

```text
((input - cachedInput) × inputRate
 + cachedInput × cachedInputRate
 + output × outputRate) / 1,000,000
```

The workspace estimate is the partial sum of calls with known usage and
configured prices, with priced/unpriced coverage displayed. It is unavailable
when no calls can be priced. Rates are applied when observations are recorded;
changing configuration does not reprice historical records. Estimates are not a
provider invoice and exclude other fees, taxes and exchange rates.

## Privacy, retention and diagnostic limits

Diagnostics store allowed technical identifiers, stage/outcome, safe error
codes, timestamps, durations, model/purpose and numeric usage/cost. They do not
store message bodies, prompts, customer names/phones, CRM values, uploaded text,
raw provider responses, credentials or authorization headers. Internal
correlation identifiers still require protected access. Owner-only APIs, tenant
RLS and explicit privileges restrict the diagnostic tables.

Writes are asynchronous, use independent short transactions and have a bounded
2,000-item process buffer with batches of 100. An unavailable database, full
buffer, process crash or exporter failure can lose diagnostic records. Fixed
warning codes report failures without private payloads. Diagnostic failures do
not delay or fail the business operation; this is operational evidence, not an
exact billing ledger or substitute for the application's transactional audit.

The API/combined process runs tenant-scoped maintenance every ten minutes. Each
invocation removes at most 5,000 stage events and 5,000 provider observations
recorded over thirty days ago. Maintenance failure leaves old diagnostics for a
later attempt; it never deletes transcripts, admissions, CRM or document records.
The optional Prometheus and Tempo templates retain approximately fourteen days
(Prometheus also has a 1 GB cap). Their volumes and diagnostic database backups
need their own access/retention policy.

Manual OpenTelemetry spans contain the same safe technical metadata. Automatic
request/body instrumentation is not enabled. Export is bounded and optional;
process metric counters reset on restart, whereas persisted Owner summaries can
span restarts. Sparse telemetry is displayed as missing, not invented evidence.

## Readiness, metrics and acceptance

`GET /health/public` returns only `{"status":"ready"}` with HTTP 200 or
`{"status":"not_ready"}` with HTTP 503. It checks API lifecycle and database
schema/role readiness. It does not test OpenAI credentials, WhatsApp delivery,
worker progress or a campaign. Keep detailed `/health/ready` internal.

`/internal/metrics` requires the separate bearer token. Keep it on a private
network; the ingress denies public access. Use this loan endpoint rather than the
generic kernel `/metrics` route. The exporter uses fixed stage/purpose/status
dimensions, without customer/trace/workspace/model labels.

Before recording activation as accepted:

1. Verify schema 67, readiness and Owner-only API denial for other roles.
2. Use a fictional Whap customer to inspect a new trace through reply, tools,
   continuation/repair when applicable and document analysis. Check pause and
   uncertain-delivery presentation without resending uncertain work.
3. Confirm nullable usage and price coverage. Compare known provider usage rather
   than estimated context size; do not expect missing history to be backfilled.
4. For the optional stack, verify each scrape target, trace arrival, private
   Grafana access and a harmless collector outage that leaves messaging working.
5. Test actual Alertmanager email delivery and recovery, plus the selected
   independent public-readiness monitor. Prepared rules and routing alone do not
   establish delivered notifications.

Use the [production launch gates](loan-production-launch.md) before deployment or
customer activation. Independent uptime configuration and Alertmanager startup
and delivery remain operator setup until their acceptance evidence is recorded.

## Local acceptance — 4 October 2026

The local application was migrated to schema 67 and the Owner diagnostics page
was verified with the existing Auth0 staff sign-in. A real Whap/OpenAI smoke test
recorded a reply in approximately 7.1 seconds, with 15 events across eight stages
and one physical provider request. Its reported usage was 8,988 input and 597
output tokens; the configured local rate snapshot produced an estimated
US$0.0045504. Replaying the same receipt left one admission, one turn and one
reply. This is a fictional simulator acceptance test, not live Meta delivery or
complete OCR/RAG/follow-up acceptance.

Build, typechecks, architecture checks, 1,264 kernel and 380 harness unit tests,
seven observability SQL integration tests, two staff integration tests and the
database catalog audit passed. Stack configuration parsing was validated, but no
Docker daemon was available for collector/Grafana scrape/ingestion acceptance.
At this local acceptance, the optional monitoring stack and independent uptime
were unactivated. The subsequent production activation is recorded below and in
the deployment evidence; the local test does not prove production behavior.

## Production acceptance — 4 October 2026

The application release `e0b122676d0e1c4ad7d4411d3437dfb847488abc`, image tag
`20261004-observability-e0b1226`, was activated at 22:36:43 UTC with schema 67.
Monitoring configuration is frozen separately; the installed final revision is
recorded in `/opt/durbash-loan/monitoring-config-commit.txt`.

Production verification established all three Prometheus scrape targets up,
metrics authentication returning 401/200 as expected, two Grafana data sources and
the provisioned dashboard, working loopback port 3300 access, and an OTLP verification
trace in Tempo. The provisioned Grafana refresh is 30 seconds. The persistent
operator tunnel uses LaunchAgent `com.durbash.grafana-tunnel`; credentials remain
in the protected local monitoring directory, outside source control.

`/health/public` returned HTTP 200 with ready JSON using browser and UptimeRobot
user agents. Public `/internal/` and production Whap paths returned 404;
unauthenticated Owner diagnostics returned 401. The main website and mail service
remained available. A default Python urllib user agent received a Cloudflare 403;
no Cloudflare configuration was changed. This does not establish an active
UptimeRobot monitor.

The five monitoring services showed no OOM/restart events and consumed about
434.4 MiB combined at the recorded check. This is a point-in-time observation,
not a capacity guarantee. The existing host-monitor timer remained active.
SMTP accepted the test alert to `alert@durbash.com`, and a resolution was submitted;
the recipient inbox was not independently checked.

A database dump, private-file/catalog recovery snapshot and SHA256 evidence were
captured under the release's `before-upgrade` directory, and the database RLS
catalog audit passed. Production business counts were unchanged. Local Whap,
provider/staff settings and application data were untouched. No Git push was
performed. At this 4 October acceptance, UptimeRobot setup was outstanding. The
[5 October external uptime record](../../deploy/contabo/releases/20261005-external-uptime.md)
records its subsequently active monitor, accepted test submission and remaining
notification evidence limits.
