# Protected Grafana hostname — preparation only

Requested hostname: `https://grafana.durbash.com`.

The intended route is a dedicated server-side Cloudflare Tunnel to the existing
`http://127.0.0.1:3300` Grafana listener. Cloudflare Access will authenticate with
the existing Auth0 tenant and allow only `akash@durbash.com`. Grafana's own login
remains required. Other monitoring services retain their private networking.

## Prepared on 5 October 2026

- Optional `GRAFANA_DOMAIN`, `GRAFANA_ROOT_URL` and `GRAFANA_COOKIE_SECURE`
  settings are available in the monitoring Compose configuration. Unset values
  retain local HTTP defaults.
- Local and merged Contabo Compose configurations were parsed with both the
  default values and proposed HTTPS settings. Grafana remains loopback-only on
  port 3300; the other production monitoring services have no published ports.
- The official signed Cloudflare APT repository installed `cloudflared` 2026.9.3
  on the production VPS. No existing packages or application containers were
  upgraded. The tunnel has not been started.
- The dedicated `durbash-grafana-cloudflared.service` unit is installed and passed
  `systemd-analyze verify` on Ubuntu 24.04. It remains disabled and inactive.
  Its root-owned credential directory is mode 0700 and contains no token. The
  loopback-only connector metrics port 20242 was unused when checked.
- Existing Grafana health reported `database: ok`, version 13.1.6. Public
  application readiness reported `status: ready` after installation.
- A dedicated Auth0 application form, **Durbash — Cloudflare Access**, is
  prepared in tenant `dev-t7rrharpt3k30hty`. It has not been submitted.

## Activation still required

Cloudflare's **Activate Zero Trust Free** checkout shows $0/month, but requests a
payment method, billing details, Terms of Service acceptance and authorization
to charge usage above the free limits. The operator must complete that checkout.
The browser-action policy also requires confirmation before creating the new
Auth0/Cloudflare access integration and credentials.

No Auth0 application, identity-provider integration, Access policy, tunnel
credential or public Grafana DNS route has been created during this preparation.
The production Grafana environment and active monitoring bundle remain unchanged.
This record does not establish custom-domain availability or successful sign-in.

After the pending steps, follow the
[protected hostname procedure](../../observability/README.md#protected-grafana-hostname),
verify the owner allowlist and connector-side Access JWT requirement before
publishing the route, and activate the HTTPS settings in a separate immutable
monitoring release. Record anonymous access protection, allowed Owner sign-in,
Grafana dashboard rendering, origin isolation and application readiness before
marking the hostname operational.
