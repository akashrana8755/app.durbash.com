# Protected Grafana hostname deployed — 5 October 2026

`https://grafana.durbash.com` is operational through a dedicated server-side
Cloudflare Tunnel and Cloudflare Access. The verified Owner passed Auth0, then
Grafana's separate login as `durbash-owner`, and loaded the provisioned dashboard.
All ten panels rendered without errors, with a 30-second refresh.
Final acceptance checks completed at **2026-10-05 08:31 UTC**.

## Immutable configuration and activation

- Active monitoring configuration:
  `b8a7c3d19aaaa070fdc5072de88af91bb033049b`, release tag
  `20261005-grafana-domain-b8a7c3d`.
- Previous active monitoring configuration:
  `1ca5d702a70f8b4fea7eeeb678a2cfa325ca193d`.
- Configuration archive SHA-256:
  `8b31d98d4c9ced146dc9fc87afe9628d98c59e17192177ed0c4a13553423db86`.
- Configuration directory:
  `/opt/durbash-loan/releases/20261005-grafana-domain-b8a7c3d/deploy/observability`.
  The protected deployment environment selects it through
  `DURBASH_OBSERVABILITY_CONFIG_DIR`; the active revision is recorded in
  `/opt/durbash-loan/monitoring-config-commit.txt`.
- Grafana uses `GRAFANA_DOMAIN=grafana.durbash.com`,
  `GRAFANA_ROOT_URL=https://grafana.durbash.com/` and
  `GRAFANA_COOKIE_SECURE=true`. Its origin listener remains
  `127.0.0.1:3300` on VPS `169.58.149.126`.

The activation helper verified the archive and allowed configuration differences,
backed up the environment and monitoring revision, and recreated only Grafana.
All other Compose container IDs were preserved. Application image release
`e0b122676d0e1c4ad7d4411d3437dfb847488abc` and database schema 67 were unchanged.
Grafana health reported `database: ok`, version 13.1.6; application public
readiness reported `status: ready`.

`cloudflared` 2026.9.3 runs through the dedicated
`durbash-grafana-cloudflared.service`, confirmed **active and enabled**.
Its loopback readiness returned HTTP 200 with four ready connections. The service
uses `DynamicUser` and `LoadCredential` to read a service-only runtime copy of
`/etc/durbash-cloudflared/tunnel-token`. The source token remains outside releases
and source control, root-owned at mode 0600 in a mode 0700 directory. No token,
client secret, password or session cookie is included in this record.

## Access configuration

These integration identifiers are public configuration, not credentials:

| Setting                     | Value                                                              |
| --------------------------- | ------------------------------------------------------------------ |
| Cloudflare Tunnel           | `28366968-1689-4fd1-9b76-1097b88a7143`                             |
| Access application          | `51fb55c6-006f-4f10-9118-c2b4b6fe611f`                             |
| Access team                 | `delicate-wildflower-8825`                                         |
| Access application audience | `520bcf5691b8de727207195b6901700b0e0a7b6129a54fb56c86d688b579590f` |
| Allowed Owner email         | `akash@durbash.com`                                                |
| Access session duration     | Six hours                                                          |
| Required identity provider  | Durbash Auth0                                                      |
| Auth0 issuer                | `https://dev-t7rrharpt3k30hty.us.auth0.com/`                       |
| Dedicated Auth0 client      | `Qlu9fHZBIqpWkE165yLsCzTdHoIES9t1`                                 |
| Auth0 Post Login Action     | `1ccdef9e-4202-46ef-849e-83e518329427`                             |
| Required OIDC claim         | `https://durbash.com/claims/verified_email` equals `verified`      |

The Grafana hostname ingress rule requires connector-side Access JWT validation
using the application audience and team above. Unmatched hostname requests are
rejected. Grafana retains its own password login with anonymous access and signup
disabled. Access's explicit email allowlist is independent of Durbash database
staff roles.

The native Auth0 issuer is used for this integration. `login.durbash.com` was
unresolved during setup and was not used as the issuer for the working route.
The dedicated integration leaves Durbash's existing application login unchanged.

The initial Cloudflare OIDC policy matched the email and identity provider, but
its native boolean verified-email claim comparison failed. Access logs showed
those first two checks green and the claim check red. The applied Post Login
[Action source](../../observability/auth0-grafana-verified-email.js) therefore
rejects `email_verified !== true` for the single dedicated client and sets the
namespaced ID-token string claim to `verified`. Cloudflare requires that exact
string alongside the Owner email and identity provider. Ten local mock checks
covered verified, false and missing verification values, and other clients;
the Action was applied to the Post Login flow before the successful live login.
The final identity-provider test confirmed both native `email_verified: true`
and the namespaced `verified` marker.

## Acceptance and limits

- Unauthenticated HTTPS GETs to `/`, `/login` and `/api/health` returned HTTP
  302 to Cloudflare Access using ordinary curl with normal TLS verification.
- The allowed, verified Owner passed Auth0 and Grafana login in Chrome. All ten
  dashboard panels rendered without errors at a 30-second refresh.
- The lower charts showed historical input/output token spikes and a cached-input
  series. Missing-usage and denied-request series rendered numeric zero, without
  query errors or a misleading **No data** state.
- Direct access to public VPS port 3300 was unreachable from the operator's Mac.
  Grafana's host publication remains loopback-only; the other production
  monitoring services retain their private configuration.
- A request using Python urllib's default user agent returned Cloudflare 403,
  error 1010. This existing user-agent filter is separate from Access policy;
  normal curl and the successful browser session establish the observations above.
- Active/enabled connector status, four ready connections, Grafana database
  health and application public readiness were confirmed after activation.
- All eleven Compose containers were running and healthy, and all three
  Prometheus application targets were up. Grafana's configured root URL matched
  the HTTPS hostname. Its session cookie had both `Secure` and `HttpOnly`
  attributes; cookie values were not recorded.
- The final host check confirmed Grafana was published only on
  `127.0.0.1:3300`, the other monitoring services had no host publications, and
  the source tunnel token and directory retained modes 0600 and 0700.

A live non-Owner denial and a live unverified-user denial were not tested.
Their enforcement configuration and local Action checks do not replace those
end-to-end scenarios. No production outage, reboot, application/customer/LLM test
or customer message send was performed for this configuration change.

The operator screenshot is retained locally at
`tmp/observability-deploy/grafana-custom-domain.png`, outside the source release.
The lower-chart screenshot and structured acceptance evidence are retained at
`tmp/observability-deploy/grafana-custom-domain-charts.png` and
`tmp/observability-deploy/grafana-domain-acceptance.json`. The temporary local
tunnel-token copy was removed; the protected server credential remains in place.
The [preparation record](20261005-grafana-domain-prepared.md) remains the historical
record of the earlier inactive state; this record supersedes its pending status.
