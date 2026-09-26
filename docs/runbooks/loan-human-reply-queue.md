# Daily Work: Needs a human reply

Daily Work includes a live queue above the existing manual tasks. Each entry shows the customer, campaign, reason, waiting time, assigned advisor, and an **Open WhatsApp** action that opens the existing conversation with the correct lead selected. The original Durbash theme and task controls are retained.

## Source and lifecycle

The server derives this queue from persisted WhatsApp admissions, applied handoff actions, response turns, and confirmed outbound delivery records. It does not ask the LLM to classify the queue or copy conversation histories into the browser.

- Customer requests and AI handoffs remain pending until a confirmed reply covers the waiting message. Opening the conversation, taking over, adding an internal note, or returning to AI is not itself a reply.
- A confirmed advisor reply resolves ordinary unanswered work. A later confirmed AI turn can also resolve an earlier request within the same campaign and binding. An automated campaign launch or scheduled follow-up is not an advisor reply.
- A handoff acknowledgment (`HANDOFF_ACKNOWLEDGED`) only confirms transfer to the advisor. It leaves the request and any older unanswered messages in this queue until a substantive reply is delivered.
- Processing failures that still block the response engine remain visible even after a manual reply. They require recovery of the failed processing state.
- Uncertain delivery remains visible until an owner reconciles the send. Do not send a fresh message to retry an uncertain delivery. Existing composer retry behavior keeps the original command ID.
- Ordinary work is scoped to the current campaign binding and open, opted-in lead. Pausing a campaign does not hide existing human reply work. Uncertain delivery can remain attributed to its original campaign after a campaign switch; old admissions suppressed as stale are excluded.

Uncertain delivery appears first, followed by overdue work and the oldest waiting messages. Due times come from existing open reply/follow-up tasks; the queue does not invent an SLA when none exists. Multiple pending events for the same customer, campaign, and lead are grouped.

## API and refresh

`GET /api/v1/loan-workspace/human-reply-queue?limit=50&offset=0` requires authenticated `loan:read` access and current workspace membership. The maximum page size is 100. Reads are scoped by PostgreSQL tenant context, return `Cache-Control: no-store`, and do not mutate admissions, tasks, messages, or delivery state.

The UI refreshes while visible, with an explicit Refresh control and pagination. Loading, empty, and failure states are distinct. A transient refresh failure marks the last result as potentially stale; authorization failures clear it. Explicit demo mode derives its example queue from the supplied workspace's open reply tasks. Server mode never substitutes demo rows for an API failure.

Manual tasks retain their separate completion controls. Completing a manual task does not resolve a still-unanswered customer message or a blocked delivery.

## Operational limits

This section surfaces work and opens conversations; it does not introduce a new retry worker, change reply delivery, or add an owner reconciliation UI. Existing owner-only response/outbound reconciliation APIs remain the authority for uncertain sends. Failed AI processing has no general authenticated retry button yet; recovery must use the existing response runtime workflow. Returning to AI makes future messages eligible for automation but does not automatically replay messages suppressed during human takeover.

No database migration or additional LLM call is needed for the queue.
