# Ready for advisor

Each funnel can optionally mark one of its enabled, open stages as **Ready for advisor**. Configure this under **Funnels → Edit stages → Ready for advisor**, then save. Selecting a different stage replaces the previous selection; unchecking it or removing the selected stage disables that funnel's advisor queue. Closed and Disbursed cannot be selected. Existing funnels have no marker until configured.

**Daily work → Ready for advisor** is a read-only projection of leads whose current stage matches their campaign funnel's marker. It does not create a second task lifecycle, transfer conversation ownership, send messages or change follow-ups. Opening a conversation uses the existing WhatsApp view and its normal advisor controls. Leads leave this queue when their stage changes, their lead closes, their active campaign assignment changes, or the funnel marker no longer matches. The separate **Needs a human reply** queue remains unchanged.

The server selects the current active WhatsApp binding, checks campaign membership and opt-in, and includes Active or Paused campaigns. Pausing automated campaign delivery does not hide advisor work. The lead must belong to the binding's campaign and contact. Inactive/closed leads, Closed/Disbursed stages, opted-out contacts and unmarked funnels are excluded. All reads require loan:read permission and the existing tenant/actor checks.

## Ordering and conversation analysis

- Default: oldest stage entry first. Newest first and strongest recognized intent first are optional.
- Ready since is stageEnteredAt, not contact creation or the time the marker was configured. Legacy records without a valid entry timestamp display Unknown and sort after known dates. Re-entry uses the new stage-entry time.
- Intent and sentiment come from the latest settled, valid response analysis for the same workspace/contact/lead/campaign/binding version. Pending or invalidated turns and old campaign bindings are not used. With no usable analysis, fields remain unassessed; no extra LLM call is made.
- Intent priority uses conservative exact label aliases. Unknown labels and confidence below 0.6 are unassessed. This confidence threshold and alias ordering are simple operational rules, not a conversion or approval probability. Negative sentiment does not lower intent priority.
- Sentiment can be filtered by Positive, Neutral, Negative, Uncertain or Not assessed. Sorting and filtering occur on the server before pagination. The queue polls while visible and can be refreshed manually. Permission failures clear cached queue data.

The endpoint is GET /api/v1/loan-workspace/advisor-queue, with limit (1–100, default50), offset, sort (oldest/newest/intent) and sentiment (all/POSITIVE/NEUTRAL/NEGATIVE/UNCERTAIN/UNASSESSED). It returns the paged current queue and total matching count. The optional readyForAdvisorStage field is stored in the existing funnel JSON; no database migration is required.

## Verification

Contract tests cover absent/valid/terminal/missing stage selections. Backend route/integration tests cover actor isolation, membership changes, terminal exclusions, unknown dates, deterministic ordering/filtering/pagination and current conversation analysis. Frontend tests cover loading/errors, workspace switches, empty/stale results and demo projection. Browser tests cover one-stage selection persistence, selection removal, Daily work sorting/filtering, conversation opening and removal after stage progression/closure.
