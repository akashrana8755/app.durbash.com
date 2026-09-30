# Campaign setup tile — 2026-09-29

The campaign detail page now groups its six setup sections inside one tile
with internal dividers. The displayed Objective line has been removed. Existing
agent, funnel, template, database, Library and schedule links are preserved.

- UI source change: `cafde35` on `codex/loan-workspace-library`.
- Production base: `67391b4` (`20260929-whatsapp-production-67391b4`).
- Web image: `durbash-loan-web:20260929-campaign-tile-cafde35`.
- Release directory: `/opt/durbash-loan/releases/20260929-campaign-tile-cafde35`.

The web image was built from a copy of the current production source with only
the two CampaignConfiguration files patched. Their original SHA-256 hashes
matched the reviewed local base before the patch was applied. The active Compose
configuration changes only the web image; the API, knowledge worker, PostgreSQL,
protected environment and source symlink remain on their existing versions.
The release directory contains the exact patch, build log and previous Compose
configuration for recovery. Any future full release must include `cafde35`.

Validation: harness build, 285 existing unit tests, formatting and diff checks
passed. Browser inspection verified the desktop panel, mobile stacking without
horizontal overflow, and the live campaign page with all six sections and no
Objective line. The new web container is healthy; API, worker and database
container IDs and start times were unchanged by the deployment.

Production screenshot: `artifacts/ui/campaign-single-tile-production.png`.
