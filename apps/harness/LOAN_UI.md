# Durbash loan-agency interface

The React/Vite frontend now opens the India loan-agency workspace at `/`. The existing authenticated kernel developer harness remains available at `/developer`.

## Run locally

```sh
pnpm dev:harness
```

Use the URL printed by Vite. The loan UI works without starting the kernel. Navigation uses URL hashes, such as `/#campaigns` and `/#daily-work`.

## Implemented UI

- Dashboard with metrics computed from the workspace records.
- Daily work with task filters, completion, and reopening.
- Shared WhatsApp-style inbox and customer conversation drawer, separate reply/note drafts, advisor handoff, reply-window checks, template selection, and opt-out blocking.
- CRM contacts, customer groups, and multiple loan applications per customer; Active/Closed/All application views, editable customer profiles, optional loan details, closure history, and document checklist verification.
- Campaign list, performance detail, lead filters, and a five-step creation flow with customer groups or CSV import, consent exclusions, deduplication, AI/human assignment, document selection, product-specific funnels, approved-template preview, and IST scheduling preference.
- Funnels, AI agent configuration, templates, document library, and data-derived operational insights.
- AI agent creation from JSON, import preview and validation, full configuration persistence, replacement, and JSON export; a copyable/downloadable ChatGPT prompt and valid loan enquiry example.
- Per-stage funnel follow-up sequences with independent delays, approved templates, IST sending hours, and an interactive timing/stopping-rule preview.
- Responsive layouts, keyboard navigation, and persistent local demo changes.

The theme reuses Durbash's existing icon and brand colors: `#ff4b1f`, `#ec3508`, `#191918`, and neutral surfaces. Assets are included in `public/`; the frontend has no dependency on another checkout.

The sidebar uses the exact [full logo from durbash.com](https://durbash.com/durbash-logo-transparent.png), including its custom wordmark. Preview avatars and the favicon use the [live website icon](https://durbash.com/icon.png). Both assets are copied unchanged.

## Data boundary

This is a functional frontend using fictional fixtures, saved under the browser-local key `durbash.loan-workspace.v1`. It does not send WhatsApp messages, connect to a lender, perform loan decisions, or store applicant documents. Shared-library uploads retain file metadata only. Template approvals and campaign delivery statistics in the seed are sample data, not external service responses. New templates remain drafts; campaign creation saves drafts with scheduling preferences.

The customer is the shared CRM/chat identity. Loan applications hold product-specific amounts, stages, and document checklists. Campaign leads refer to customers and optional application IDs; opening an application preserves that application context in the shared conversation.

Live integration will require authenticated APIs for these records, WhatsApp account/template/consent and delivery integration, server-side scheduling, and secure document storage. The existing kernel API and SMS integration were not changed by this UI work.

Use the workspace information control to reset local demo data. If browser storage is unavailable, the interface displays a persistence notice.

## CRM profiles and application outcomes

Open **CRM** and choose **Active applications**, **Closed applications**, or **All applications**. The same views are available under the **Applications** tab. Contacts remain shared identities; closing one loan application does not close the customer's other applications. Approved loans remain active until disbursement. Application filters include product, stage, customer group, advisor, campaign, and funnel. Closed/All views also offer outcome and closure-date filters (IST). Campaign/funnel filtering uses explicit application links.

Click a customer's name to open **Overview · Applications · Documents · WhatsApp history**. Name and Indian mobile number are enough to create a customer. Email, location, language, occupation, and employer/business details can be added later. Applications require a customer and loan product; an unknown requested amount is stored as `0` and displayed as **Not provided**. Optional loan purpose, tenure, income, existing EMI, employment duration, credit score, product-specific details, advisor notes, and next action belong to each application. Profile edits preserve other applications and can be cancelled before saving. Documents retain checklist receipt/verification status only; actual applicant-file uploads are not connected.

Use **Close application** to record Disbursed, Declined, Withdrawn, or Not interested with a reason. Closure records the timestamp and previous stage. Reopening requires a reason and an active stage, preserves the closure history, and starts a fresh stage-entry clock. Older Closed/Disbursed records still appear in the Closed view; absent closure dates/reasons are shown as not recorded and are excluded when a date filter is applied. Closing preserves conversation history and manual tasks. Closed applications and terminal stages always stop the follow-up simulation, including when a terminal funnel stage has messages configured. This does not introduce a live sending/scheduling service.

## Agent JSON upload

Open **AI Agents → Create agent**. Expand **Create your agent with ChatGPT** for a prompt containing the supported format and a complete example. Customize it in ChatGPT, download the returned `.json`, and upload it here. Files are limited to 256 KB. Review the instructions, language, steps, and connections, then save. New agents start disabled; enable them when ready to select them in demo campaigns.

Use **Configure → Upload JSON** to attach a file to a seeded agent. **Replace JSON** stages a new configuration; only saving replaces the current file. The internal agent ID and its campaign assignments remain intact. **Download JSON** exports the complete uploaded document, including additional metadata, with normalized JSON formatting. The local import revision increments independently of the file's own version. Profile fields label the agent in the workspace; the uploaded document defines its conversational behaviour.

Validation checks required fields, supported conversation/end nodes, unique IDs, one start, outcome-to-edge agreement, valid endpoints, reachable steps, and paths to an end. Loops with exits are supported. The reference `durbash-agent.json` format is accepted without changing its instructions; voice wording produces a WhatsApp review notice. Nonempty executable `flow.functions` and unsupported action node types are rejected. Uploaded instructions are displayed as text and never executed by this frontend.

The whole configuration is retained in browser-local workspace data, not just upload metadata. No model requests, WhatsApp execution, shared server storage, or production publishing are added by this feature. Server-side validation and an authenticated runtime integration are still required for live agents.

## Funnel follow-ups

Use **Funnels → Create funnel** to enter a unique name, choose a loan product, and select/reorder stages. New funnels are saved locally and are immediately available in campaign setup for that product. Follow-ups begin unconfigured. Cancelling the form leaves existing data unchanged. Funnel card application totals are explicitly product-level; campaign totals are specific to the funnel. Conversation follow-up previews use the application's unambiguous campaign-linked funnel, or the sole funnel for its product; multiple possible funnels require reviewing campaign assignments.

Open **Funnels**, then click a stage such as **Documents pending**. Enable the sequence and configure up to five messages. Each message has its own approved template, language, wait, and hours/days unit. The first wait starts at stage entry (zero means the next allowed sending time); subsequent waits start after the previous message is successfully sent. The suggested initial setup is one message at entry, then two reminders after 24 and another 48 hours. Reordering preserves each message’s settings; a zero-delay message moved after the first must be corrected before saving.

Choose sending hours and weekdays in IST, and choose whether to end the sequence or create an advisor task after a final unanswered wait. Overnight sending windows are not supported in this version. Drafts edited across multiple stages are saved together; cancel leaves the saved funnel unchanged. Removing a funnel stage also removes its follow-up configuration.

**Preview timing** calculates projected message and final-action times. Select a sample customer or an existing application, change the stage-entry timestamp, and test replies, stage changes, completed actions, human takeover, opt-outs, or a busy contact. Delays move forward to allowed sending hours and respect a shared limit of two messages per contact in a rolling 24-hour period, including supplied outbound timestamps. “No response” ignores reply history for that test but preserves consent, takeover, and completed-action checks. Read receipts are not responses. The planner can anchor later waits to recorded successful sends; failed sends must not advance a live sequence.

The conversation’s application context also shows the saved stage configuration and current preview status. New applications and stage changes record a stage-entry timestamp. Older browser records without this timestamp show that it is missing, rather than inventing when the application entered its stage. Document-completion cancellation applies when all checklist items are received in **Documents pending**.

This is configuration and a local simulation: it does not queue or automatically send messages, create final-action tasks, or run while the browser is closed. No agent JSON changes are required. Live operation needs an authenticated backend scheduler with durable stage-entry/run records, idempotent sending and task creation, delivery failure handling, and send-time checks for current stage, consent, inbound replies, human takeover, required-action completion, current template approval, and a contact-level dispatch limit across campaigns/applications. Browser preview state is not production scheduling authority.

## Verify

```sh
pnpm --filter @durbash/harness typecheck
pnpm --filter @durbash/harness test:unit
pnpm --filter @durbash/harness build
pnpm --filter @durbash/harness test:e2e
```

If the machine has Chrome but lacks the Playwright Chromium download, run:

```sh
PLAYWRIGHT_CHANNEL=chrome pnpm --filter @durbash/harness test:e2e
```

Browser tests cover the original harness, campaign creation/import/filter retention, CRM/task persistence, correct application context, note/reply isolation, consent/reply windows, and mobile layout containment.

Agent import unit tests cover invalid structures and routing; browser tests cover upload/reload/export, replacement and cancellation, duplicate imports, invalid-file recovery, generation downloads, and narrow mobile layouts.

Follow-up tests cover independent and actual-send delays, IST windows/weekends, shared limits, stopping conditions, invalid templates/settings, persisted stage sequences, and responsive editing/preview.

CRM profile tests cover minimal intake, optional information and draft cancellation, shared contact versus separate application details, document verification, closed/active filtering, close/reopen history, and terminal-stage follow-up cancellation.
