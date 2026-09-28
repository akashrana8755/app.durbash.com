# Loan dashboard and daily work

Dashboard summarizes the portfolio; Daily work contains the queues and lead-level
actions. Both use saved, permission-scoped workspace data. There are no seeded
totals, simulated growth, fabricated trends, or message totals inferred from a
partial transcript. Existing saved test campaigns remain visible until removed
through the application's normal workflow.

## Dashboard

The four headline KPIs are open leads, requested pipeline, active campaigns, and
closed leads. “What's happening” summarizes the largest open pipeline stage,
document readiness, and task workload. Other panels show open-stage distribution,
product mix, document checklist progress, closure outcomes, and campaign status
and pipeline summaries. Human-reply/advisor queue cards and task/document rows
belong only on Daily work.

The campaign selector applies to every dashboard summary. Membership requires
both the correct lead ID and contact ID, with duplicate memberships removed.
All campaigns includes CRM leads outside a campaign. Advisors see assigned-lead
data and no campaign-management links. Global totals deduplicate leads directly;
they are not the sum of campaign rows, because memberships may overlap.

Task and document links preserve the selected campaign, for example:

- `#daily-work?view=tasks&campaign=<campaign-id>&due=overdue`
- `#daily-work?view=documents&campaign=<campaign-id>`

The campaign parameter is omitted for All campaigns. Task links select the
overdue filter when overdue work exists; otherwise they show all task dates.
Campaign table links open the specific campaign.

## Daily work

Four selectable views show one work list at a time:

- **Human replies:** the live server queue, prioritizing uncertain deliveries,
  overdue replies, and longest waits.
- **Advisor-ready:** the live server queue for leads at their campaign's marked
  advisor stage, with its existing sort and sentiment filters.
- **Tasks:** campaign-scoped follow-ups, reply tasks, and document requests.
  Filters cover search, owner (including Unassigned), type, completion status,
  and due date: overdue, today, upcoming, or no valid due date.
- **Documents:** campaign-scoped open leads with missing or received-but-unverified
  checklist entries, searchable by customer or document and filterable by gap
  type. Review lead opens the corresponding lead and conversation.

Live queues cover all campaigns the staff member can access; the Tasks/Documents
campaign selector does not filter those server queues. Queue counts use the
server's full total, with server pagination, and refresh every 15 seconds while
visible. Advisor counts reflect its selected sentiment filter. A lead can appear
in multiple queues, so their totals must not be added as unique leads. Errors
show unavailable or stale state rather than a misleading zero. Demo mode is
explicitly labelled and does not invent assessed intent or sentiment.

Task completion and reopening use the existing workspace save flow. Advisor
changes remain limited to a single assigned lead through revision-checked staff
commands; filtered advisor snapshots are never saved as a whole workspace.
Assignment-loading errors are shown instead of treating missing assignment data
as confirmed Unassigned ownership.

## Data definitions and limits

- Open leads exclude Closed and Disbursed stages. Requested pipeline sums valid,
  positive requested amounts on open leads; it is not approved credit,
  transferred funds, or agency revenue.
- Closed totals include both terminal stages. Disbursed outcomes include older
  terminal-stage records. Other closure outcomes and unspecified legacy outcomes
  remain separate. Current stage distribution is not historical conversion.
- Active campaigns means the recorded campaign status is Active. Campaign row
  pipeline and outcomes use current linked CRM leads. A launch send success is
  not proof of WhatsApp delivery or reading.
- Due counts include overdue tasks and tasks still due today without overlap.
  Dates use India time. Timed deadlines become overdue once passed; date-only
  deadlines permit work throughout that India calendar day. Invalid dates are
  separate. Completed tasks and invalid contact/lead links are excluded from
  open action counts.
- Document metrics describe CRM checklist entries, not OCR jobs. Missing means
  not received; awaiting verification means received but not verified. Verified
  requires both flags. Leads with no checklist are not counted as complete.
  Document action counts leads; missing and unverified counts count checklist
  entries. Product distribution includes open leads only.
- Workspace metadata refreshes every 15 seconds for staff sessions; Dashboard
  also offers Refresh. Saving, conflict, and error feedback remain owned
  by the workspace store. A finished request does not itself prove a successful
  refresh. No growth or response-time claims are derived from incomplete history.

## Verification scope

The analytics unit coverage checks campaign isolation, duplicate memberships,
empty data, closure outcomes, invalid amounts, document verification, orphaned
action records, and India-time deadlines. Existing queue tests cover polling and
failure behavior. When validating page changes, also check campaign-preserving
links, all four Daily work views, filters and task completion, keyboard tab
navigation, empty/error states, and desktop/mobile layouts.

The September 27 refinement passed the harness production build, targeted lint,
and 54 analytics/queue/date tests. Local browser checks covered all four work
views, campaign scope in both directions, document search/status, task completion
status and deadline controls, advisor sort/sentiment, keyboard tab navigation, and
opening the correct lead. Dashboard and Daily work fit a 390px viewport without
page overflow. The current server fixture has no tasks or queued replies, so
these browser checks did not change task completion or send a customer message.
Screenshots: `artifacts/ui/dashboard-summary.png` and
`artifacts/ui/daily-work-refined.png`.
