# Local Whap campaign and advisor sending

These routes are registered only when the local Whap transport is explicitly enabled. An `Approved` template in this local workspace is simulator-ready; it is not evidence of approval by Meta.

- `GET /api/v1/loan-workspace/outbound/capabilities` reports local transport capabilities.
- `POST /api/v1/loan-workspace/outbound/launch` accepts `{commandId, campaignId, templateId?}`. The template defaults to the campaign's initial template; an explicit value must match it. `commandId` is a fresh UUID retained for replay.
- `POST /api/v1/loan-workspace/outbound/advisor` accepts `{commandId, contactId, leadId, text, templateId?}`. The active binding must match the lead. An approved template with exactly the rendered text is required when there has been no customer message within 24 hours.
- `GET /api/v1/loan-workspace/outbound/:commandId` reads delivery status.
- `POST /api/v1/loan-workspace/outbound/:commandId/reconcile` is owner-only and accepts `{reconciliationId, outcome, providerMessageId?, reason}`. The outcome is `CONFIRMED_SENT` or `CANCELLED`; confirmation requires the provider ID observed in the simulator.

Template rendering supports `{{name}}` (full contact name) and `{{loan_type}}` (campaign product). Unknown placeholders fail closed. CRM phone formatting is normalized to international digits; ten-digit Indian numbers receive the `91` prefix.

Launch validates the active uploaded agent graph, funnel, approved template, consent and unambiguous open leads. It records the original audience, marks the campaign active, and activates each lead through the existing versioned binding service. Each target has deterministic activation and delivery command IDs. Replaying the launch never moves a contact back from a subsequently activated campaign. Successful initial delivery updates the campaign's delivery metric and workspace revision. Partial launches return per-contact results; the operator may replay the same parent command to finish targets which never reached a send attempt.

Every provider attempt has a committed `loan.outbound_commands` intent. The final transaction rechecks the current actor, workspace, active binding, consent, campaign, lead and takeover state; it holds the workspace/contact and response-contact locks while the bounded Whap request runs. Advisor sending may operate during human takeover. Follow-ups additionally recheck stage entry, the latest inbound position, current funnel configuration, the IST sending window, document completion and the two-message rolling 24-hour cap.

Only acknowledged provider delivery creates an outbound transcript message. A timeout, invalid provider result or lost commit becomes `UNKNOWN`, with no automatic resend. A stale `SENDING` intent becomes `UNKNOWN` after 30 seconds. Unresolved operational delivery blocks subsequent automatic response processing. Owner reconciliation records its reason and identity; cancellation never sends another message. A confirmed send adds the original message exactly once.

The context engine and quoted-message resolver attribute launch, advisor and follow-up messages to their original campaign and lead through this outbox. Subsequent campaign activation does not relabel conversation history.

Migration `0052` creates the tenant-isolated launch, delivery and reconciliation tables. Integration tests use unique temporary workspaces and scripted local senders; real LLM and Whap smoke tests are separate.
