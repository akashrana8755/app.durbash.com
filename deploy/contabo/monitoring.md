# Preflight and operational monitoring

These helpers prepare and inspect the dedicated Contabo stack. They do not
migrate databases, restart services, enable campaigns, send customer messages, or
configure an external destination. Use Node.js 24 or newer on the host. Copy
`operations.mjs`, `preflight.mjs`, and `monitor.mjs` beside `compose.yaml` in
`/opt/durbash-loan`; preserve the protected `.env` with mode 0600.

## Check a release

```sh
node /opt/durbash-loan/preflight.mjs --offline
node /opt/durbash-loan/preflight.mjs
node /opt/durbash-loan/preflight.mjs --require-live
```

`--stack-dir DIR`, `--env-file FILE`, and `--source-dir DIR` support a staged
release. The default source snapshot is `STACK/source`. Offline mode reads only
local files and never invokes Docker or providers. It can be combined with
`--require-live` to inspect final-launch configuration without contacting services.
An absent environment file produces setting names, never values. Both helpers
parse literal dotenv assignments without shell evaluation; use single quotes for
values containing `$`, and avoid interpolation, multiline assignments, or shell
commands in this file.

Preflight checks the release file set, complete migration chain and current
runtime schema requirement, production origin, OIDC URLs, separate SERVICE UUIDs,
feature flag combinations, pinned models, canonical 32-byte wrapping keys,
database URL-safe passwords, and private storage. The current schema requirement
is 67. `private-files` must already exist, owned by container UID 1000 with mode
0700; the helper never creates or changes it. Online mode additionally runs a
bounded read-only database query for schema and least-privilege active SERVICE
memberships, and tests access to the mounted directory as UID 1000 without writing
files. Run online preflight after the approved migration/start sequence; it is
expected to fail against an older running release.

Ordinary setup allows optional live features to remain disabled and reports
warnings. Application deployment may precede Meta verification: keep Cloud
transport and live Cloud permission disabled until Meta acceptance. Hosted Whap is retired from production; preflight rejects
`LOAN_SIMULATOR_ENABLED=true`. Enabled responses require the Cloud runtime.
The legacy `LOAN_WHATSAPP_ENABLED` loopback adapter remains forbidden in
production. Empty simulator tables remain for schema compatibility and historical
backup/monitor checks; they do not start a simulator worker.
`--require-live` remains the later customer-launch gate and requires staff
authentication, Cloud transport and live permission, responses, document
extraction and OpenAI OCR, plus an installed alert hook. In `application` backup
mode it also requires an independent backup encryption recipient and installed
offsite hook; `provider_managed` mode reports external recovery as unverified.
Requiring OCR here
is the full-feature launch acceptance gate; basic readable-file extraction does
not require a paid OCR service. The helper never checks or spends provider quota.
Exit 0 means its structural checks passed, not that external acceptance is done.

Preserve existing wrapping keys across releases: valid shape cannot establish
that they decrypt existing database credentials. Separately verify production
Auth0 callback/logout settings, invite-only staff access, Meta account/template
approval and webhook delivery, Owner AI settings, revocation/replacement of any
previously exposed key, recovery through the selected backup policy, and an actual
alert/recovery notification to the selected destination. The selected SMTP sender
and recipient are both `alert@durbash.com`. A local authentication/test send and
read-only inbox verification passed on 2026-09-28 using verified TLS. Installation
and a production-host delivery test were completed in the
[initial deployment](releases/20260928-production-deployed.md). A launch needs the
operator acceptance steps even when preflight passes.

## Selected backup policy

The owner reports that the hosting provider performs daily backups and has chosen
to retain that service without adding another backup destination. Set
`DURBASH_BACKUP_MODE=provider_managed` during the approved deployment. Preflight
and monitoring then report `backup_provider_managed` as a warning: schedule,
coverage, retention and recovery are externally managed and unverified by these
helpers. This is an operator-declared policy, not evidence that a provider backup
exists or can be restored.

Only `application` and `provider_managed` are valid values; omitting the setting
preserves the existing `application` behavior. Provider mode does not require an
age recipient, offsite hook, local backup directory or local completion markers.
It skips backup artifact age and backup filesystem checks. Stack disk capacity,
service health, queue checks and notification requirements remain active. Mode
selection does not change provider settings, run backups, or start/stop any
timer. See [backup and restore](backup-restore.md) for provider recovery acceptance
and the retained application-managed backup procedure.

## Scheduled monitoring

Run once before enabling the timer:

```sh
node /opt/durbash-loan/monitor.mjs --stack-dir /opt/durbash-loan
```

The monitor records JSON containing fixed issue codes and aggregate numbers.
There are no message texts, contact identifiers, provider payloads, credential
values, database URLs, or raw Docker/SQL/hook error output. Its queries use an
explicit read-only transaction with a 10-second statement timeout and 2-second
lock timeout through `docker compose exec postgres psql`; no database port is
published and no database schema or role is changed. The existing bootstrap role
is used locally to read aggregate counts across forced-RLS tables within the
configured workspace.

Checks cover all six required Compose healthchecks, including the separate
messaging and document workers, free capacity on the stack
filesystem, and, in application backup mode, backup filesystem capacity, complete
encrypted backup age and confirmed offsite-copy status;
Cloud and simulator inboxes, publication/receipt/response/outgoing and campaign-launch queues, due follow-ups, recent failed work,
unresolved UNKNOWN delivery, and extraction backlog. Cloud/simulator inbox, extraction, and launch age uses original receipt/creation time so retry backoff cannot hide stuck work. Hosted simulator monitoring separately reports pending, retrying and recently received terminal-failed commands. Install the schema-66 monitor only after the database migration; its queries require the ordered inbox states. Publication and follow-up counts exclude future scheduled availability; follow-up age starts at its due time. Paused follow-up counts are informational. Recent failures default to a 24-hour lookback; UNKNOWN
outgoing delivery remains actionable until explicitly reconciled. Never resend
UNKNOWN work automatically. The monitor only reports it.

Inbox `DEAD_LETTER` and `UNKNOWN` states remain actionable without an age or
lookback cutoff because they block later messages from the same customer.
Owners use **Settings → Messaging** to retry failed processing or release an
uncertain event after delivery reconciliation. The monitor reports both
barriers even when pending queues and outgoing unknown counts are zero.

In application backup mode, a database-only legacy `.dump`, partial bundle, or future-dated marker does not
count as a completed backup. A v2 bundle requires `COMPLETED.json`, encrypted
`backup.tar.age` and `config.env.age`, and `SHA256SUMS`. Offsite confirmation also
requires `OFFSITE_CONFIRMED.json` with a valid timestamp after completion. A
configured hook that failed is an error; no configured offsite destination is a
pending warning. These checks establish local completion evidence and hook
success, not remote existence or decryptability. Follow the
[backup and restore procedure](backup-restore.md) for remote recovery testing.

Install the supplied units only during the approved deployment:

```sh
install -m 0644 /opt/durbash-loan/source/deploy/contabo/durbash-loan-monitor.service /etc/systemd/system/
install -m 0644 /opt/durbash-loan/source/deploy/contabo/durbash-loan-monitor.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now durbash-loan-monitor.timer
systemctl list-timers durbash-loan-monitor.timer
journalctl -u durbash-loan-monitor.service --since today
```

The timer runs about every five minutes. The service creates a root-only state
directory under `/var/lib/durbash-loan-monitor` and requires `/usr/bin/node`.
If Node is installed elsewhere, set the correct absolute `ExecStart` in a systemd
override. If changing the state directory, also update the service's writable
path allowance. Reports with errors exit 1, so systemd records a failed check.
Warnings identify setup still pending but do not fail the service. Docker socket
access is root-equivalent; keep these operator scripts root-owned and protected.

## Optional settings and alert hook

The protected `.env` accepts these settings; defaults need no external service:

| Setting                                      | Default                                                        |
| -------------------------------------------- | -------------------------------------------------------------- |
| `DURBASH_BACKUP_MODE`                        | `application` when omitted; example selects `provider_managed` |
| `DURBASH_MONITOR_MIN_FREE_BYTES`             | `2147483648` (2 GiB)                                           |
| `DURBASH_MONITOR_MIN_FREE_PERCENT`           | `10`                                                           |
| `DURBASH_MONITOR_MAX_BACKUP_AGE_HOURS`       | `36`                                                           |
| `DURBASH_MONITOR_MAX_QUEUE_AGE_SECONDS`      | `300`                                                          |
| `DURBASH_MONITOR_MAX_EXTRACTION_AGE_SECONDS` | `600`                                                          |
| `DURBASH_MONITOR_FAILURE_LOOKBACK_HOURS`     | `24`                                                           |
| `DURBASH_BACKUP_DIR`                         | `/var/backups/durbash-loan`                                    |
| `DURBASH_MONITOR_STATE_DIR`                  | `/var/lib/durbash-loan-monitor`                                |
| `DURBASH_MONITOR_ALERT_HOOK`                 | unset; journal only                                            |

The owner selected `alert@durbash.com` as both SMTP sender and recipient. During
the approved deployment, install a root-owned executable hook at an absolute
path with no group/other write permission and verify actual delivery. Use the
prepared [SMTP hook](smtp-alert.md). It
receives the aggregate JSON report on stdin, no arguments, and a minimal
environment without deployment/provider secrets. Store its destination credentials
in its own protected configuration. Hook output is suppressed. Exit zero only
when delivery succeeds; a nonzero exit is reported and retried next run.

The hook runs on a changed set of issue codes/severities and when an error clears.
Unchanged failures do not repeatedly send messages, and changing queue counts
alone does not trigger a new alert. Without a hook, every check still appears in
the journal and the report clearly says external alerts remain unconfigured.
A first run without warnings or errors does not send an alert; the provider
backup warning is reported once and deduplicated while unchanged. A local timer cannot notify when the
whole VPS is down. UptimeRobot monitor 804173821 is active as of 5 October 2026 for
an independent external readiness keyword check every 300 seconds. Its first UP
was confirmed, free email alerts to `akashrana8755@gmail.com` were enabled, and a
built-in test submission was accepted. Inbox receipt and incident/recovery behavior
remain unverified; see the
[external uptime record](releases/20261005-external-uptime.md).

## Private observability overlay

The [observability stack](../observability/README.md) supplements this host monitor
with process scrapes, traces, Grafana and private Alertmanager email routing.
Persist both base and overlay paths in `COMPOSE_FILE` in the protected deployment
`.env` after activation so default Compose lifecycle commands include monitoring.
The operational helper deliberately supplies the base file and checks its
expected application services. Its healthy report does not prove Grafana,
collector, Prometheus, Tempo or Alertmanager health.

Production monitoring configuration uses the absolute
`DURBASH_OBSERVABILITY_CONFIG_DIR` and stable secret files under
`/opt/durbash-loan/monitoring-secrets`. Keep that directory at mode 0700 and exactly
`metrics-token` and `smtp-password` files at mode 0644, individually mounted read-only.
Alertmanager uses `mail.durbash.com:587` with verified STARTTLS and
`alert@durbash.com` as authentication account, sender and recipient. It has no
public port; only its notification-egress bridge permits outbound SMTP. Grafana
joins a separate `grafana-access` bridge for Docker's `127.0.0.1:3300` publication
and access through an SSH tunnel. Production Collector, Tempo and Prometheus have
no published ports; applications export traces to the internal Collector address.
Record successful alert and
recovery delivery separately from the existing host-hook acceptance.

## Local verification

```sh
node --test deploy/contabo/operations.test.mjs
```

Tests exercise flag/origin/key/identity validation, offline isolation and redaction,
UID permissions, migration completeness, read-only query execution, queue
thresholds, failed offsite confirmation, service health, partial/stale backups,
validated backup modes, provider-only backup bypass with disk/service/queue alerts
still active, and alert deduplication/recovery/retry using fake commands. They do not contact a
real provider or send a notification.
