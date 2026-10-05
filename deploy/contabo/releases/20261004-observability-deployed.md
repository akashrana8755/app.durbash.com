# Production observability activation — 4 October 2026

Application release `e0b122676d0e1c4ad7d4411d3437dfb847488abc`, image tag
`20261004-observability-e0b1226`, was activated at **22:36:43 UTC** with database
schema **67**. The source release was captured immutably; no Git push was made.
Monitoring configuration fixes are a separate immutable bundle. Read the
installed final configuration revision from
`/opt/durbash-loan/monitoring-config-commit.txt`; this document does not invent a
revision before that bundle is frozen.

The active configuration directory is the operator-selected
`DURBASH_OBSERVABILITY_CONFIG_DIR` value in the protected deployment environment.
For this activation it selects the final monitoring bundle's
`deploy/observability` directory; consult that setting and the revision record
rather than assuming the example's default source path. The application source
and images remain at release `e0b1226`.

## Recovery point and retained data

The release's `before-upgrade` directory contains the verified database dump,
private-file/catalog snapshot and SHA256 evidence. The database least-privilege
and RLS catalog audit passed. The following production counts were identical
before and after application activation:

| Record                  | Count |
| ----------------------- | ----: |
| Contacts                |     7 |
| Leads                   |     4 |
| Campaigns               |     1 |
| Messages                |   162 |
| Sessions                |    26 |
| Attachments             |    13 |
| Memberships             |     6 |
| Inbox receipts          |    75 |
| Admissions              |    73 |
| Turns                   |    71 |
| Response outbox records |    69 |
| Outbound commands       |    11 |

Local Whap, provider/staff settings and application data were untouched. Existing
production identities, private files, encryption keys and provider settings were
preserved. No customer campaign was launched by this monitoring activation.

## Verified production behavior

The six core smoke checks passed, including:

- All three Prometheus targets up: API, messaging worker and document worker.
- Metrics authentication denied missing credentials with 401 and accepted the
  protected scrape credential with 200.
- Grafana accessible on host loopback port 3300, with two provisioned data sources
  and the Durbash dashboard. The dashboard refresh is 30 seconds.
- OTLP export and Tempo ingestion verified using trace
  `6174ee4ea89b31983a2ba854a3284945`.
- Public readiness returned 200 and `{"status":"ready"}` with browser and
  UptimeRobot user agents. Public internal routes and production Whap returned 404;
  unauthenticated Owner diagnostics returned 401.
- The main website and mail service remained available with 200 responses.

A default Python urllib user agent received Cloudflare 403, while browser and
UptimeRobot user agents received the expected 200 response. No Cloudflare changes
were made. Readiness verifies the API/database boundary, not model credentials,
actual WhatsApp delivery or campaign behavior.

The five monitoring services showed no OOM/restart events at the check and used
approximately 434.4 MiB combined. This is a point-in-time resource measurement,
not a load-test or production capacity guarantee. The existing
`durbash-loan-monitor.timer` remained active.

## Configuration and access

The application images and schema remained at the release above while monitoring
configuration was corrected separately:

- Grafana joins the dedicated `grafana-access` bridge so Docker publishes only
  `127.0.0.1:3300`. Collector, Tempo and Prometheus remain internal; production
  Collector has no host port and receives app exports at `collector:4318`.
- Private Alertmanager `v0.34.1` has no published port. Its notification-egress
  bridge reaches `mail.durbash.com:587` using verified STARTTLS. The exact mail
  hostname maps to `host-gateway` because local container DNS otherwise resolved
  `127.0.1.1`; SMTP hostname and TLS server name remain `mail.durbash.com`.
- The protected deployment `.env` retains both Compose files in `COMPOSE_FILE`
  for subsequent default lifecycle operations. Monitoring secret files remain
  under `/opt/durbash-loan/monitoring-secrets`, directory mode 0700 and individual
  files at mode 0644, mounted read-only for their non-root containers.
- The macOS LaunchAgent `com.durbash.grafana-tunnel` maintains local loopback port 3300
  through SSH to the host's loopback port 3300. Grafana credentials are stored privately
  at `~/Library/Application Support/DurbashLocal/monitoring/grafana-credentials.json`,
  file mode 0600 within directory mode 0700. Credentials are absent from source artifacts.

SMTP accepted a test alert addressed to `alert@durbash.com`, and its resolution
was submitted. The recipient mailbox inbox was not independently verified, so
this records SMTP acceptance rather than confirmed inbox delivery.

## Outstanding acceptance at this deployment

At the 4 October deployment, UptimeRobot still required sign-in and no independent
external monitor was active. The [5 October external uptime record](20261005-external-uptime.md)
now records monitor 804173821 active with a first UP, free account email alerts and
an accepted built-in test submission. Inbox receipt and incident/recovery behavior
remain unverified. This later setup does not change the historical
application or SMTP evidence above. The same-host collector, scrape stack and
timer cannot independently detect a complete VPS outage.
