# Dashboard header controls — 2026-09-30

The Dashboard no longer has a separate Workspace portfolio panel. The campaign
selector and Refresh button appear in the page header beside Open daily work.
Controls wrap below the title on smaller screens, and the selector uses a full
row on mobile. The portfolio/snapshot caption is removed; the existing bottom
scope note continues to identify which records the summaries cover.

Source change: `fb7b241`. Web image:
`durbash-loan-web:20260930-dashboard-header-fb7b241`.
Release directory:
`/opt/durbash-loan/releases/20260930-dashboard-header-fb7b241`.

The image was built from the previous joined-tiles production web source plus
only the DashboardPage TSX/CSS patch. The pre-change Dashboard file hashes
matched the local files. The guarded cutover changes only the web image and
preserves the API/worker/DB container IDs and start times, protected environment,
and source symlink on production base `67391b4`. Previous campaign UI changes
are retained. Future full releases must include the cumulative web changes
through `fb7b241`.

Validation: harness build, scoped ESLint, formatting and diff checks passed.
Browser checks verified campaign selection updates the URL and KPI values,
Open daily work navigation, and no horizontal overflow at 390px. The production
Dashboard was checked with all three controls visible in its header, including
a successful metadata refresh. No new tests were added for this layout change.
Screenshot: `artifacts/ui/dashboard-header-controls-production.png`.
