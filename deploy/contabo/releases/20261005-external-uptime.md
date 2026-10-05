# Independent external uptime setup — 5 October 2026

UptimeRobot monitor [804173821 — Durbash — Production readiness](https://dashboard.uptimerobot.com/monitors/804173821)
is active outside the application VPS. Its first external result was **Up**,
observed at **2026-10-05T06:01:53.211Z** after the final configuration save.
The dashboard showed uptime of
0h 1m 25s, response average/minimum/maximum of 464 ms and zero incidents at that
check. This is an initial observation, not a long-term availability measurement.

## Saved monitor configuration

| Setting               | Saved value                                                              |
| --------------------- | ------------------------------------------------------------------------ |
| Target                | `https://app.durbash.com/health/public`                                  |
| Type                  | Keyword monitoring                                                       |
| Method                | GET                                                                      |
| Authentication        | None                                                                     |
| Required keyword      | Exact case-sensitive substring `"status":"ready"`                        |
| Incident condition    | Keyword missing                                                          |
| Follow redirects      | Off                                                                      |
| Check interval        | 300 seconds                                                              |
| Request timeout       | 5 seconds                                                                |
| Healthy status codes  | Current free-plan default: 2xx and 3xx; custom codes require a paid plan |
| First external result | Up; initial response 464 ms; zero incidents                              |
| Email notifications   | Enabled for Akash Rana at `akashrana8755@gmail.com`                      |

The application contract is HTTP 200 with `{"status":"ready"}`, or HTTP 503 with
`{"status":"not_ready"}`. This monitor uses the case-sensitive response keyword
as well as its saved healthy-code behavior; it is not an exact JSON parser or an
exact-200 custom-code check. A normal SPA page lacks the required keyword. Redirect
following is disabled. No authentication, customer data, API key or metrics
credential is sent with the monitor request.

## Notification choice and test evidence

The owner selected the existing free account email `akashrana8755@gmail.com`.
Email notifications were enabled and saved; the dashboard confirmed **Monitor
saved!** and listed **Akash Rana** under **To be notified**. No subscription or
paid notification seat was purchased. The production host monitor and
Alertmanager continue using `alert@durbash.com` independently.

At **2026-10-05T06:01:53Z**, the built-in **Test Notification** action for the
attached Akash Rana contact returned **Test notification sent**. This records
UptimeRobot's accepted test submission, not confirmed inbox delivery; the mailbox
was not checked. No production outage was induced, and actual incident/recovery
notifications were not exercised. The monitor's initial UP and response figures
were verified in the external dashboard.

The operator screenshot and sanitized metadata are retained locally at
`tmp/observability-deploy/uptimerobot-live.png` and
`tmp/observability-deploy/uptime-activation.json`, both with observation time
**2026-10-05T06:01:53.211Z**. They are excluded from source release archives.
The monitor URL above is the administrative dashboard and requires the operator's
UptimeRobot sign-in.

This setup does not change the 4 October application images, database schema,
customer records, monitoring bundle, Cloudflare rules or local Whap settings.
The private Alertmanager SMTP acceptance recorded in the
[4 October deployment evidence](20261004-observability-deployed.md) is independent of
UptimeRobot email delivery. Same-host Grafana and timers cannot independently
detect the entire VPS being down; the external service is the separate boundary.
