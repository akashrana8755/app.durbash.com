# Optional Durbash observability deployment

The production OpenTelemetry Collector, Tempo, Prometheus, Grafana and private
Alertmanager stack was activated on 4 October 2026. Scrapes, trace ingestion,
private Grafana access and an SMTP alert/resolution test passed; mailbox delivery
was not independently verified. See the
[deployment evidence](../contabo/releases/20261004-observability-deployed.md) for
the app release, monitoring revision record and remaining limits.
The [5 October Grafana query fix](../contabo/releases/20261005-grafana-queries-fixed.md)
records the subsequent configuration-only deployment and verified token/denial
panel rendering.
The [5 October protected Grafana hostname deployment](../contabo/releases/20261005-grafana-domain-deployed.md)
records the active `https://grafana.durbash.com` route, successful Owner sign-in
through Auth0 and Grafana, and the remaining access-test limits.

These services are not started by a base-only application deployment or local
LaunchAgents. Configuration alone does not establish running services or
notification delivery.
See the [loan observability runbook](../../docs/runbooks/loan-observability.md)
for Owner diagnostics, actual usage semantics and privacy/retention limits.

Local schema-67 diagnostics and a real Whap/OpenAI response were also accepted on
4 October 2026; see the runbook's separate local evidence. Local Whap, provider,
staff settings and application data were preserved. UptimeRobot monitor 804173821
is now active outside the VPS, with an initial UP result and free email
notifications enabled. The built-in test submission succeeded; inbox receipt and
incident/recovery behavior were not verified. See the
[external uptime record](../contabo/releases/20261005-external-uptime.md).

## Components and boundaries

| Component                | Configuration                                    | Access and retention                                                                                                  |
| ------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Collector                | `collector.yaml`                                 | Production OTLP HTTP 4318 stays on the internal network; standalone local stack publishes host loopback port 4318.    |
| Tempo                    | `tempo.yaml`                                     | Private Docker network; trace blocks retained for 336 hours, with persistent volume.                                  |
| Prometheus               | `prometheus.yaml` or `prometheus.contabo.yaml`   | Private Docker network; scrape/evaluate every 15 seconds, retain 14 days or up to 1 GB.                               |
| Grafana                  | `grafana/provisioning`, `grafana/dashboards`     | Loopback origin port 3300; Cloudflare Access protects `grafana.durbash.com`; separate `durbash-owner` login required. |
| Alertmanager             | Contabo overlay and `alertmanager.yaml`          | Private port 9093 with no host publication; persistent notification state retained for 120 hours.                     |
| Independent uptime       | UptimeRobot monitor 804173821                    | Active external keyword check every 300 seconds; free account email alerts enabled; test submission accepted.         |
| Alternative uptime probe | `external-uptime.mjs` and supplied systemd units | Another host/network; every minute, three consecutive failures before down notification.                              |

Provisioned Grafana data sources point to Prometheus and Tempo on the private
network. The templates have persistent volumes and process memory/log bounds;
budget host capacity before activation. The Collector receives manual traces
only. It is not a transcript/log aggregation or automatic HTTP/body capture
service. Production Collector, Tempo, Prometheus and Alertmanager have no
published host ports. Application processes export directly to the Collector's
internal service address.

The `alerts.yaml` rules detect an unreachable API/worker scrape, a message queue
waiting over five minutes, failed messages, uncertain delivery and repeated
physical AI throttling. Production Prometheus forwards these alerts to private
Alertmanager `v0.34.1`. Its route authenticates as `alert@durbash.com` to
`mail.durbash.com:587` using STARTTLS with certificate verification and TLS 1.2 or
newer. Sender and recipient are `alert@durbash.com`; resolved notifications are
enabled. Alerts group by alert name and service after 30 seconds, with a five-minute
group interval and four-hour repeat interval. Verify actual alert and recovery
delivery during activation. The local stack has no Alertmanager service or email
route. The existing Contabo [host monitor/SMTP setup](../contabo/monitoring.md)
remains an independent mechanism.

On this Contabo host, local DNS can resolve `mail.durbash.com` to `127.0.1.1`
inside a container. The production Alertmanager overlay maps that exact mail
hostname to Docker's `host-gateway` so port 587 reaches the host's mail service.
The SMTP hostname and TLS server name remain `mail.durbash.com`; STARTTLS
certificate verification remains enabled. Successful TCP connectivity alone does
not establish authentication or alert delivery; record the email smoke test
separately.

## Protected configuration

Use a dedicated randomly generated metrics bearer token containing 32–128
URL-safe characters. Put the same value in the protected application setting
`LOAN_METRICS_TOKEN` and the Prometheus bind-mounted token file. Do not reuse an
OpenAI key or staff/operator credential, print it, or pass it in a CLI argument.

Production uses the stable operator-owned directory
`/opt/durbash-loan/monitoring-secrets`, mode **0700**, containing exactly two
regular, non-symlink files: `metrics-token` and `smtp-password`, each mode
**0644**. Prometheus and Alertmanager mount only their own file read-only.
Unrelated host users cannot traverse the private directory, while the non-root
container can read its directly mounted file. A host-owned 0600 file can fail to
read inside a non-root container. Verify container readability without displaying
values, preserve parent-directory protection and never mount the whole secret
directory. The SMTP password is provisioned privately from the existing protected
SMTP configuration; do not add it to the source tree or command arguments.

The optional local template instead expects
`deploy/observability/secrets/metrics-token`. Its `secrets/` directory and `.env`
are ignored by this directory's `.gitignore`; use the same protected-directory and
individual-file mount permissions. Local SMTP is not configured by this template.

Copy `.env.example` to the ignored `.env`, set a strong
`GRAFANA_ADMIN_PASSWORD` and keep that file 0600. A production environment file
containing application credentials must remain 0600 in its protected directory.
Rotate both the application setting and token file together; recreate affected
application/scraper processes during the approved change.

Application defaults are:

```dotenv
LOAN_OBSERVABILITY_ENABLED=true
LOAN_OTLP_TRACES_ENDPOINT=
LOAN_METRICS_TOKEN=
LOAN_AI_PRICING_JSON=
```

Only SQL diagnostics are enabled by default. An empty trace endpoint means no
remote export, an empty token means no metrics route, and empty pricing means no
cost estimate. Price JSON maps exact model identifiers to all three explicit
USD-per-million rates: `inputPerMillionUsd`, `outputPerMillionUsd` and
`cachedInputPerMillionUsd`. Use verified provider rates; the repository does not
provide or infer current prices.

## Local macOS stack

The [local runtime](../../docs/runbooks/local-loan-runtime.md) stays Whap-only,
with API 3319, messaging worker 3320 and document worker 3321 on loopback.
Back up its private configuration/database, install release dependencies and
apply schema 67 before starting this application release. Save optional settings
in its protected `env.json` and restart only backend/messaging/document processes
that need the change. Keep Whap and Whap UI running to preserve simulator history.

For local trace export, use `http://127.0.0.1:4318/v1/traces`. After preparing
the password and token files, validate the stack from the repository root:

```sh
docker compose --env-file deploy/observability/.env -f deploy/observability/compose.yaml config --quiet
```

When intentionally activating the optional local stack, use the same arguments
with `up -d`. Grafana is at `http://127.0.0.1:3300`. Local activation does not
enable Cloud transport or real customer messaging.

The local scrape template uses `host.docker.internal` for the three host service
ports. Verify all targets from Grafana/Prometheus after startup. Docker networking
must be able to reach the host's loopback listeners; a Linux `host-gateway` alias
alone does not make 127.0.0.1-bound host services reachable. If that path is
unavailable, use a host-native scraper or a deliberate private authenticated
bridge. Do not expose the app publicly just to make a scrape work. Successful
Compose validation does not prove target connectivity or trace ingestion.

## Optional Contabo overlay

The existing base Compose file already passes the four observability settings to
API and messaging/document workers. Its base-only deployment does not start this
stack. The optional `../contabo/compose.observability.yaml` adds the private
monitoring network and uses service names `api:3000`, `messaging-worker:3000` and
`document-worker:3000` for scrapes. It preserves the application's existing
networks through Compose merging.

For activation, install `compose.observability.yaml` beside the existing
`/opt/durbash-loan/compose.yaml`. The protected deployment environment needs the
matching metrics token, Grafana password and these literal settings:

```dotenv
LOAN_OTLP_TRACES_ENDPOINT=http://collector:4318/v1/traces
COMPOSE_FILE=/opt/durbash-loan/compose.yaml:/opt/durbash-loan/compose.observability.yaml
DURBASH_OBSERVABILITY_CONFIG_DIR=/opt/durbash-loan/source/deploy/observability
DURBASH_METRICS_TOKEN_FILE=/opt/durbash-loan/monitoring-secrets/metrics-token
ALERTMANAGER_SMTP_PASSWORD_FILE=/opt/durbash-loan/monitoring-secrets/smtp-password
```

All production `extends` and configuration mounts use the absolute
`DURBASH_OBSERVABILITY_CONFIG_DIR`, defaulting to the path shown above. This avoids
relative-path changes when the first Compose file lives at the stack root. An
operator-maintained `/opt/durbash-loan/observability` symlink may instead identify
the active configuration directory; set the variable to that absolute path and
retain the previous target for recovery. Secret paths remain stable across source
releases. Bind mounts refuse missing host paths rather than creating directories.

For the recorded production activation, this setting points to the independently
frozen monitoring bundle's `deploy/observability` directory. The actual active
path is the selected value in the protected deployment environment, and its
revision is recorded in `/opt/durbash-loan/monitoring-config-commit.txt`. Consult
those operator records; the default source path above is an installation example.
Updating monitoring configuration does not change the application image or schema.

Keep `COMPOSE_FILE` in the protected `.env` after activation so subsequent default
Compose commands include the overlay. On Linux, its path separator is `:`.
Validate from the stack directory without printing secrets:

```sh
cd /opt/durbash-loan
docker compose --env-file .env config --quiet
```

Use the persisted file selection for the approved start and future lifecycle
commands. The read-only `operations.mjs`/host monitor intentionally supplies the
base Compose file explicitly and checks its required application services; its
healthy report does not prove that the monitoring overlay is healthy. Verify
monitoring services and alert delivery separately. Apply migration 67 before running this release;
preserve old images, credentials and private files. Follow the
[production launch runbook](../../docs/runbooks/loan-production-launch.md), not
an ad hoc restart. Adding this overlay is an additional deployment decision and
does not authorize campaign launch.

The production monitoring network is internal. Only Alertmanager joins the
additional `notification-egress` bridge for outbound SMTP. Grafana also joins a
separate `grafana-access` bridge so Docker can publish its host loopback port
3300; Docker does not publish ports from an internal-only network. Its host
binding remains `127.0.0.1:3300`, without a public listener. Collector has no
production host port: API and workers export to `collector:4318` over the internal
network. The standalone local stack still publishes Collector on loopback port 4318.
An SSH tunnel remains available for the local HTTP configuration, for example:

```sh
ssh -N -L 3300:127.0.0.1:3300 operator@169.58.149.126
```

Use the existing authorized SSH account in place of `operator`. With the local
HTTP configuration, open `http://127.0.0.1:3300` and sign in as `durbash-owner`
with the privately saved Grafana password. The active production configuration
uses the HTTPS hostname below and secure cookies; use that hostname for normal
sign-in. Keep the SSH tunnel's local binding on loopback. Public ingress
must deny `/internal/metrics` and detailed readiness, while routing
`/health/public` to the API. Verify authenticated scrapes for all three processes;
an HTTP 200 SPA fallback is not a metric endpoint. Keep the token out of curl
arguments, process listings, terminal output and screenshots.

The operator's macOS LaunchAgent `com.durbash.grafana-tunnel` now maintains that
loopback tunnel to the production host. Its Grafana credentials are stored
privately in
`~/Library/Application Support/DurbashLocal/monitoring/grafana-credentials.json`
with file mode 0600 and parent mode 0700. Do not copy that file into a release or
source control. The provisioned dashboard refresh is 30 seconds; the earlier
15-second value was unsupported by Grafana's refresh dropdown.

## Protected Grafana hostname

The active custom hostname is `https://grafana.durbash.com`, protected by
Cloudflare Access with Auth0 and an explicit allow policy for `akash@durbash.com`.
Keep Grafana's own login enabled. Access does not inherit Durbash's database staff
roles, and a successfully authenticated Auth0 user is not automatically an Owner.
The [5 October deployment record](../contabo/releases/20261005-grafana-domain-deployed.md)
records the active and enabled connector, successful verified Owner sign-in,
dashboard rendering and origin isolation. The earlier
[preparation record](../contabo/releases/20261005-grafana-domain-prepared.md)
remains historical.

The production deployment uses these non-secret values in its protected `.env`.
For a subsequent approved change, recreate only Grafana using the selected
immutable monitoring bundle:

```dotenv
GRAFANA_DOMAIN=grafana.durbash.com
GRAFANA_ROOT_URL=https://grafana.durbash.com/
GRAFANA_COOKIE_SECURE=true
```

Unset values preserve the existing HTTP loopback URL and non-secure local cookie
behavior. With secure cookies enabled, use the external HTTPS hostname to sign in;
an HTTP SSH tunnel is not the normal login path. The public URL setting does not
change Grafana's HTTP origin listener or publish another host port. See
[Grafana configuration](https://grafana.com/docs/grafana/latest/setup-grafana/configure-grafana/).

Run a dedicated server-side `cloudflared` connector under systemd on the VPS host,
forwarding only `grafana.durbash.com` to `http://127.0.0.1:3300`. Create the Access
application/policy before publishing the route. Enable **Protect with Access** on
that hostname and require its Access application audience and team name, so
`cloudflared` validates the Access JWT before proxying. Scope this check to the
Grafana hostname rule, rather than a global ingress default. Reject unmatched
hostnames. Use the existing Auth0 tenant with a separate Access integration/client;
preserve Durbash's current application callbacks and credentials.

The active Access policy has a six-hour session duration and requires the Durbash
Auth0 identity provider plus the string claim
`https://durbash.com/claims/verified_email=verified`. The dedicated Auth0
[Post Login Action](auth0-grafana-verified-email.js) applies only to client
`Qlu9fHZBIqpWkE165yLsCzTdHoIES9t1`: it denies an unverified email and adds the
claim to verified users' ID tokens. Cloudflare's native boolean claim comparison
failed during setup, so the string marker is required. This marker complements
the explicit Owner email allowlist. The integration uses Auth0's native tenant
issuer; the unresolved `login.durbash.com` hostname is not its issuer.

The supplied [dedicated systemd unit](durbash-grafana-cloudflared.service) uses
`DynamicUser` and `LoadCredential`, not a token environment variable. Store the
source token outside the release at `/etc/durbash-cloudflared/tunnel-token`, a
root-owned regular file at mode 0600 inside a root-owned directory at mode 0700.
Systemd reads it as root and exposes a read-only runtime copy to the service;
`--token-file %d/tunnel-token` names that copy without putting the value in command
arguments. Any separate non-secret connector environment also belongs outside
source; this template does not require one. Rotating the source token requires a
connector restart to reload the credential.

The unit drops capabilities, uses a read-only system/private temporary directory,
and bounds memory, tasks and log rate. It retains the host network for the
loopback origin, DNS and outbound Cloudflare connections. IPv4/IPv6, Unix sockets
and Netlink interface discovery remain allowed. Its own metrics listener binds
only `127.0.0.1:20242`; reserve that port or adapt it deliberately. This HTTP-only
connector does not need ICMP/raw-socket capability. Automatic binary updates are
disabled; update the verified installation through the operator's normal release
process.

Use systemd 252 or newer and a verified cloudflared release supporting token files
(2025.4.0 or newer). Confirm `/usr/bin/cloudflared` is the installed executable.
After the Access application and tunnel have been configured, validate on the
Linux host before enabling the dedicated unit:

```sh
systemd-analyze verify /absolute/source/deploy/observability/durbash-grafana-cloudflared.service
```

Install that unit as `durbash-grafana-cloudflared.service` without replacing an
unrelated existing `cloudflared.service`. Start it, verify connection/readiness and
the access checks below, then enable it at boot. Inspect only ordinary logs;
debug request-header logging can disclose access credentials. See
[systemd credentials](https://systemd.io/CREDENTIALS/),
[Cloudflare run parameters](https://developers.cloudflare.com/tunnel/reference/run-parameters/)
and [Access origin validation](https://developers.cloudflare.com/tunnel/reference/origin-parameters/#access-settings).

Zero Trust activation and the protected hostname are complete. The dedicated
connector is active and enabled; its readiness showed four ready connections.
The deployed evidence records successful verified Owner access. A live
non-Owner denial, live unverified-user denial and reboot recovery have not been
tested.

Keep the existing loopback port 3300 binding and all other monitoring services private;
no Mailcow ingress change or public origin port is needed. Verify an anonymous
visitor reaches Access, another email is denied, and the allowed Owner can pass
Auth0 then Grafana login and load the dashboard. Confirm direct VPS port 3300 is
unreachable and Prometheus/Tempo/Collector/Alertmanager remain unexposed. Retain
the previous Grafana environment/bundle for recovery; do not record activation
from configuration validation alone.

## Independent public uptime — active

UptimeRobot monitor 804173821, **Durbash — Production readiness**, was created
on 5 October 2026 for `https://app.durbash.com/health/public`. It uses an
unauthenticated GET every 300 seconds with a five-second timeout, redirects off,
and a required exact case-sensitive substring `"status":"ready"`; a missing
keyword starts an incident. The free-plan healthy-code default is 2xx and 3xx,
rather than a custom exact-200 rule. The response keyword prevents an ordinary
SPA page from passing the configured check.

The external dashboard showed **Up**, a 464 ms initial response and zero incidents
after the final save. The owner selected free email alerts to
`akashrana8755@gmail.com`; the monitor saved with Akash Rana attached. A built-in
test returned **Test notification sent** at 2026-10-05T06:01:53Z. Inbox receipt was
not checked, and no production outage or incident/recovery notification test was
performed. Server SMTP alerts remain addressed to `alert@durbash.com` separately.
See the [saved settings and acceptance limits](../contabo/releases/20261005-external-uptime.md).

The supplied separate-host probe remains an alternative when a managed uptime
service is not used. Its preparation does not establish a second monitoring host.
Run the probe on a different host and network from the application. A timer on
the application VPS cannot report that entire host being down. Choose that host
and a tested notification destination before recording uptime setup as complete.
The supplied units do not install themselves and no alert hook is bundled for
this deployment.

The probe accepts an HTTPS URL ending exactly in `/health/public`, without
credentials/query/fragment. Its default is
`https://app.durbash.com/health/public`; HTTP is accepted only for a loopback
test. It requires a bounded JSON response with `status: ready`; redirects, a
static HTML 200, invalid/oversized JSON or database-not-ready responses fail. It
uses a five-second request timeout. Three consecutive failures mark down, and
one successful probe marks recovery.

During the approved installation:

1. Provision the non-privileged `durbash-monitor` user/group and Node.js 24–26 at
   `/usr/bin/node`, or adapt the service's absolute executable path.
2. Place the source at `/opt/durbash-monitor`, retaining
   `deploy/observability/external-uptime.mjs` and its imports
   `deploy/contabo/operations.mjs` and `deploy/contabo/monitor.mjs`. A protected
   read-only checkout is sufficient; do not copy application credentials.
3. Create `/etc/durbash-monitor/uptime.env` as a private environment file and a
   notification hook with protected credentials. The hook must be an absolute
   regular-file path, owned by `durbash-monitor`, executable, not a symlink and
   not writable by group/others. Keep its parent directory protected and
   traversable by that user. The hook receives only a redacted aggregate JSON
   report on stdin and must fail on unsuccessful notification delivery.
4. Copy the supplied service/timer to `/etc/systemd/system`, reload systemd, run
   the service once and verify readiness and notification handling before
   enabling the timer. The service creates a user-owned 0700 state directory at
   `/var/lib/durbash-external-uptime`; state files are 0600. Keep these state files
   between runs so notification changes and consecutive failures are retained.
5. Exercise a harmless failing test endpoint and subsequent recovery and confirm
   both notifications arrive. Then use the production URL, enable the timer and
   record the host, destination, schedule and acceptance evidence.

The private environment file uses these literal assignments:

```dotenv
DURBASH_UPTIME_URL=https://app.durbash.com/health/public
DURBASH_UPTIME_STATE_DIR=/var/lib/durbash-external-uptime
DURBASH_UPTIME_ALERT_HOOK=/etc/durbash-monitor/alert-hook
```

Notification state is committed only after the hook succeeds, so a failed hook
is attempted again on the next run. Check `journalctl` and timer status as part
of acceptance. Public readiness establishes API/database availability, not AI
credentials, WhatsApp delivery or complete worker health; retain the private
scrapes and existing host monitor for those complementary checks.
