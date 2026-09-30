# Campaign setup tile — 2026-09-29

## Current refinement: clearer campaign information

The earlier compact rows are superseded by `4b85c3a` and `3912c0d`. The panel
now uses larger values with labels above them, four campaign fields in two
columns, and a full-width resource area. Shared documents have file icons and
a two-column list that stacks on mobile. The panel remains one surface, with
no individual resource tiles or Objective line. Campaign document styles are
namespaced separately from the customer profile styles.

Web image: `durbash-loan-web:20260929-campaign-polish-3912c0d`, built from the
previous live web release source plus the final two-file patch. Release
directory: `/opt/durbash-loan/releases/20260929-campaign-polish-3912c0d`.
Production API/source base remains `67391b4`. The guarded web-only cutover
preserved API, worker, database, environment and source symlink, with unchanged
API/worker/database container IDs and start times. Future full releases must
include the cumulative CampaignConfiguration changes through `3912c0d`.

Validation: harness build, four campaign configuration tests, scoped ESLint,
formatting and diff checks passed. Browser inspection covered the actual app
at desktop and mobile widths, with no horizontal overflow at 390px, and long
campaign/document names. The live five-document campaign was verified after
deployment. The full browser suite was not rerun for this visual refinement.
Screenshot: `artifacts/ui/campaign-information-polished-production.png`.

## Previous refinement: compact information rows

The initial joined-tile layout below is superseded by `8c3bfd5`. The current
panel uses compact label/value rows under **Campaign information**, inline
resource-name links and a complete document list. Repeated tile actions, icon
boxes, column dividers and the nested document scrollbar are removed. The
Objective line remains absent.

Web image: `durbash-loan-web:20260929-campaign-info-8c3bfd5`, built from the
previous web release source plus the two-file refinement patch. Its release
directory is `/opt/durbash-loan/releases/20260929-campaign-info-8c3bfd5`.
The same guarded web-only cutover preserved API, worker, database, environment
and source symlink. The web container is healthy. Future full releases must
include both `cafde35` and `8c3bfd5`.

The harness build, four campaign configuration tests, scoped ESLint, formatting
and diff checks passed. Browser verification covered desktop presentation,
mobile wrapping, schedule dialog navigation and the live five-document campaign.
The existing campaign browser test's document-count assertion was updated for
the new presentation; that full browser suite was not rerun for this refinement.
Screenshot: `artifacts/ui/campaign-information-production.png`.

## Initial tile release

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
