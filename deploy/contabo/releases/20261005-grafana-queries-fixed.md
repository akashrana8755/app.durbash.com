# Grafana token and denied-request queries fixed — 5 October 2026

Monitoring configuration commit `1ca5d702a70f8b4fea7eeeb678a2cfa325ca193d` was
deployed from
`/opt/durbash-loan/releases/20261005-grafana-queries-1ca5d70/deploy/observability`.
Activation completed at **2:21:56 a.m. EDT** (`2026-10-05T06:21:56Z`).
Only Grafana was recreated; the activation helper verified every other container
ID stayed unchanged. Grafana's `/api/health` reported its database healthy.
Application images and database schema were unchanged.

The two panels previously failed with Prometheus HTTP 422 because their
multi-metric regular expressions collided after `rate`/`increase` removed metric
names. Separate named queries now show input, output and cached-input token rates
per minute, plus missing-usage and pre-dispatch quota-denial counts over the last
hour. Cached input is a subset of input and is not added again as a total.

All five replacement queries returned HTTP 200 with numeric zero values in the
current rate/count window before activation. In Chrome, **Last 30 minutes** then
rendered nonzero historical input/output rates, zero cached input, and zero
missing-usage/denial counts without panel errors. The operator screenshot is
retained locally at `tmp/observability-deploy/grafana-tokens-fixed.png`, outside
the source release.

After activation, the mounted dashboard matched the source exactly, all five
queries still returned HTTP 200, all three application scrapes were up, and
public readiness returned HTTP 200 with ready JSON.

An initially strict startup health request encountered a connection reset and
triggered automatic Grafana-only rollback. A bounded startup check that retries
connection errors then completed the deployment successfully. This recovery did
not recreate application or database containers.

No application/customer/LLM tests or customer messages were sent for this fix.
This verifies dashboard queries and rendering, not a new messaging or load test.
See the [original observability deployment](20261004-observability-deployed.md)
and [external uptime activation](20261005-external-uptime.md) for their separate
acceptance evidence.
